// The one place tool calls run, for every kind of assistant (chat model, realtime voice): the screen action itself, wrapped in middleware such as "ask before paying".
import { parseArgs } from './llm';
import type { ScreenContextController, ToolCallResult } from '../screen/ScreenContextProvider';

export interface ToolCall {
  name: string;
  input: unknown;
}

/** What a tool middleware knows about the conversation when a call comes in. */
export interface ToolContext {
  /** Changes for every assistant session. */
  sessionId: number;
  /** How many times the user has spoken (or typed) this session, and their last words. */
  userTurns: number;
  lastUserText: string;
  controller: ScreenContextController;
}

export type RunTool = (call: ToolCall, ctx: ToolContext) => Promise<ToolCallResult>;
/** Wraps how tool calls run: decide, change, time or log them, then call `next` (or not). */
export type ToolMiddleware = (next: RunTool) => RunTool;

/** The first middleware is the outermost. */
export const composeTools = (run: RunTool, middleware: ToolMiddleware[]): RunTool => middleware.reduceRight((next, mw) => mw(next), run);

export interface ConfirmOptions {
  /** Controls that need a yes first, by element id and label. */
  isSensitive: (elementId: string, label: string | undefined) => boolean;
  /** Whether the user's reply agrees. Default: a yes ("yes", "sure", "go ahead", "book it", "haan"…) that doesn't start with no / don't / wait. */
  isConfirming?: (reply: string) => boolean;
}

const NEGATIVE = /\b(no|nope|nah|don'?t|do not|wait|stop|not now|never ?mind|cancel that)\b/i;
const AFFIRMATIVE = /\b(yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|confirm|book it|please do|proceed|correct|haan|han|ha|ji|theek)\b/i;

/**
 * Presses on controls matching `isSensitive` are refused until the agent has asked and the user's
 * reply to that question agreed (one yes allows one press). The refusal tells the model to ask.
 * Prompts can ask a model to confirm; only this guarantees it, for any kind of assistant.
 */
export function confirmBefore(opts: ConfirmOptions): ToolMiddleware {
  // "no problem" / "don't wait" are agreements, not refusals: strip them before negating.
  const isConfirming =
    opts.isConfirming ??
    ((reply: string) => AFFIRMATIVE.test(reply) && !NEGATIVE.test(reply.replace(/\b(no problem|no worries|no rush|don't wait)\b/gi, '')));
  // When the agent was last refused (and so asked) about each control, and the reply that
  // already allowed a press, as session:turn. A yes counts only as the immediate next turn
  // after being asked, and only for the control that was asked about.
  const askedAt = new Map<string, { session: number; turn: number }>();
  let usedYes = '';
  return next => async (call, ctx) => {
    const id = parseArgs(call.input)?.element_id;
    if (typeof id !== 'string') return next(call, ctx);
    let label: string | undefined;
    try {
      label = ctx.controller.captureSync().elements.find(e => e.id === id)?.label;
    } catch {}
    if (!opts.isSensitive(id, label)) return next(call, ctx);
    const reply = `${ctx.sessionId}:${ctx.userTurns}`;
    const asked = askedAt.get(id);
    const answeredQuestion = asked?.session === ctx.sessionId && ctx.userTurns === asked.turn + 1;
    if (answeredQuestion && reply !== usedYes && isConfirming(ctx.lastUserText)) {
      usedYes = reply;
      return next(call, ctx);
    }
    askedAt.set(id, { session: ctx.sessionId, turn: ctx.userTurns });
    return {
      isError: true,
      content: `Not done: "${label ?? id}" needs the user's explicit yes first. Ask them in one short question with the key detail (what and how much), and wait for the answer.`,
    };
  };
}

/**
 * Fails a tool call that takes longer than `ms`, so a stuck screen doesn't stall the conversation.
 * The underlying call cannot be cancelled, so an identical retry while it is still running is
 * refused instead of firing the same action twice.
 */
export function toolTimeout(ms: number): ToolMiddleware {
  const running = new Set<string>();
  return next => (call, ctx) => {
    let key = '';
    try {
      key = `${call.name}:${JSON.stringify(call.input ?? null)}`;
    } catch {}
    if (key && running.has(key)) {
      return Promise.resolve({ isError: true, content: 'Not done: this is already running; wait for it to finish before trying again.' });
    }
    if (key) running.add(key);
    const done = () => running.delete(key);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve({ isError: true, content: `Not finished after ${ms / 1000}s; check the screen before trying again.` }), ms);
      next(call, ctx).then(
        result => {
          clearTimeout(timer);
          done();
          resolve(result);
        },
        err => {
          clearTimeout(timer);
          done();
          resolve({ isError: true, content: `Failed: ${err?.message ?? String(err)}` });
        },
      );
    });
  };
}
