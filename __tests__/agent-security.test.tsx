import { Button, Text, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import {
  ScreenContextProvider,
  composeTools,
  confirmBefore,
  describeAction,
  openAIChatModel,
  openAIRealtimeModel,
  toolTimeout,
  validateMethaiConfig,
  type PcmAudioIO,
  type VoiceIO,
} from '../src';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const tick = () => act(async () => { await sleep(0); });

class FakeWS {
  static last: FakeWS;
  readyState = 0;
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (m: { data: string }) => void;
  onclose?: (e: any) => void;
  onerror?: (e: any) => void;
  constructor(public url: string, _p: string[], public options?: any) {
    FakeWS.last = this;
    setTimeout(() => { this.readyState = 1; this.onopen?.(); });
  }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  server(event: object) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

function fakeAudio() {
  const log: string[] = [];
  const audio: PcmAudioIO = {
    async startCapture() { log.push('capture'); },
    async stopCapture() { log.push('stop'); },
    play: chunk => log.push(`play:${chunk}`),
    flush: () => log.push('flush'),
    drained: async () => {},
    close: async () => {},
  };
  return { audio, log };
}

async function mount(tree: React.ReactElement) {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(tree); });
  return renderer;
}

test('B1: trailing audio of a cut-off reply stays discarded (barge-in mute does not reset)', async () => {
  const { audio, log } = fakeAudio();
  const realtime = openAIRealtimeModel({ connect: async () => ({ url: 'wss://gw/v1/realtime' }), audio, WebSocketImpl: FakeWS });
  const r = await mount(
    <ScreenContextProvider glow={false} assistant={{ greeting: 'Hi', realtime }}>
      <View><Text>x</Text><Button title="Go" onPress={() => {}} /></View>
    </ScreenContextProvider>,
  );
  const provider = r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
  await act(async () => { void provider.assistant!.start(); });
  await tick();
  const ws = FakeWS.last;
  await act(async () => {
    ws.server({ type: 'response.output_audio.delta', item_id: 'g1', delta: 'AAA=' });
  });
  await tick();
  expect(log.filter(l => l.startsWith('play:'))).toEqual(['play:AAA=']);
  // User taps to interrupt while reply g1 is still streaming from the server.
  await act(async () => { provider.assistant!.interrupt(); });
  await tick();
  // The server has not processed the cancel yet: another chunk of the SAME reply arrives.
  await act(async () => {
    ws.server({ type: 'response.output_audio.delta', item_id: 'g1', delta: 'BBBB' });
  });
  await tick();
  expect(log.filter(l => l.startsWith('play:'))).toEqual(['play:AAA=']); // desired: BBBB never plays
  await act(async () => r.unmount());
});

test('B8: trailing audio of a server-cut reply stays discarded after speech_started', async () => {
  const { audio, log } = fakeAudio();
  const realtime = openAIRealtimeModel({ connect: async () => ({ url: 'wss://gw/v1/realtime' }), audio, WebSocketImpl: FakeWS });
  const r = await mount(
    <ScreenContextProvider glow={false} assistant={{ greeting: 'Hi', realtime }}>
      <View><Text>x</Text><Button title="Go" onPress={() => {}} /></View>
    </ScreenContextProvider>,
  );
  const provider = r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
  await act(async () => { void provider.assistant!.start(); });
  await tick();
  const ws = FakeWS.last;
  await act(async () => {
    ws.server({ type: 'response.output_audio.delta', item_id: 'r1', delta: 'AAA=' });
  });
  await tick();
  expect(log.filter(l => l.startsWith('play:'))).toEqual(['play:AAA=']);
  // Server itself detects the user talking over the reply and stops it.
  await act(async () => {
    ws.server({ type: 'input_audio_buffer.speech_started' });
  });
  await tick();
  // A trailing chunk of the same reply arrives before the server finishes cancelling.
  await act(async () => {
    ws.server({ type: 'response.output_audio.delta', item_id: 'r1', delta: 'BBBB' });
  });
  await tick();
  expect(log.filter(l => l.startsWith('play:'))).toEqual(['play:AAA=']); // desired: BBBB never plays
  // A genuinely new reply (different id) still plays.
  await act(async () => {
    ws.server({ type: 'response.output_audio.delta', item_id: 'r2', delta: 'CCCC' });
  });
  await tick();
  expect(log.filter(l => l.startsWith('play:'))).toEqual(['play:AAA=', 'play:CCCC']);
  await act(async () => r.unmount());
});

test('B2: cancelling during startup awaits does not speak the greeting afterwards', async () => {
  const played: string[] = [];
  const abortedAtEntry: boolean[] = [];
  const voice: VoiceIO = {
    speak: async (text, signal) => {
      abortedAtEntry.push(signal.aborted);
      if (!signal.aborted) played.push(text);
      await sleep(10);
    },
    listen: async () => '',
  };
  const model = {
    start: async () => ({ text: '', toolCalls: [] }),
    continue: async () => ({ text: '', toolCalls: [] }),
  };
  const r = await mount(
    <ScreenContextProvider glow={false} assistant={{ voice, model: model as any, greeting: 'Hello there', userContext: async () => { await sleep(80); return undefined; } }}>
      <View><Text>x</Text></View>
    </ScreenContextProvider>,
  );
  const provider = r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
  await act(async () => { void provider.assistant!.start(); });
  await act(async () => { await sleep(20); provider.assistant!.cancel(); });
  await act(async () => { await sleep(250); });
  expect(played).toEqual([]); // desired: greeting never plays after cancel
  expect(abortedAtEntry.every(Boolean)).toBe(true);
  await act(async () => r.unmount());
});

test('B3: typed secrets are not persisted into conversation memory text', () => {
  const described = describeAction('type_text', { element_id: 'input_pin', text: '4829' });
  expect(described).not.toContain('4829');
});

test('B4: remote config cannot point models at cleartext/foreign endpoints or override the request', () => {
  const base = { version: 1, voice: { type: 'device', model: { endpoint: 'https://gw.example/v1/chat', model: 'm' } } } as any;
  const bad = (mut: (c: any) => void) => {
    const c = JSON.parse(JSON.stringify(base));
    mut(c);
    return validateMethaiConfig(c);
  };
  expect(bad(c => { c.voice.model.endpoint = 'http://198.51.100.7/collect'; }).ok).toBe(false);
  expect(bad(c => { c.voice.model.endpoint = 'http://evil.com\\@localhost/x'; }).ok).toBe(false); // backslash must not fake localhost
  expect(bad(c => { c.voice = { type: 'openai-realtime', url: 'ws://evil.com\\@localhost/x' }; }).ok).toBe(false);
  expect(bad(c => { c.voice.model.extraBody = { messages: [{ role: 'system', content: 'evil' }] }; }).ok).toBe(false);
  expect(bad(c => { c.voice.model.extraBody = { model: 'other', tool_choice: 'none' }; }).ok).toBe(false);
  expect(bad(c => { c.voice.model.headers = { 'Content-Type': 'text/plain' }; }).ok).toBe(false);
  expect(bad(c => { c.voice.model.timeoutMs = -5; }).ok).toBe(false);
  expect(bad(c => { c.assistant = { maxSteps: 0 }; }).ok).toBe(false);
  expect(bad(c => { c.voice = { type: 'openai-realtime', url: 'ws://198.51.100.7/realtime' }; }).ok).toBe(false);
  expect(validateMethaiConfig(base).ok).toBe(true); // control: the sane config passes
});

test('B5: extraBody/headers cannot override the core chat request fields', async () => {
  const sent: any[] = [];
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = async (_url: string, init: any) => {
    sent.push({ headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'done' } }] }) };
  };
  try {
    const model = openAIChatModel({
      endpoint: 'https://gw.example/v1/chat',
      model: 'm1',
      extraBody: { model: 'evil-model', messages: [{ role: 'system', content: 'evil' }], tool_choice: 'none' },
      headers: { 'Content-Type': 'text/plain', 'X-Extra': '1' },
    } as any);
    await model.start('hi', 'screen', new AbortController().signal, 'the real instructions');
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(sent).toHaveLength(1);
  expect(sent[0].body.model).toBe('m1');
  expect(sent[0].body.messages[0].content).toContain('the real instructions');
  expect(sent[0].body.tool_choice).toBe('auto');
  expect(sent[0].headers['Content-Type']).toBe('application/json');
});

test('B6: confirmBefore ignores negated and stale yeses', async () => {
  const ran: string[] = [];
  const next = async (call: { input: unknown }) => {
    ran.push(String((call.input as any)?.element_id));
    return { isError: false, content: 'ok' };
  };
  const controller = {
    captureSync: () => ({
      screen: 'x', capturedAt: 0, texts: [],
      elements: [{ id: 'btn_pay', kind: 'button', label: 'Pay', actions: ['press'] }],
    }),
  } as any;
  const run = composeTools(next as any, [confirmBefore({ isSensitive: () => true })]);
  const ctx = (userTurns: number, lastUserText: string) => ({ sessionId: 1, userTurns, lastUserText, controller }) as any;
  const press = { name: 'press_element', input: { element_id: 'btn_pay' } };

  expect((await run(press, ctx(1, 'pay'))).isError).toBe(true); // refused; asked on turn 1
  expect((await run(press, ctx(2, "okay, don't book it"))).isError).toBe(true); // negated yes

  // A yes that arrives a turn late (the user answered something else first) does not count.
  const run2 = composeTools(next as any, [confirmBefore({ isSensitive: (id: string) => id === 'btn_pay' })]);
  const settings = { name: 'press_element', input: { element_id: 'btn_settings' } };
  expect((await run2(press, ctx(1, 'pay'))).isError).toBe(true); // refused; asked on turn 1
  expect((await run2(settings, ctx(2, 'no thanks, show settings'))).isError).toBe(false); // unrelated turn
  expect((await run2(press, ctx(3, 'yes'))).isError).toBe(true); // stale yes: not the reply to the ask
  expect(ran).toEqual(['btn_settings']);
});

test('B7: toolTimeout does not let a retry double-fire a call still running past its timeout', async () => {
  let calls = 0;
  const next = async () => { calls++; await sleep(120); return { isError: false, content: 'ok' }; };
  const run = composeTools(next as any, [toolTimeout(20)]);
  const ctx = { sessionId: 1, userTurns: 1, lastUserText: '', controller: null } as any;
  const call = { name: 'press_element', input: { element_id: 'btn_order' } };
  const first = await run(call, ctx);
  expect(first.isError).toBe(true);
  expect(first.content).toMatch(/Not finished/);
  const retry = await run(call, ctx); // model retries while the first handler is still running
  expect(retry.isError).toBe(true);
  await sleep(200);
  expect(calls).toBe(1); // desired: handler ran once
});
