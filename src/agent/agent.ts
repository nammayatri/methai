import { buildInstructions, type AppContext } from './llm';
import type { ScreenContextController } from '../screen/ScreenContextProvider';

/**
 * The user's request as recorded audio, for models that take speech input (e.g. the gateway's
 * models that hear audio over chat completions). `transcript` is the on-device reading: shown in the UI,
 * checked for stop phrases, and sent to models that can't hear audio.
 */
export interface SpokenRequest {
  /** Base64 audio. */
  audio: string;
  format: 'wav' | 'mp3';
  transcript?: string;
}

export type UserRequest = string | SpokenRequest;

/** The text of a request: itself, or the transcript of a spoken one. */
export const requestText = (r: UserRequest): string => (typeof r === 'string' ? r : (r.transcript ?? ''));

export interface ModelToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ModelToolResult {
  id: string;
  content: string;
  isError: boolean;
}

export interface ModelTurn {
  /** What the model said this turn (spoken to the user when the session ends). */
  text?: string;
  toolCalls: ModelToolCall[];
}

/**
 * Provider adapter for text models with tool calling. It owns the conversation history and the
 * transport (normally your backend); the agent loop only exchanges tool calls and results.
 */
export interface AgentModel {
  /** `instructions` is the system prompt (agent rules + app context) for this session. */
  start(request: UserRequest, screen: string, signal: AbortSignal, instructions: string): Promise<ModelTurn>;
  continue(results: ModelToolResult[], signal: AbortSignal): Promise<ModelTurn>;
  /** The user's reply to the model's last answer, in the same conversation (e.g. "yes, check out"). */
  followUp?(reply: UserRequest, screen: string, signal: AbortSignal): Promise<ModelTurn>;
  /**
   * The user cut the last answer off and heard only `heard` of it (undefined: not known how much).
   * Rewrite the history to match, so the model doesn't assume the rest was heard.
   */
  interrupted?(heard?: string): void;
}

export interface RunAgentOptions {
  maxSteps?: number;
  signal?: AbortSignal;
  /** Screen description captured when the request was made. Captured now if omitted. */
  screen?: string;
  /** Describes the app (screens, flows) for the system prompt. */
  app?: AppContext;
  /** Replaces the built-in agent rules (the app context is still appended). */
  systemPrompt?: string;
  /** Who the user is (saved places, history…), added to the system prompt. */
  userContext?: string;
  onToolCall?: (call: ModelToolCall, result: ModelToolResult) => void;
  /** Runs a tool call (e.g. through the assistant's middleware). Default: the screen action itself. */
  runTool?: (name: string, input: unknown) => Promise<{ isError: boolean; content: string }>;
  /** Text the model sends along with tool calls ("Sure, finding autos…"), while it keeps working. */
  onProgress?: (text: string) => void;
}

/** Runs request → tool calls → actions → … until the model answers without tools. Returns its answer. */
export function runAgent(controller: ScreenContextController, model: AgentModel, request: UserRequest, opts: RunAgentOptions = {}): Promise<string> {
  const instructions = buildInstructions(opts.app, opts.systemPrompt, opts.userContext);
  return drive(controller, model, opts, async (signal, screen) => model.start(request, screen, signal, instructions));
}

/** Continues the conversation of the last runAgent call with the user's reply. Needs `model.followUp`. */
export function runAgentFollowUp(controller: ScreenContextController, model: AgentModel, reply: UserRequest, opts: RunAgentOptions = {}): Promise<string> {
  if (!model.followUp) throw new Error('This model does not support follow-ups.');
  return drive(controller, model, opts, (signal, screen) => model.followUp!(reply, screen, signal));
}

async function drive(
  controller: ScreenContextController,
  model: AgentModel,
  opts: RunAgentOptions,
  first: (signal: AbortSignal, screen: string) => Promise<ModelTurn>,
): Promise<string> {
  const signal = opts.signal ?? new AbortController().signal;
  controller.setActive(true);
  try {
    let turn = await first(signal, opts.screen ?? (await controller.describe()));
    for (let step = 0; step < (opts.maxSteps ?? 20); step++) {
      if (turn.toolCalls.length === 0) return turn.text ?? '';
      if (turn.text?.trim()) opts.onProgress?.(turn.text.trim());
      // UI actions depend on each other, so they run in order.
      const results: ModelToolResult[] = [];
      for (const call of turn.toolCalls) {
        // Not signal.throwIfAborted(): React Native's AbortSignal polyfill (abort-controller) lacks it.
        if (signal.aborted) throw new Error('Aborted');
        const { isError, content } = await (opts.runTool ?? ((name, input) => controller.executeToolCall(name, input)))(call.name, call.input);
        const result = { id: call.id, content, isError };
        opts.onToolCall?.(call, result);
        results.push(result);
      }
      // The results (with the current screen) go back to the model now: re-baseline positional
      // element ids to this screen for its next turn.
      controller.rememberCurrentScreen();
      turn = await model.continue(results, signal);
    }
    return turn.toolCalls.length === 0 ? turn.text ?? '' : "I had to stop before finishing; it's taking too many steps.";
  } finally {
    controller.setActive(false);
  }
}
