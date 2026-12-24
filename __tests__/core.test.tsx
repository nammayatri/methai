import { useState } from 'react';
import { Button, Text, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { describeEvent, ScreenContextProvider, type AgentModel, type AssistantEvent, type RealtimeSession, type RealtimeVoiceModel, type VoiceIO } from '../src';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function Ride() {
  const [booked, setBooked] = useState(false);
  return (
    <View>
      <Text>{booked ? 'Ride booked' : 'Auto 45 rupees'}</Text>
      <Button title="Book ride" onPress={() => setBooked(true)} />
    </View>
  );
}

const confirm = { isSensitive: (_id: string, label?: string) => /book/i.test(label ?? '') };

/** A transport driven by the test: it exposes the session the core hands it. */
function scriptedTransport() {
  let session!: RealtimeSession;
  let done!: () => void;
  const transport: RealtimeVoiceModel = {
    run: s =>
      new Promise<void>(resolve => {
        session = s;
        done = resolve;
        s.signal.addEventListener('abort', () => resolve());
      }),
  };
  return { transport, session: () => session, hangUp: () => done() };
}

async function mount(assistant: any) {
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider assistant={assistant}>
        <Ride />
      </ScreenContextProvider>,
    );
  });
  const provider = r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
  return { r, provider, assistant: provider.assistant! };
}

const settle = () => act(async () => new Promise(r => setTimeout(r, 900)));

test('confirm: a realtime agent cannot book before the user says yes', async () => {
  const t = scriptedTransport();
  const events: AssistantEvent[] = [];
  const { r, provider, assistant } = await mount({ greeting: 'Hi', realtime: t.transport, confirm, onEvent: (e: AssistantEvent) => events.push(e) });
  let run!: Promise<void>;
  await act(async () => {
    run = assistant.start();
  });
  await act(async () => new Promise(res => setTimeout(res, 10)));
  const s = t.session();

  await act(async () => s.emit({ type: 'user-text', text: 'book an auto to Cubbon Park', final: true }));
  const refused = await s.runTool('press_element', { element_id: 'btn_book_ride' });
  expect(refused.isError).toBe(true);
  expect(refused.content).toMatch(/needs the user's explicit yes/);
  expect(provider.controller.captureSync().elements.some(e => e.label === 'Book ride')).toBe(true);

  await act(async () => s.emit({ type: 'user-text', text: 'yes please', final: true }));
  let booked!: Awaited<ReturnType<RealtimeSession['runTool']>>;
  await act(async () => {
    booked = await s.runTool('press_element', { element_id: 'btn_book_ride' });
  });
  await settle();
  expect(booked.isError).toBe(false);
  expect(provider.controller.captureSync().texts.join(' ')).toContain('Ride booked');
  // One yes, one press.
  expect((await s.runTool('press_element', { element_id: 'btn_book_ride' })).isError).toBe(true);

  await act(async () => {
    t.hangUp();
    await run;
  });
  expect(events.filter(e => e.type === 'tool').map(e => (e as any).result.isError)).toEqual([true, false, true]);
  expect(events.at(-1)).toEqual({ type: 'session-end', reason: 'agent' });
  await act(async () => r.unmount());
});

test('confirm: the same rule holds for a chat model', async () => {
  const voice: VoiceIO = {
    speak: async () => {},
    listen: (() => {
      const said = ['book a ride', 'yes', ''];
      return async () => said.shift() ?? '';
    })(),
  };
  const results: string[] = [];
  let step = 0;
  const model: AgentModel = {
    start: async () => ({ toolCalls: [{ id: 'a', name: 'press_element', input: { element_id: 'btn_book_ride' } }] }),
    continue: async res => {
      results.push(res[0].content.split('\n')[0]);
      return step++ === 0 ? { text: 'Book the Auto for 45 rupees?', toolCalls: [] } : { text: 'Booked.', toolCalls: [] };
    },
    followUp: async () => ({ toolCalls: [{ id: 'b', name: 'press_element', input: { element_id: 'btn_book_ride' } }] }),
  };
  const { r, assistant } = await mount({ greeting: 'Hi', voice, model, confirm, endOnSilence: true });
  await act(async () => {
    await assistant.start();
  });
  expect(results[0]).toMatch(/^Not done: "Book ride" needs the user's explicit yes/);
  expect(results[1]).toMatch(/^OK: press on btn_book_ride/);
  await act(async () => r.unmount());
});

test('the trace says why a realtime session ended: silence after the greeting', async () => {
  const t = scriptedTransport();
  const events: AssistantEvent[] = [];
  const { r, assistant } = await mount({ greeting: 'Hi', realtime: t.transport, noSpeechTimeoutMs: 30, onEvent: (e: AssistantEvent) => events.push(e) });
  let run!: Promise<void>;
  await act(async () => {
    run = assistant.start();
  });
  await act(async () => new Promise(res => setTimeout(res, 10)));
  await act(async () => {
    t.session().emit({ type: 'agent-audio', level: 0.5 });
    t.session().emit({ type: 'agent-done' });
    await run;
  });
  expect(events.at(-1)).toEqual({ type: 'session-end', reason: 'silence' });
  expect(describeEvent(events.at(-1)!)).toBe('session end: silence');
  await act(async () => r.unmount());
});

test('confirm: a yes counts only as the answer to the question; an echoed typed request is not a turn', async () => {
  const t = scriptedTransport();
  const sent: string[] = [];
  const { r, assistant } = await mount({ greeting: 'Hi', realtime: t.transport, confirm });
  let run!: Promise<void>;
  await act(async () => {
    run = assistant.start();
  });
  await act(async () => new Promise(res => setTimeout(res, 10)));
  const s = t.session();
  s.handle({ text: text => sent.push(text) });
  await act(async () => s.emit({ type: 'agent-done' }));

  // Typed, then repeated back by the transport as the user's words: still one turn.
  await act(async () => assistant.submitText('book an auto to Cubbon Park'));
  await act(async () => s.emit({ type: 'user-text', text: 'book an auto to Cubbon Park', final: true }));
  expect(sent).toEqual(['book an auto to Cubbon Park']);
  expect(assistant.getStatus().log.filter(m => m.role === 'user')).toHaveLength(1);
  expect((await s.runTool('press_element', { element_id: 'btn_book_ride' })).isError).toBe(true);

  // After the refusal (the agent asked): a reply that isn't a yes allows nothing; a yes allows one press.
  await act(async () => s.emit({ type: 'user-text', text: 'and make it quick', final: true }));
  expect((await s.runTool('press_element', { element_id: 'btn_book_ride' })).isError).toBe(true);
  await act(async () => s.emit({ type: 'user-text', text: 'please book it', final: true }));
  let booked!: Awaited<ReturnType<RealtimeSession['runTool']>>;
  await act(async () => {
    booked = await s.runTool('press_element', { element_id: 'btn_book_ride' });
  });
  expect(booked.isError).toBe(false);
  await act(async () => {
    t.hangUp();
    await run;
  });
  await act(async () => r.unmount());
});

test('confirm: without being asked first, a later message is not a yes', async () => {
  const t = scriptedTransport();
  const { r, assistant } = await mount({ greeting: 'Hi', realtime: t.transport, confirm });
  let run!: Promise<void>;
  await act(async () => {
    run = assistant.start();
  });
  await act(async () => new Promise(res => setTimeout(res, 10)));
  const s = t.session();
  await act(async () => {
    s.emit({ type: 'user-text', text: 'book an auto', final: true });
    s.emit({ type: 'user-text', text: 'to Cubbon Park', final: true });
  });
  expect((await s.runTool('press_element', { element_id: 'btn_book_ride' })).isError).toBe(true);
  await act(async () => {
    t.hangUp();
    await run;
  });
  await act(async () => r.unmount());
});

describe('mute', () => {
  const wait = (ms: number) => act(async () => new Promise(res => setTimeout(res, ms)));
  const open = async (more: object = {}) => {
    const t = scriptedTransport();
    const m = await mount({ greeting: 'Hi', realtime: t.transport, noSpeechTimeoutMs: 40, ...more });
    await act(async () => void m.assistant.start());
    await wait(10);
    const interrupt = jest.fn();
    t.session().handle({ interrupt });
    return { ...m, t, interrupt };
  };

  test('the mute button keeps the session open past the silence timeout, until unmuted', async () => {
    const { r, assistant, t, interrupt } = await open();
    await act(async () => {
      t.session().emit({ type: 'agent-audio', level: 0.5 });
      assistant.mute();
      t.session().emit({ type: 'agent-done' });
    });
    expect(t.session().muted).toBe(true);
    expect(interrupt).not.toHaveBeenCalled(); // the user only muted themselves
    await wait(80);
    expect(assistant.getStatus()).toMatchObject({ state: 'listening', muted: true });
    await act(async () => assistant.unmute());
    expect(t.session().muted).toBe(false);
    await wait(80);
    expect(assistant.getStatus()).toMatchObject({ state: 'idle', muted: false });
    await act(async () => r.unmount());
  });

  test('away (a call, the background): the agent stops talking and cannot press anything', async () => {
    const { r, assistant, t, interrupt } = await open();
    await act(async () => {
      t.session().emit({ type: 'agent-audio', level: 0.5 });
      assistant.mute({ away: true });
    });
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(t.session().away).toBe(true);
    const press = await t.session().runTool('press_element', { element_id: 'btn_book_ride' });
    expect(press.isError).toBe(true);
    expect(r.root.findAllByType(Text).map(x => x.props.children)).toContain('Auto 45 rupees');
    await act(async () => assistant.unmute());
    expect(t.session().away).toBe(false);
    await act(async () => r.unmount());
  });

  test('a connection lost while muted: no error, still muted, and unmuting starts again', async () => {
    let runs = 0;
    const realtime: RealtimeVoiceModel = {
      run: s => new Promise((resolve, reject) => {
        runs++;
        s.signal.addEventListener('abort', () => resolve());
        if (runs === 1) setTimeout(() => reject(new Error('connection lost')), 30);
      }),
    };
    const { r, assistant } = await mount({ greeting: 'Hi', realtime });
    await act(async () => void assistant.start());
    await act(async () => assistant.mute({ away: true }));
    await wait(60);
    expect(assistant.getStatus()).toMatchObject({ state: 'idle', muted: true });
    expect(assistant.getStatus().error).toBeUndefined();
    await act(async () => assistant.unmute());
    await wait(10);
    expect(runs).toBe(2);
    expect(assistant.getStatus().muted).toBe(false);
    await act(async () => r.unmount());
  });

  test('closing while muted leaves nothing muted; there is nothing to mute without a session', async () => {
    const { r, assistant } = await open();
    await act(async () => assistant.mute());
    await act(async () => assistant.toggle());
    await wait(10);
    expect(assistant.getStatus()).toMatchObject({ state: 'idle', muted: false });
    await act(async () => assistant.mute({ away: true }));
    expect(assistant.getStatus().muted).toBe(false);
    await act(async () => r.unmount());
  });
});
