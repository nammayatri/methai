import { useState } from 'react';
import { Button, Text, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { elementAt, floatToPcm16Base64, openAIRealtimeModel, openAIRealtimeProtocol, pcm16Base64ToFloat, resample, ScreenContextProvider, userTapNote, type PcmAudioIO, type ScreenElement } from '../src';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

test('pcm16 base64 round trip and resampling', () => {
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1, 0.25]);
  const back = pcm16Base64ToFloat(floatToPcm16Base64(samples));
  back.forEach((v, i) => expect(v).toBeCloseTo(samples[i], 3));
  expect(floatToPcm16Base64(new Float32Array([0]))).toBe('AAA=');
  expect(resample(new Float32Array(480), 48000, 24000)).toHaveLength(240);
});

class FakeWS {
  static last: FakeWS;
  readyState = 0;
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (m: { data: string }) => void;
  onclose?: (e: any) => void;
  onerror?: (e: any) => void;
  constructor(
    public url: string,
    _protocols: string[],
    public options?: { headers: Record<string, string> },
  ) {
    FakeWS.last = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  server(event: object) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

function fakeAudio() {
  const log: string[] = [];
  let onChunk: ((c: string, voice?: number) => void) | undefined;
  const audio: PcmAudioIO = {
    async startCapture(cb) {
      log.push('capture');
      onChunk = cb;
    },
    async stopCapture() {
      log.push('stop');
    },
    play: chunk => log.push(`play:${chunk}`),
    flush: () => log.push('flush'),
    drained: async () => {},
    close: async () => {},
  };
  return { audio, log, mic: (c: string, voice?: number) => onChunk?.(c, voice) };
}

describe('the connection is lost', () => {
  const start = async (options: object = {}, session: object = {}) => {
    const { audio, log } = fakeAudio();
    const model = openAIRealtimeModel({ connect: async () => ({ url: 'wss://gw/v1/realtime' }), audio, WebSocketImpl: FakeWS, ...options });
    const ran: string[] = [];
    const base = { greeting: 'Hi', instructions: '', screen: 'Home', tools: [], voiceInterruptions: 'smart', signal: new AbortController().signal, emit: () => {}, handle: () => {} };
    const runTool = async (name: string) => (ran.push(name), { isError: false, content: 'ok' });
    const end: { error?: any; over: boolean } = { over: false };
    void model
      .run({ ...base, runTool, ...session } as unknown as Parameters<typeof model.run>[0])
      .catch(e => (end.error = e))
      .finally(() => (end.over = true));
    await jest.advanceTimersByTimeAsync(5);
    const checks = () => FakeWS.last.sent.filter(m => m.type === 'session.update').length - 1; // the first opens the session
    return { ws: FakeWS.last, end, ran, log, checks };
  };
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('the server goes silent on an open socket: the session ends and says why', async () => {
    const t = await start();
    t.ws.server({ type: 'session.updated' });
    await jest.advanceTimersByTimeAsync(5000);
    expect(t.checks()).toBe(1);
    expect(t.end.over).toBe(false);
    await jest.advanceTimersByTimeAsync(7000);
    expect(t.end.error).toMatchObject({ connectionLost: true });
    expect(t.ws.readyState).toBe(3);
  });

  test('a quiet server that answers, even slowly, keeps the session', async () => {
    const t = await start();
    for (let i = 0; i < 10; i++) {
      const before = t.checks();
      while (t.checks() === before) await jest.advanceTimersByTimeAsync(1000);
      await jest.advanceTimersByTimeAsync(3000);
      t.ws.server({ type: 'session.updated' });
    }
    expect(t.end.over).toBe(false);
  });

  test('muted: the server is not asked, and the session stays', async () => {
    const t = await start({}, { muted: true });
    await jest.advanceTimersByTimeAsync(30_000);
    expect(t.checks()).toBe(0);
    expect(t.end.over).toBe(false);
  });

  test('the phone says there is no internet: it ends at once, and stops watching', async () => {
    let lost!: () => void;
    const stop = jest.fn();
    const t = await start({ watchConnection: (cb: () => void) => ((lost = cb), stop) });
    lost();
    await jest.advanceTimersByTimeAsync(1);
    expect(t.end.error).toMatchObject({ connectionLost: true });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('no internet from the start: the mic never opens', async () => {
    const stop = jest.fn();
    const t = await start({ micDuringGreeting: true, watchConnection: (cb: () => void) => (cb(), stop) });
    expect(t.end.error).toMatchObject({ connectionLost: true });
    expect(t.log).not.toContain('capture');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('a socket that never opens is given up on', async () => {
    class NeverOpens {
      readyState = 0;
      send() {}
      close() {}
    }
    const t = await start({ WebSocketImpl: NeverOpens });
    await jest.advanceTimersByTimeAsync(10_000);
    expect(t.end.error).toMatchObject({ connectionLost: true });
  });

  test('cut off mid-conversation is an error; the agent hanging up is not', async () => {
    const said = { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'Hello' };
    const cut = await start();
    cut.ws.server(said);
    cut.ws.onclose?.({ code: 1006 });
    await jest.advanceTimersByTimeAsync(1);
    expect(cut.end.error).toMatchObject({ connectionLost: true });
    const hungUp = await start();
    hungUp.ws.server(said);
    hungUp.ws.onclose?.({ code: 1000 });
    await jest.advanceTimersByTimeAsync(1);
    expect(hungUp.end).toEqual({ over: true });
  });

  test('lost while pressing: the presses still waiting are not done', async () => {
    let lost!: () => void;
    const ran: string[] = [];
    const t = await start(
      { watchConnection: (cb: () => void) => ((lost = cb), () => {}) },
      { runTool: async (name: string) => (ran.push(name), lost(), { isError: false, content: 'ok' }) },
    );
    const call = (id: string, name: string) => ({ type: 'function_call', call_id: id, name, arguments: '{}' });
    t.ws.server({ type: 'response.done', response: { output: [call('c1', 'scroll'), call('c2', 'press_element')] } });
    await jest.advanceTimersByTimeAsync(5);
    expect(ran).toEqual(['scroll']);
  });
});

const tick = () => act(async () => new Promise(r => setTimeout(r, 0)));

function Shop() {
  const [ordered, setOrdered] = useState(false);
  return (
    <View>
      <Text>{ordered ? 'Order placed' : 'Cart: 1 item'}</Text>
      <Button title="Place order" onPress={() => setOrdered(true)} />
    </View>
  );
}

test('speech-to-speech session: greeting, mic, tool call on the live screen, answer, follow-up timeout', async () => {
  const { audio, log, mic } = fakeAudio();
  const realtime = openAIRealtimeModel({
    connect: async () => ({ url: 'wss://gw/v1/realtime?model=<model>', headers: { Authorization: 'Bearer eph' } }),
    audio,
    voice: 'alloy',
    WebSocketImpl: FakeWS,
  });

  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider
        assistant={{
          idleTimeoutMs: 20,
          greeting: 'Hey, what do you need?',
          realtime,
          app: {
            name: 'FreshCart',
            description: 'Grocery delivery in 20 minutes.',
            screens: [{ name: 'Shop', description: 'Products and the cart', howToReach: 'the Shop tab' }],
            flows: [{ name: 'Order', steps: 'Shop → add items → Checkout' }],
            instructions: 'Prices are in rupees.',
          },
        }}
      >
        <Shop />
      </ScreenContextProvider>,
    );
  });
  const provider = r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
  const assistant = provider.assistant!;

  let run!: Promise<void>;
  await act(async () => {
    run = assistant.start();
  });
  await tick();
  const ws = FakeWS.last;
  expect(ws.options?.headers.Authorization).toBe('Bearer eph');

  const [update, greet] = ws.sent;
  expect(update.type).toBe('session.update');
  expect(update.session.audio.output.voice).toBe('alloy');
  expect(update.session.audio.input.turn_detection).toEqual({ type: 'semantic_vad', eagerness: 'auto' });
  expect(update.session.tools.map((t: any) => t.name)).toEqual(['press_element', 'type_text', 'toggle_switch', 'wait_for_screen', 'scroll', 'run_screen_action', 'end_conversation']);
  expect(update.session.instructions).toContain('[btn_place_order] button "Place order"');
  expect(update.session.instructions).toContain('About the app: FreshCart\nGrocery delivery in 20 minutes.');
  expect(update.session.instructions).toContain('- Shop: Products and the cart (reach it via the Shop tab)');
  expect(update.session.instructions).toContain('- Order: Shop → add items → Checkout');
  expect(update.session.instructions).toContain('Prices are in rupees.');
  expect(greet.response.instructions).toContain('Hey, what do you need?');

  // Greeting audio, then the mic opens.
  await act(async () => {
    ws.server({ type: 'response.output_audio.delta', delta: 'AAA=' });
    ws.server({ type: 'response.done', response: { status: 'completed', output: [] } });
  });
  await tick();
  expect(log).toEqual(['play:AAA=', 'capture']);
  expect(assistant.getStatus().state).toBe('listening');
  await act(async () => new Promise(r => setTimeout(r, 350))); // past the greeting's echo
  mic('BBBB');
  expect(ws.sent.at(-1)).toEqual({ type: 'input_audio_buffer.append', audio: 'BBBB' });

  // User speaks, model calls a tool against the auto-discovered button.
  await act(async () => {
    ws.server({ type: 'input_audio_buffer.speech_started' });
    ws.server({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'place my order' });
    ws.server({ type: 'response.done', response: { status: 'completed', output: [{ type: 'function_call', call_id: 'c1', name: 'press_element', arguments: '{"element_id":"btn_place_order"}' }] } });
  });
  await act(async () => new Promise(r => setTimeout(r, 900))); // action settle time
  const out = ws.sent.find(e => e.type === 'conversation.item.create');
  expect(out.item.call_id).toBe('c1');
  expect(out.item.output).toMatch(/^OK: press on btn_place_order/);
  expect(out.item.output).toContain('Order placed');
  expect(ws.sent.at(-1)).toEqual({ type: 'response.create' });
  expect(assistant.getStatus().transcript).toBe('place my order');
  expect(ws.sent.some(e => e.type === 'conversation.item.truncate')).toBe(false); // the greeting had finished

  // The user talks over an answer: it stops, and the model learns how much was heard.
  await act(async () => {
    ws.server({ type: 'response.output_audio.delta', item_id: 'a0', delta: 'DDDD' });
    ws.server({ type: 'input_audio_buffer.speech_started' });
  });
  expect(ws.sent.find(e => e.type === 'conversation.item.truncate')).toMatchObject({ item_id: 'a0', content_index: 0, audio_end_ms: expect.any(Number) });

  // Spoken answer, then nobody replies within the follow-up window: session ends.
  await act(async () => {
    ws.server({ type: 'response.output_audio.delta', delta: 'CCCC' });
    ws.server({ type: 'response.done', response: { status: 'completed', output: [] } });
    await run;
  });
  expect(log).toContain('flush'); // barge-in on speech_started
  expect(log.at(-1)).toBe('stop');
  expect(assistant.getStatus().state).toBe('idle');
  expect(provider.controller.active).toBe(false);
  await act(async () => r.unmount());
});

test('only real errors end the session: a reply already in progress or nothing to cancel is harmless', () => {
  const protocol = openAIRealtimeProtocol();
  const fatal = (code: string, message: string) => (protocol.parse({ type: 'error', error: { code, message } }) as any[])[0].fatal;
  // The user spoke while a tool ran: the model started a reply itself, then ours was refused.
  expect(fatal('conversation_already_has_active_response', 'a response is already in progress')).toBe(false);
  expect(fatal('response_cancel_not_active', 'no response in progress to cancel')).toBe(false);
  expect(fatal('', 'truncation failed: audio already finished')).toBe(false);
  expect(fatal('server_error', 'internal error')).toBe(true);
});

test('a changed screen replaces the one in the instructions, keeping the rules and tools', () => {
  const protocol = openAIRealtimeProtocol();
  expect(protocol.screen!('Screen: Search')).toEqual([]); // nothing to update before the session opens
  protocol.open.messages({ greeting: 'Hi', instructions: 'Be brief.', screen: 'Screen: Home', tools: [], signal: new AbortController().signal } as any);
  const [update] = protocol.screen!('Screen: Search') as any[];
  expect(update.type).toBe('session.update');
  expect(update.session.instructions).toBe('Be brief.\n\nCurrent screen:\nScreen: Search');
  expect(update.session.tools.map((t: any) => t.name)).toEqual(['end_conversation']);
});

const el = (id: string, x: number, y: number, width: number, height: number, extra: Partial<ScreenElement> = {}): ScreenElement => ({
  id,
  kind: 'button',
  label: id,
  actions: ['press'],
  disabled: false,
  bounds: { x, y, width, height },
  ...extra,
});

test('elementAt finds the smallest enabled control under the finger', () => {
  const card = el('card', 0, 0, 300, 200);
  const book = el('book', 20, 120, 100, 40);
  const off = el('off', 20, 120, 50, 20, { disabled: true });
  const unmeasured = { ...el('unmeasured', 0, 0, 1, 1), bounds: undefined };
  expect(elementAt([card, book, off, unmeasured], 30, 130)?.id).toBe('book'); // the button inside the card, not the disabled one
  expect(elementAt([card, book], 250, 20)?.id).toBe('card');
  expect(elementAt([card, book], 400, 400)).toBeUndefined();
  expect(elementAt([], 10, 10)).toBeUndefined();
});

test('userTapNote names what the user tapped, in order', () => {
  expect(userTapNote(['Auto,  ₹45', 'Book'])).toBe(
    '(The user tapped "Auto, ₹45", then "Book" on the screen themselves. Go by what they chose and the current screen; don\'t redo it.)',
  );
  expect(userTapNote(['x'.repeat(200)])).toContain(`"${'x'.repeat(80)}"`);
  expect(userTapNote([])).toBe('');
  expect(userTapNote(['  '])).toBe('');
});

test('a short touch on a control is a tap, only while a session runs; scrolls and long holds are not', async () => {
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider>
        <Shop />
      </ScreenContextProvider>,
    );
  });
  const controller = (r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).controller;
  const button = el('btn_place_order', 0, 100, 200, 50, { label: 'Place order' });
  const capture = jest.spyOn(controller, 'capture').mockResolvedValue({ capturedAt: 0, elements: [button], texts: [] });
  const tapped: string[] = [];
  controller.subscribe(e => e.type === 'user-tap' && tapped.push(e.element.label));
  const flush = () => act(async () => new Promise(res => setTimeout(res, 0)));

  controller.touchStart(10, 120);
  controller.touchEnd(10, 120);
  await flush();
  expect(tapped).toEqual([]); // no session: nothing measured or reported
  expect(capture).not.toHaveBeenCalled();

  controller.setActive(true);
  controller.touchStart(10, 120);
  controller.touchEnd(14, 122); // a little wobble is still a tap
  await flush();
  expect(tapped).toEqual(['Place order']);

  controller.touchStart(10, 120);
  controller.touchEnd(10, 300); // a scroll
  controller.touchStart(10, 10);
  controller.touchEnd(10, 10); // nothing there
  controller.touchStart(10, 120, 2);
  controller.touchEnd(10, 120); // a pinch
  await flush();
  expect(tapped).toEqual(['Place order']);

  const now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  controller.touchStart(10, 120);
  clock.mockReturnValue(now + 1000);
  controller.touchEnd(10, 120); // held too long
  clock.mockRestore();
  await flush();
  expect(tapped).toEqual(['Place order']);
  controller.setActive(false);
  await act(async () => r.unmount());
});

test('the user tapping during a session: the model is told what they tapped and gets the new screen, without a reply', async () => {
  const { audio } = fakeAudio();
  const realtime = openAIRealtimeModel({ connect: async () => ({ url: 'wss://gw/v1/realtime' }), audio, WebSocketImpl: FakeWS });
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider assistant={{ idleTimeoutMs: 5000, greeting: 'Hi', realtime }}>
        <Shop />
      </ScreenContextProvider>,
    );
  });
  const provider = r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
  let run!: Promise<void>;
  await act(async () => {
    run = provider.assistant!.start();
  });
  await tick();
  const ws = FakeWS.last;
  await act(async () => {
    ws.server({ type: 'response.output_audio.delta', delta: 'AAA=' });
    ws.server({ type: 'response.done', response: { status: 'completed', output: [] } });
  });
  await tick();
  const before = ws.sent.length;

  // The finger lands on "Place order"; the app handles the press itself.
  const capture = jest.spyOn(provider.controller, 'capture').mockResolvedValue({ capturedAt: 0, elements: [el('btn_place_order', 0, 100, 200, 50, { label: 'Place order' })], texts: [] });
  provider.controller.touchStart(50, 120);
  await act(async () => {
    r.root.findByType(Button).props.onPress();
  });
  provider.controller.touchEnd(50, 120);
  capture.mockRestore();
  await act(async () => new Promise(res => setTimeout(res, 900))); // the screen settles

  const sent = ws.sent.slice(before);
  const note = sent.find(e => e.type === 'conversation.item.create');
  expect(note.item.role).toBe('system');
  expect(note.item.content[0].text).toMatch(/^\(The user tapped "Place order" on the screen themselves\./);
  expect(note.item.content[0].text).toContain('Order placed');
  expect(sent.find(e => e.type === 'session.update').session.instructions).toContain('Order placed');
  expect(sent.some(e => e.type === 'response.create')).toBe(false); // a note, not a turn

  await act(async () => {
    provider.assistant!.cancel();
    await run;
  });
  await act(async () => r.unmount());
});

test('the phone ends the user\'s turn when asked to: a commit after their quiet, and none otherwise', async () => {
  const run = async (turnEnd?: { stopProbability: number; silenceMs: number }) => {
    const { audio, mic } = fakeAudio();
    const model = openAIRealtimeModel({ connect: async () => ({ url: 'wss://gw/v1/realtime' }), audio, WebSocketImpl: FakeWS, turnEnd });
    const stop = new AbortController();
    const session = { greeting: 'Hi', instructions: '', screen: '', tools: [], voiceInterruptions: 'smart', signal: stop.signal, emit: () => {}, handle: () => {} };
    const done = model.run(session as unknown as Parameters<typeof model.run>[0]);
    await new Promise(r => setTimeout(r, 5));
    const ws = FakeWS.last;
    ws.server({ type: 'response.done', response: { output: [] } }); // the greeting is over: the mic opens
    await new Promise(r => setTimeout(r, 5));
    const chunk = floatToPcm16Base64(new Float32Array(2400).fill(0.1));
    for (let i = 0; i < 5; i++) mic(chunk, 0.9);
    for (let i = 0; i < 8; i++) mic(chunk, 0.3);
    stop.abort();
    await done;
    return ws.sent.map(m => m.type).filter(t => t.startsWith('input_audio_buffer'));
  };
  const append = 'input_audio_buffer.append';
  expect(await run({ stopProbability: 0.4, silenceMs: 500 })).toEqual([...Array(11).fill(append), 'input_audio_buffer.commit', ...Array(3).fill(append)]);
  expect(await run()).toEqual(Array(13).fill(append));
});

test('ending a turn the server had just ended is harmless', () => {
  const p = openAIRealtimeProtocol();
  const error = { code: 'input_audio_buffer_commit_empty', message: 'the input audio buffer holds less than 100 ms of audio' };
  expect(p.parse({ type: 'error', error })).toEqual([expect.objectContaining({ type: 'error', fatal: false })]);
});

describe('the mic during the greeting', () => {
  const start = async (micDuringGreeting?: boolean) => {
    const { audio, log, mic } = fakeAudio();
    const model = openAIRealtimeModel({ connect: async () => ({ url: 'wss://gw/v1/realtime' }), audio, WebSocketImpl: FakeWS, turnEnd: {}, micDuringGreeting });
    const stop = new AbortController();
    const events: string[] = [];
    const session = { greeting: 'Hi', instructions: '', screen: '', tools: [], voiceInterruptions: 'smart', signal: stop.signal, emit: (e: { type: string }) => events.push(e.type), handle: () => {} };
    const done = model.run(session as unknown as Parameters<typeof model.run>[0]);
    await new Promise(r => setTimeout(r, 5));
    const ws = FakeWS.last;
    const level = (l: number) => floatToPcm16Base64(new Float32Array(2400).fill((l / 1.6) ** 2));
    return {
      ws, log, events, done, stop,
      hear: (l: number, voice: number, times: number) => { for (let i = 0; i < times; i++) mic(level(l), voice); },
      greets: () => ws.server({ type: 'response.output_audio.delta', item_id: 'g', delta: floatToPcm16Base64(new Float32Array(72000).fill((0.6 / 1.6) ** 2)) }),
      sent: (type: string) => ws.sent.filter(m => m.type === type).length,
    };
  };
  const APPEND = 'input_audio_buffer.append';
  const COMMIT = 'input_audio_buffer.commit';

  test('off by default: the mic opens after the greeting', async () => {
    const t = await start();
    expect(t.log).toEqual([]);
    t.stop.abort();
    await t.done;
  });

  test('talking over the greeting stops it, and those words are sent and answered', async () => {
    const t = await start(true);
    expect(t.log).toEqual(['capture']);
    t.greets();
    t.hear(0.1, 0.1, 12); // its echo, quiet
    expect(t.sent(APPEND)).toBe(0);
    t.hear(0.6, 0.95, 2);
    expect(t.log).toContain('flush');
    expect(t.events).toContain('interrupted');
    expect(t.sent('response.cancel')).toBe(1);
    expect(t.sent(APPEND)).toBeGreaterThanOrEqual(2);
    t.hear(0.1, 0.1, 5);
    expect(t.sent(COMMIT)).toBe(1);
    t.stop.abort();
    await t.done;
  });

  test('talk and noise before the greeting starts are not sent, and start no turn', async () => {
    const t = await start(true);
    t.hear(0.6, 0.95, 5);
    t.hear(0.1, 0.1, 10);
    expect(t.sent(APPEND) + t.sent(COMMIT)).toBe(0);
    expect(t.events).not.toContain('user-speaking');
    t.stop.abort();
    await t.done;
  });

  test('closed while the mic is still opening: it is turned off again', async () => {
    const calls: string[] = [];
    let opened!: () => void;
    const audio: PcmAudioIO = { startCapture: () => new Promise(r => (opened = () => { calls.push('on'); r(); })), stopCapture: async () => { calls.push('off'); }, play: () => {}, flush: () => {}, drained: async () => {}, close: async () => {} };
    const model = openAIRealtimeModel({ connect: async () => ({ url: 'wss://gw/v1/realtime' }), audio, WebSocketImpl: FakeWS, micDuringGreeting: true });
    const stop = new AbortController();
    const session = { greeting: 'Hi', instructions: '', screen: '', tools: [], voiceInterruptions: 'smart', signal: stop.signal, emit: () => {}, handle: () => {} };
    const done = model.run(session as unknown as Parameters<typeof model.run>[0]);
    await new Promise(r => setTimeout(r, 5));
    stop.abort();
    await done;
    opened();
    await new Promise(r => setTimeout(r, 0));
    expect(calls.at(-1)).toBe('off');
  });
});

/** Answers a press at once, and shows what it led to only later (a push from the server, not a call). */
function SlowChat() {
  const [lines, setLines] = useState<string[]>([]);
  const add = (l: string) => setLines(all => [...all, l]);
  return (
    <View>
      {lines.map(l => (
        <Text key={l}>{l}</Text>
      ))}
      <Button
        title="No"
        onPress={() => {
          add('You said No');
          setTimeout(() => add('Type your question'), 1500);
        }}
      />
    </View>
  );
}

test('what an action led to comes after its result: the model gets the new screen, without being asked to speak', async () => {
  const { audio } = fakeAudio();
  const realtime = openAIRealtimeModel({ connect: async () => ({ url: 'wss://gw' }), audio, WebSocketImpl: FakeWS });
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider assistant={{ greeting: 'Hi', realtime }}>
        <SlowChat />
      </ScreenContextProvider>,
    );
  });
  const assistant = (r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).assistant!;
  let run!: Promise<void>;
  await act(async () => {
    run = assistant.start();
  });
  await tick();
  const ws = FakeWS.last;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  ws.server({ type: 'response.done', response: { status: 'completed', output: [{ type: 'function_call', call_id: 'c1', name: 'press_element', arguments: '{"element_id":"btn_no"}' }] } });
  await new Promise(res => setTimeout(res, 3000));
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const items = ws.sent.filter(e => e.type === 'conversation.item.create').map(e => e.item);
  expect(items[0].output).not.toContain('Type your question');
  const notes = items.filter(i => i.role === 'system').map(i => i.content[0].text);
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain('Type your question');
  expect(ws.sent.filter(e => e.type === 'response.create' && !e.response)).toHaveLength(1); // only the one after the press

  await act(async () => {
    assistant.cancel();
    await run;
  });
  await act(async () => r.unmount());
});
