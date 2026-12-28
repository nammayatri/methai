import { Component, createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import { StyleSheet, View, type GestureResponderEvent } from 'react-native';
import { AgentGlow, type AgentGlowProps } from '../components/AgentGlow';
import { VoiceAssistant, type AssistantConfig, type AssistantStatus } from '../agent/assistant';
import { performAction } from './actions';
import { extract, type Extraction } from './extract';
import { currentRootOf, fiberOfInstance, type Fiber } from './fiber';
import { formatSnapshot, parseArgs, SCROLL_TOOL, toolCallToAction, WAIT_TOOL } from '../agent/llm';
import { scrollScreen, type ScrollDirection } from './scroll';
import { measureEntries, measureTexts } from './measure';
import { installNetworkWatch, network } from './network';
import type { ActionResult, CaptureOptions, ScreenAction, ScreenElement, ScreenSnapshot } from './types';

export interface ToolCallResult {
  isError: boolean;
  /** Text to send back as the tool result: outcome plus the screen as it is after the action. */
  content: string;
}

export interface ExecuteOptions {
  /**
   * After an action, the screen counts as settled once it has not changed for this long and no
   * spinner is showing. Default 350ms.
   */
  settleMs?: number;
  /** Longest to wait for the screen to settle after an action. Default 3000ms. */
  maxSettleMs?: number;
  /** Longest to wait while an <AIBusy when> section is loading (it may need longer than maxSettleMs). Default 10000ms. */
  busyMaxMs?: number;
  /** Longest to wait for the server calls the action set off. Default 8000ms. */
  callsMaxMs?: number;
}

export interface SettleOptions {
  /** Unchanged for this long (and no spinner) = settled. Default 350ms. */
  quietMs?: number;
  /** Give up after this long. Default 3000ms. */
  maxMs?: number;
  /** Only settle once the screen differs from how it was when the wait began. */
  untilChanged?: boolean;
  /** A spinner that never stops (a "searching…" animation) stops counting after this long. Default 1500ms. */
  spinnerGraceMs?: number;
  /**
   * With `untilChanged`: stop waiting after this long if the screen hasn't moved at all and nothing
   * is loading — it is already done, there's nothing to wait for. Default: wait the full `maxMs`.
   */
  idleGiveUpMs?: number;
  /** While an <AIBusy when> section is loading, keep waiting up to this long (past maxMs). Default 10000ms. */
  busyMaxMs?: number;
  /**
   * Also wait for the app's server calls started from this moment (Date.now()) on, then for the
   * screen to redraw with the reply. Default: the calls running when the wait begins and later ones.
   */
  callsSince?: number;
  /** Longest to wait for those calls (past maxMs). Default 8000ms. */
  callsMaxMs?: number;
  /** Give the app this long to start a call, if none has yet: a search waits for the typing to end. Default 0. */
  callStartMs?: number;
}

export interface SettleResult {
  changed: boolean;
  settled: boolean;
  /** Still loading: a spinner shows, or the app is still waiting for its server. */
  loading: boolean;
  waitedMs: number;
}

export type ScreenContextEvent =
  | { type: 'active'; active: boolean }
  | { type: 'action'; action: ScreenAction; result: ActionResult }
  /** Voice activity for visuals: which side is talking and how loud (0–1). */
  | { type: 'voice'; phase: VoicePhase; level?: number }
  /** The user tapped a control themselves while a session ran (the agent's own presses aren't taps). */
  | { type: 'user-tap'; element: ScreenElement };

export type VoicePhase = 'idle' | 'listening' | 'thinking' | 'speaking';

const nextFrame = () => new Promise<void>(resolve => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => resolve()) : setTimeout(resolve, 16)));
/** After the server replied, the screen gets this long (ms) to start showing it. */
const REDRAW_MS = 1000;
/** A search box calls its server only once the typing has stopped for a while (800ms is common). */
const TYPING_CALL_MS = 1000;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** A finger that moves further than this (px) is scrolling, not tapping. */
const TAP_SLOP = 12;
/** Held longer than this (ms) is a long press or a drag, not a tap. */
const TAP_MAX_MS = 800;

/**
 * The control under a point (window coordinates): the smallest enabled one whose measured bounds
 * hold it, so a button inside a card wins over the card. Undefined when nothing was hit.
 */
export function elementAt(elements: ScreenElement[], x: number, y: number): ScreenElement | undefined {
  let best: ScreenElement | undefined;
  for (const el of elements) {
    const b = el.bounds;
    if (!b || el.disabled || el.kind === 'custom_action' || b.width <= 0 || b.height <= 0) continue;
    if (x < b.x || y < b.y || x > b.x + b.width || y > b.y + b.height) continue;
    if (!best || b.width * b.height < best.bounds!.width * best.bounds!.height) best = el;
  }
  return best;
}

export class ScreenContextController {
  private listeners = new Set<(event: ScreenContextEvent) => void>();
  private activeCount = 0;

  constructor(
    private readonly getRoot: () => Fiber | null,
    private readonly getScreenName?: () => string | undefined,
  ) {}

  /** True while an agent session is running; drives the edge glow. */
  get active(): boolean {
    return this.activeCount > 0;
  }

  /** Marks an agent session as running or finished. Calls nest, so overlapping sessions are safe. */
  setActive(active: boolean): void {
    const was = this.active;
    this.activeCount = Math.max(0, this.activeCount + (active ? 1 : -1));
    if (was === this.active) return;
    if (this.active) installNetworkWatch();
    network.watch(this.active);
    this.emit({ type: 'active', active: this.active });
  }

  subscribe(listener: (event: ScreenContextEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Reports the voice phase and/or loudness (0–1); drives the voice-reactive glow. */
  reportVoice(phase: VoicePhase, level?: number): void {
    this.emit({ type: 'voice', phase, level });
  }

  private touch: { x: number; y: number; at: number; elements: Promise<ScreenElement[]> } | null = null;

  /**
   * A finger went down on the app (the provider watches touches without taking them). Only while a
   * session runs. The screen is measured now: once the finger lifts, the press may already have
   * navigated away from the control it hit.
   */
  touchStart(x: number, y: number, fingers = 1): void {
    if (!this.active || fingers > 1) {
      this.touch = null;
      return;
    }
    const elements = this.capture({ includeOffscreen: false }).then(
      s => s.elements,
      () => [],
    );
    this.touch = { x, y, at: Date.now(), elements };
  }

  /** The finger lifted: a short touch that barely moved is a tap on whatever control was under it. */
  touchEnd(x: number, y: number): void {
    const t = this.touch;
    this.touch = null;
    if (!t || !this.active) return;
    if (Math.hypot(x - t.x, y - t.y) > TAP_SLOP || Date.now() - t.at > TAP_MAX_MS) return;
    void t.elements.then(elements => {
      const element = elementAt(elements, t.x, t.y);
      if (element && this.active) this.emit({ type: 'user-tap', element });
    });
  }

  private emit(event: ScreenContextEvent) {
    for (const l of [...this.listeners]) l(event);
  }

  private extract(opts?: CaptureOptions): Extraction {
    return extract(this.getRoot(), opts, this.getScreenName);
  }

  /** Synchronous capture from the fiber tree, without layout measurement. */
  captureSync(opts?: CaptureOptions): ScreenSnapshot {
    return this.extract(opts).snapshot;
  }

  /**
   * Capture with layout measurement: adds bounds, drops zero-size elements, and marks the ones
   * outside the window as offscreen (or drops them with `includeOffscreen: false`).
   */
  async capture(opts: CaptureOptions = {}): Promise<ScreenSnapshot> {
    const { snapshot, entries, textHosts } = this.extract(opts);
    if (opts.measure === false) return snapshot;
    const [{ hidden, offscreen }, textsAway] = await Promise.all([measureEntries(entries.values()), measureTexts(textHosts)]);
    const keepOffscreen = opts.includeOffscreen !== false;
    const elements = snapshot.elements
      .filter(el => !hidden.has(el.id) && (keepOffscreen || !offscreen.has(el.id)))
      .map(el => (offscreen.has(el.id) ? { ...el, offscreen: true, offscreenBy: offscreen.get(el.id) } : el));
    const texts = snapshot.texts.filter((_, i) => !textsAway[i]);
    const offscreenTexts = keepOffscreen ? snapshot.texts.filter((_, i) => textsAway[i]) : [];
    return { ...snapshot, elements, texts, ...(offscreenTexts.length && { offscreenTexts }) };
  }

  private signature(): { sig: string; loading: boolean; busy: boolean } {
    const s = this.captureSync();
    return { sig: JSON.stringify([s.screen, s.texts, s.elements]), loading: !!s.loading, busy: !!s.busy?.length };
  }

  /**
   * Waits for the screen to stop changing: React re-rendered, navigation finished animating, data
   * that loads after a tap arrived and spinners went away. Resolves early once it is quiet.
   *
   * A press often redraws twice: at once (the user's own message in a chat), then with the server's
   * reply (the next question). So a still screen isn't enough while a call is running, and after the
   * reply the screen must have redrawn too (or had its chance to).
   */
  async waitForSettle({ quietMs = 350, maxMs = 3000, untilChanged = false, spinnerGraceMs = 1500, idleGiveUpMs, busyMaxMs = 10000, callsSince, callsMaxMs = 8000, callStartMs = 0 }: SettleOptions = {}): Promise<SettleResult> {
    const start = Date.now();
    const first = this.signature().sig;
    let last = first;
    let quietSince = start;
    let changed = false;
    const since = callsSince ?? network.oldestRunning() ?? start;
    let sigInCall = first; // the screen as last seen before the server's reply
    let repliedAt: number | undefined;
    for (;;) {
      await sleep(100);
      const now = Date.now();
      const { sig, loading, busy } = this.signature();
      if (sig !== last) {
        last = sig;
        quietSince = now;
      }
      if (sig !== first) changed = true;
      const calls = network.since(since);
      // A reply that came since the last look: `last` may already show it, the look before didn't.
      if (calls.running) sigInCall = sig;
      if (calls.endedAt !== undefined) repliedAt = calls.endedAt;
      const redrawing = !calls.running && repliedAt !== undefined && sig === sigInCall && now - repliedAt < REDRAW_MS;
      const mayStillCall = !calls.running && calls.endedAt === undefined && now - start < callStartMs;
      const waitingForServer = (calls.running || redrawing || mayStillCall) && now - start < callsMaxMs;
      // A bare spinner may never stop (a "searching…" animation), so it only blocks for a while; a
      // section the app marked busy blocks until it says it's done.
      const spinnerBlocks = loading && !busy && now - start < spinnerGraceMs;
      if (now - quietSince >= quietMs && !spinnerBlocks && !busy && !waitingForServer && (changed || !untilChanged)) {
        return { changed, settled: !calls.running, loading: loading || calls.running, waitedMs: now - start };
      }
      if (idleGiveUpMs !== undefined && !changed && !loading && !waitingForServer && now - start >= idleGiveUpMs) {
        return { changed, settled: true, loading, waitedMs: now - start };
      }
      // A reply near the limit still gets time to be drawn.
      const limit = Math.max(maxMs, busy ? busyMaxMs : 0, waitingForServer ? callsMaxMs : 0, repliedAt !== undefined ? Math.min(repliedAt - start, callsMaxMs) + REDRAW_MS : 0);
      if (now - start >= limit) return { changed, settled: false, loading: loading || calls.running, waitedMs: now - start };
    }
  }

  /** Text rendering of the current screen for an LLM prompt. */
  async describe(opts?: CaptureOptions): Promise<string> {
    return formatSnapshot(await this.capture(opts));
  }

  /**
   * Performs an action. The tree is re-read first, so the element is resolved against what is on
   * screen *now* and the handler is the current one (not a stale closure from an old snapshot).
   */
  async execute(action: ScreenAction, opts: ExecuteOptions = {}): Promise<ActionResult> {
    if (action.type === 'type' && action.submit) {
      // Submit as a separate step after re-rendering, so onSubmitEditing sees the typed value.
      const typed = await this.execute({ ...action, submit: false }, opts);
      if (!typed.ok) return typed;
      const submitted = await this.execute({ type: 'submit', elementId: action.elementId }, opts);
      // A field with nothing to submit (results show as you type): the typing is what was wanted.
      return !submitted.ok && submitted.error?.includes('does not support "submit"') ? typed : submitted;
    }
    const { entries } = this.extract();
    const entry = entries.get(action.elementId);
    if (!entry) {
      const ids = [...entries.keys()];
      return { ok: false, error: `No element "${action.elementId}" on screen. Available: ${ids.length ? ids.join(', ') : 'none'}.` };
    }
    await measureEntries([entry]); // gives press events a realistic location
    const callsSince = network.acting();
    const result = await performAction(entry, action);
    this.emit({ type: 'action', action, result });
    await nextFrame();
    // Wait for what the action set off (navigation, a request, a spinner) instead of a fixed delay,
    // so the next step sees the result rather than a half-loaded screen.
    const { settled, loading } = await this.waitForSettle({ quietMs: opts.settleMs ?? 350, maxMs: opts.maxSettleMs ?? 3000, busyMaxMs: opts.busyMaxMs, callsSince, callsMaxMs: opts.callsMaxMs, callStartMs: action.type === 'type' ? TYPING_CALL_MS : 0 });
    return { ...result, ...(loading && !settled && { stillLoading: true }) };
  }

  /** Runs an LLM tool call end to end and returns a ready-to-send tool result. */
  async executeToolCall(name: string, input: unknown, opts?: ExecuteOptions & CaptureOptions): Promise<ToolCallResult> {
    if (name === WAIT_TOOL) {
      const seconds = Number(parseArgs(input)?.seconds);
      const maxMs = Math.min(10, Math.max(1, Number.isFinite(seconds) ? seconds : 5)) * 1000;
      // A still screen with no spinner after 1.5s is already loaded: don't burn the full wait.
      const r = await this.waitForSettle({ quietMs: 600, maxMs, untilChanged: true, idleGiveUpMs: 1500 });
      const secs = (r.waitedMs / 1000).toFixed(1);
      const head = r.settled && !r.changed ? `Nothing is loading; the screen is ready.` : r.settled ? `Screen updated (${secs}s).` : r.loading ? `Still loading after ${secs}s.` : r.changed ? `Still changing after ${secs}s.` : `Nothing changed in ${secs}s.`;
      return { isError: false, content: `${head}\n\nScreen now:\n${await this.describe(opts)}` };
    }
    if (name === SCROLL_TOOL) {
      const args = parseArgs(input);
      const direction: ScrollDirection = ['up', 'down', 'left', 'right'].includes(args?.direction) ? args!.direction : 'down';
      const inside = typeof args?.element_id === 'string' ? this.extract().entries.get(args.element_id)?.fiber : undefined;
      if (typeof args?.element_id === 'string' && !inside) return { isError: true, content: `No element "${args.element_id}" on screen.` };
      const r = await scrollScreen(this.getRoot(), direction, inside);
      if (r.ok) await this.waitForSettle({ quietMs: opts?.settleMs ?? 350, maxMs: opts?.maxSettleMs ?? 2000 });
      return { isError: !r.ok, content: `${r.message}\n\nScreen now:\n${await this.describe(opts)}` };
    }
    const action = toolCallToAction(name, input);
    if ('error' in action) return { isError: true, content: action.error };
    const result = await this.execute(action, opts);
    const screen = await this.describe(opts);
    const head = result.ok ? `OK: ${action.type} on ${action.elementId}.${result.error ? ` Note: ${result.error}` : ''}` : `Failed: ${result.error}`;
    const wait = result.stillLoading ? `\n(Still loading: the app is waiting for its server, so what this led to is not on the screen yet. Call ${WAIT_TOOL} before saying what is or isn't there.)` : '';
    return { isError: !result.ok, content: `${head}${wait}\n\nScreen now:\n${screen}` };
  }
}

let defaultController: ScreenContextController | null = null;

/** The controller of the most recently mounted provider, for use outside React components. */
export function getScreenContext(): ScreenContextController {
  if (!defaultController) throw new Error('ScreenContextProvider is not mounted.');
  return defaultController;
}

const Ctx = createContext<ScreenContextController | null>(null);
const AssistantCtx = createContext<VoiceAssistant | null>(null);

export interface ScreenContextProviderProps {
  children?: ReactNode;
  /** Overrides the auto-detected react-navigation route name. */
  getScreenName?: () => string | undefined;
  /**
   * Voice assistant setup. Read at the start of each session, so it can change at runtime; leaving
   * it out (e.g. turned off remotely) makes the assistant unavailable without remounting the app.
   */
  assistant?: AssistantConfig;
  /** Edge glow shown while an agent session runs. `false` turns it off. */
  glow?: false | Omit<AgentGlowProps, 'controller'>;
}

/**
 * Mount once near the app root. It only needs to be mounted; extraction walks the whole React
 * tree it belongs to (modals and navigation included), not just its children.
 */
export class ScreenContextProvider extends Component<ScreenContextProviderProps> {
  readonly controller = new ScreenContextController(
    () => currentRootOf(fiberOfInstance(this)),
    () => this.props.getScreenName?.(),
  );
  // Always there, so the assistant can come and go (props.assistant) without changing the tree.
  readonly assistant = new VoiceAssistant(this.controller, () => this.props.assistant);

  componentDidMount() {
    defaultController = this.controller;
  }

  componentDidUpdate(prev: ScreenContextProviderProps) {
    // Turned off while a session runs: end it.
    if (prev.assistant && !this.props.assistant) this.assistant.cancel();
  }

  private onTouchStart = (e: GestureResponderEvent) => {
    const { pageX, pageY, touches } = e.nativeEvent;
    this.controller.touchStart(pageX, pageY, touches?.length || 1);
  };

  private onTouchEnd = (e: GestureResponderEvent) => {
    this.controller.touchEnd(e.nativeEvent.pageX, e.nativeEvent.pageY);
  };

  componentWillUnmount() {
    this.assistant?.cancel();
    if (defaultController === this.controller) defaultController = null;
  }

  render() {
    const { glow } = this.props;
    return (
      <Ctx.Provider value={this.controller}>
        <AssistantCtx.Provider value={this.assistant}>
          {/* Watches the user's taps (capture phase: never takes the touch, the app still gets it). */}
          <View style={styles.root} collapsable={false} onTouchStartCapture={this.onTouchStart} onTouchEndCapture={this.onTouchEnd}>
            {this.props.children}
          </View>
          {glow !== false && <AgentGlow controller={this.controller} {...glow} />}
        </AssistantCtx.Provider>
      </Ctx.Provider>
    );
  }
}

export function useScreenContext(): ScreenContextController {
  const controller = useContext(Ctx);
  if (!controller) throw new Error('useScreenContext must be used inside <ScreenContextProvider>.');
  return controller;
}

export interface UseAssistant extends AssistantStatus {
  /** False when the provider has no assistant config (not set up, or turned off). */
  available: boolean;
  /** Start; while speaking, interrupt; otherwise end the session. Wire it to any button. */
  toggle: () => void;
  /** Cut the current spoken answer short and listen again. */
  interrupt: () => void;
  start: () => Promise<void>;
  cancel: () => void;
  /** Mute the user's mic; `away` also silences the agent and stops it acting (see VoiceAssistant.mute). */
  mute: (options?: { away?: boolean }) => void;
  unmute: () => void;
  /** A request typed instead of spoken; starts a session if none is running. */
  submitText: (text: string) => void;
}

export function useAssistant(): UseAssistant {
  const assistant = useContext(AssistantCtx);
  if (!assistant) throw new Error('useAssistant needs a <ScreenContextProvider> above it.');
  const status = useSyncExternalStore(
    cb => assistant.subscribe(cb),
    () => assistant.getStatus(),
  );
  return {
    ...status,
    available: assistant.available,
    toggle: () => assistant.toggle(),
    interrupt: () => assistant.interrupt(),
    start: () => assistant.start(),
    cancel: () => assistant.cancel(),
    mute: (options?: { away?: boolean }) => assistant.mute(options),
    unmute: () => assistant.unmute(),
    submitText: (text: string) => assistant.submitText(text),
  };
}

const styles = StyleSheet.create({ root: { flex: 1 } });
