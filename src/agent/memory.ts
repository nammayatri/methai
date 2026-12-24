// Remembering the conversation between sessions: the app stores it (on the phone), and a session
// started soon after the last one continues from it instead of starting over.
import type { ToolCallResult } from '../screen/ScreenContextProvider';

/** One remembered line: what the user said, what the assistant said, or what it did on the screen. */
export interface MemoryEntry {
  role: 'user' | 'assistant' | 'action';
  text: string;
}

/** What the app stores. */
export interface StoredConversation {
  entries: MemoryEntry[];
  /** When the conversation last changed (ms since epoch). */
  endedAt: number;
}

/**
 * Where the conversation is kept between sessions (and app restarts), e.g. MMKV keyed by the
 * logged-in user. Only text is stored: words and actions, never audio.
 */
export interface ConversationMemory {
  load(): StoredConversation | null | undefined | Promise<StoredConversation | null | undefined>;
  save(conversation: StoredConversation): void | Promise<void>;
  clear(): void | Promise<void>;
  /** A session started within this long of the last change continues it. Default 15 minutes. */
  withinMs?: number;
  /** The most entries kept (oldest dropped first). Default 40. */
  maxEntries?: number;
}

export const DEFAULT_MEMORY_WITHIN_MS = 15 * 60_000;
export const DEFAULT_MEMORY_ENTRIES = 40;

/** Whether a stored conversation is recent enough (and has anything) to continue. */
export function isFresh(stored: StoredConversation | null | undefined, now: number, withinMs = DEFAULT_MEMORY_WITHIN_MS): stored is StoredConversation {
  return !!stored && Array.isArray(stored.entries) && stored.entries.length > 0 && now - stored.endedAt >= 0 && now - stored.endedAt < withinMs;
}

/** The entries with one more at the end, keeping the last `max`. Empty text is skipped. */
export function remember(entries: MemoryEntry[], entry: MemoryEntry, max = DEFAULT_MEMORY_ENTRIES): MemoryEntry[] {
  const text = entry.text.trim();
  if (!text) return entries;
  return [...entries, { role: entry.role, text }].slice(-Math.max(1, max));
}

const field = (input: unknown, key: string): string | undefined => {
  if (!input || typeof input !== 'object') return undefined;
  const value: unknown = Reflect.get(input, key);
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
};

/** A screen action in a few words, e.g. `pressed btn_book_auto` or `typed into input_drop`. The typed text itself is left out: it may be a secret the user dictated. */
export function describeAction(name: string, input: unknown, result?: Pick<ToolCallResult, 'isError'>): string {
  const id = field(input, 'element_id');
  const what =
    name === 'press_element'
      ? `pressed ${id ?? 'a control'}`
      : name === 'type_text'
        ? `typed into ${id ?? 'a field'}`
        : name === 'toggle_switch'
          ? `turned ${id ?? 'a switch'} ${input !== null && typeof input === 'object' && Reflect.get(input, 'value') === false ? 'off' : 'on'}`
          : name === 'run_screen_action'
            ? `ran ${id ?? 'a screen action'}`
            : `${name.replace(/_/g, ' ')}${field(input, 'direction') ? ` ${field(input, 'direction')}` : ''}`;
  return result?.isError ? `${what} (failed)` : what;
}

/** Lines with numbers (fares, times, distances) are out of date by now, and a model repeats them. */
const hasNumbers = (text: string): boolean => /\d/.test(text);

/** The remembered conversation as a block for the system prompt; '' when there is nothing. */
export function memoryPrompt(entries: MemoryEntry[]): string {
  if (!entries.length) return '';
  const lines = entries
    .filter(e => e.role !== 'assistant' || !hasNumbers(e.text))
    .map(e => (e.role === 'user' ? `User: ${e.text}` : e.role === 'assistant' ? `You: ${e.text}` : `(You ${e.text})`));
  return [
    'Earlier conversation with this user, from a session a few minutes ago. Continue from it when they refer to it ' +
      '("and the cheaper one", "yes, book it"); the screen may have changed since, so act only on the current screen. ' +
      'Fares and options from then are out of date and left out: say fares, places and options only when the current screen lists them.',
    ...lines,
  ].join('\n');
}
