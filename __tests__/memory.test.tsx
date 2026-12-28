import { Button, Text, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import {
  describeAction,
  isFresh,
  memoryPrompt,
  remember,
  ScreenContextProvider,
  type ConversationMemory,
  type RealtimeSession,
  type RealtimeVoiceModel,
  type SessionStart,
  type StoredConversation,
} from '../src';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('memory helpers', () => {
  test('isFresh: only a non-empty conversation inside the window', () => {
    const now = 1_000_000;
    const entries = [{ role: 'user' as const, text: 'hi' }];
    expect(isFresh({ entries, endedAt: now - 60_000 }, now)).toBe(true);
    expect(isFresh({ entries, endedAt: now - 15 * 60_000 }, now)).toBe(false);
    expect(isFresh({ entries, endedAt: now - 1000 }, now, 500)).toBe(false);
    expect(isFresh({ entries: [], endedAt: now }, now)).toBe(false);
    expect(isFresh(null, now)).toBe(false);
    expect(isFresh(undefined, now)).toBe(false);
    // A clock that went backwards (or a corrupt store) is not "recent".
    expect(isFresh({ entries, endedAt: now + 60_000 }, now)).toBe(false);
  });

  test('remember: trims, skips empty text and keeps the last `max`', () => {
    let entries = remember([], { role: 'user', text: '  book an auto  ' });
    expect(entries).toEqual([{ role: 'user', text: 'book an auto' }]);
    expect(remember(entries, { role: 'assistant', text: '   ' })).toBe(entries);
    for (let i = 0; i < 5; i++) entries = remember(entries, { role: 'assistant', text: `line ${i}` }, 3);
    expect(entries.map(e => e.text)).toEqual(['line 2', 'line 3', 'line 4']);
  });

  test('describeAction: screen tools in a few words', () => {
    expect(describeAction('press_element', { element_id: 'btn_book' })).toBe('pressed btn_book');
    expect(describeAction('type_text', { element_id: 'input_drop', text: 'Majestic' })).toBe('typed into input_drop'); // typed text is never recorded: it may be a secret
    expect(describeAction('toggle_switch', { element_id: 'sw_ac', value: false })).toBe('turned sw_ac off');
    expect(describeAction('run_screen_action', { element_id: 'action_refresh' })).toBe('ran action_refresh');
    expect(describeAction('scroll_screen', { direction: 'down' })).toBe('scroll screen down');
    expect(describeAction('press_element', { element_id: 'btn_book' }, { isError: true })).toBe('pressed btn_book (failed)');
    expect(describeAction('press_element', null)).toBe('pressed a control');
  });

  test('memoryPrompt: empty for nothing, else the lines in order', () => {
    expect(memoryPrompt([])).toBe('');
    const text = memoryPrompt([
      { role: 'user', text: 'book an auto to Majestic' },
      { role: 'action', text: 'pressed btn_auto' },
      { role: 'assistant', text: 'Auto is 45 rupees. Book it?' },
    ]);
    expect(text.split('\n').slice(1)).toEqual(['User: book an auto to Majestic', '(You pressed btn_auto)']);
    expect(text).toMatch(/act only on the current screen/);
    expect(text).toMatch(/out of date and left out/);
  });

  test('memoryPrompt: what the assistant said with fares is left out, the rider\'s own words are kept', () => {
    const text = memoryPrompt([
      { role: 'user', text: 'take me to 5th block' },
      { role: 'assistant', text: 'Which ride: Meter Cab 38, Auto 148 or Sedan 1,185 rupees?' },
      { role: 'assistant', text: 'Where to?' },
    ]);
    expect(text).toContain('User: take me to 5th block');
    expect(text).toContain('You: Where to?');
    expect(text).not.toMatch(/Meter Cab|…/);
  });
});

function Ride() {
  return (
    <View>
      <Text>Auto 45 rupees</Text>
      <Button title="Choose auto" onPress={() => {}} />
    </View>
  );
}

/** A transport driven by the test: it exposes each session the core hands it. */
function scriptedTransport() {
  const sessions: RealtimeSession[] = [];
  let done: () => void = () => {};
  const transport: RealtimeVoiceModel = {
    run: s =>
      new Promise<void>(resolve => {
        sessions.push(s);
        done = resolve;
        s.signal.addEventListener('abort', () => resolve());
      }),
  };
  return { transport, last: () => sessions[sessions.length - 1], hangUp: () => done() };
}

function memoryStore(initial: StoredConversation | null = null) {
  let stored = initial;
  const memory: ConversationMemory & { stored: () => StoredConversation | null; cleared: number } = {
    load: () => stored,
    save: c => {
      stored = c;
    },
    clear: () => {
      stored = null;
      memory.cleared++;
    },
    stored: () => stored,
    cleared: 0,
  };
  return memory;
}

async function mount(config: any) {
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider assistant={config}>
        <Ride />
      </ScreenContextProvider>,
    );
  });
  const provider = r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
  return { r, assistant: provider.assistant! };
}

const tick = () => act(async () => new Promise(res => setTimeout(res, 10)));

async function session(assistant: NonNullable<ScreenContextProvider['assistant']>, t: ReturnType<typeof scriptedTransport>, script: (s: RealtimeSession) => Promise<void>) {
  let run!: Promise<void>;
  await act(async () => {
    run = assistant.start();
  });
  await tick();
  const s = t.last();
  await act(async () => script(s));
  await act(async () => {
    t.hangUp();
    await run;
  });
  return s;
}

test('a session soon after the last one continues it: words and actions reach the model', async () => {
  const t = scriptedTransport();
  const memory = memoryStore();
  const starts: SessionStart[] = [];
  const greeting = (s: SessionStart) => {
    starts.push(s);
    return s.resumed ? 'Yes, go on.' : 'Hi';
  };
  const { r, assistant } = await mount({ greeting, realtime: t.transport, memory });

  const first = await session(assistant, t, async s => {
    s.emit({ type: 'user-text', text: 'show me autos', final: true });
    await s.runTool('press_element', { element_id: 'btn_choose_auto' });
    s.emit({ type: 'agent-text', text: 'Auto is 45 rupees. Book it?' });
  });
  expect(first.instructions).not.toMatch(/Earlier conversation/);
  expect(first.greeting).toBe('Hi');
  expect(memory.stored()?.entries).toEqual([
    { role: 'user', text: 'show me autos' },
    { role: 'action', text: 'pressed btn_choose_auto' },
    { role: 'assistant', text: 'Auto is 45 rupees. Book it?' },
  ]);

  const second = await session(assistant, t, async () => {});
  expect(second.greeting).toBe('Yes, go on.');
  expect(starts.map(s => s.resumed)).toEqual([false, true]);
  expect(second.instructions).toMatch(/Earlier conversation/);
  expect(second.instructions).toContain('User: show me autos');
  expect(second.instructions).toContain('(You pressed btn_choose_auto)');
  expect(second.instructions).not.toContain('Auto is');
  // The agent rules stay, before the earlier conversation (they were dropped on resume).
  expect(second.instructions).toContain('operates a mobile app on the user\'s behalf');
  expect(second.instructions.indexOf('operates a mobile app')).toBeLessThan(second.instructions.indexOf('Earlier conversation'));
  await act(async () => r.unmount());
});

test('a stale conversation is not continued, and is cleared', async () => {
  const t = scriptedTransport();
  const memory = memoryStore({ entries: [{ role: 'user', text: 'old request' }], endedAt: Date.now() - 60 * 60_000 });
  const { r, assistant } = await mount({ greeting: 'Hi', realtime: t.transport, memory });
  const s = await session(assistant, t, async () => {});
  expect(s.instructions).not.toContain('old request');
  expect(memory.cleared).toBe(1);
  await act(async () => r.unmount());
});

test('a store that fails to load just starts fresh', async () => {
  const t = scriptedTransport();
  const memory: ConversationMemory = {
    load: () => {
      throw new Error('storage broken');
    },
    save: () => {},
    clear: () => {},
  };
  const { r, assistant } = await mount({ greeting: 'Hi', realtime: t.transport, memory });
  const s = await session(assistant, t, async () => {});
  expect(s.greeting).toBe('Hi');
  expect(s.instructions).not.toMatch(/Earlier conversation/);
  await act(async () => r.unmount());
});

test('forgetConversation clears the store, so the next session starts fresh', async () => {
  const t = scriptedTransport();
  const memory = memoryStore();
  const { r, assistant } = await mount({ greeting: 'Hi', realtime: t.transport, memory });
  await session(assistant, t, async s => {
    s.emit({ type: 'user-text', text: 'book an auto', final: true });
  });
  expect(memory.stored()?.entries).toHaveLength(1);
  await act(async () => assistant.forgetConversation());
  expect(memory.stored()).toBeNull();
  const next = await session(assistant, t, async () => {});
  expect(next.instructions).not.toContain('book an auto');
  await act(async () => r.unmount());
});
