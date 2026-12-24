import { createContext, useState } from 'react';
import { ActivityIndicator, Button, Pressable, Switch, Text, TextInput, TouchableOpacity, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import {
  AIAction,
  AIBusy,
  AIIgnore,
  AIScreenAction,
  openAITools,
  formatSnapshot,
  ScreenContextController,
  ScreenContextProvider,
} from '../src';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function SearchIcon(_: { name: string }) {
  return <View />;
}

// Stand-ins for react-navigation's NavigationContext / NavigationRouteContext.
const NavigationContext = createContext<any>(null);
const RouteContext = createContext<any>(null);
const nav = (focused: boolean) => ({ isFocused: () => focused, navigate() {} });

const log: string[] = [];

function Login() {
  const [email, setEmail] = useState('');
  const [remember, setRemember] = useState(false);
  return (
    <View>
      <Text>Welcome back</Text>
      <Text>Total: ₹{120 + 60}, <Text>incl. tax</Text></Text>
      <TextInput placeholder="you@example.com" value={email} onChangeText={setEmail} keyboardType="email-address" />
      <TextInput placeholder="Password" secureTextEntry value="hunter2" onChangeText={() => {}} onSubmitEditing={() => log.push('submit')} />
      <View>
        <Text>Remember me</Text>
        <Switch value={remember} onValueChange={setRemember} />
      </View>
      <AIAction name="log_in" description="Signs in with the email and password">
        <Button title="Log in" onPress={() => log.push(`login:${email}:${remember}`)} />
      </AIAction>
      <Pressable onPress={() => log.push('forgot')}>
        <Text>Forgot password?</Text>
      </Pressable>
      <TouchableOpacity onPress={() => log.push('search')} accessibilityHint="Opens search">
        <SearchIcon name="search" />
      </TouchableOpacity>
      <Pressable onPress={() => {}} disabled testID="promo-banner">
        <Text>Promo</Text>
      </Pressable>
      <View style={{ display: 'none' }}>
        <Button title="Hidden" onPress={() => {}} />
      </View>
      <AIIgnore>
        <Button title="Debug menu" onPress={() => {}} />
      </AIIgnore>
      <AIScreenAction name="refresh" description="Reloads the account" parameters={{ type: 'object' }} onRun={args => log.push(`refresh:${JSON.stringify(args)}`)} />
    </View>
  );
}

function App() {
  return (
    <ScreenContextProvider>
      <NavigationContext.Provider value={nav(false)}>
        <RouteContext.Provider value={{ key: 'home-1', name: 'Home' }}>
          <Button title="Home screen button" onPress={() => {}} />
        </RouteContext.Provider>
      </NavigationContext.Provider>
      <NavigationContext.Provider value={nav(true)}>
        <RouteContext.Provider value={{ key: 'login-1', name: 'Login' }}>
          <Login />
        </RouteContext.Provider>
      </NavigationContext.Provider>
    </ScreenContextProvider>
  );
}

let controller: ScreenContextController;

beforeEach(async () => {
  log.length = 0;
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(<App />);
  });
  controller = renderer.root.findByType(ScreenContextProvider).instance.controller;
});

const execute = async (...args: Parameters<ScreenContextController['execute']>) => {
  let result: any;
  await act(async () => {
    result = await controller.execute(args[0], { settleMs: 0, ...args[1] });
  });
  return result;
};

test('extracts the visible, focused interactive surface', () => {
  const snap = controller.captureSync();
  expect(snap.screen).toBe('Login');
  expect(snap.texts).toEqual(['Welcome back', 'Total: ₹180, incl. tax', 'Remember me']);
  expect(snap.elements.map(e => [e.id, e.kind, e.label])).toEqual([
    ['input_you_example_com', 'text_input', 'you@example.com'],
    ['input_password', 'text_input', 'Password'],
    ['switch_remember_me', 'switch', 'Remember me'],
    ['btn_log_in', 'button', 'Log in'],
    ['btn_forgot_password', 'button', 'Forgot password?'],
    ['btn_search', 'button', 'search'],
    ['promo_banner', 'button', 'Promo'],
    ['action_refresh', 'custom_action', 'refresh'],
  ]);
  const byId = Object.fromEntries(snap.elements.map(e => [e.id, e]));
  expect(byId.btn_log_in.description).toBe('Signs in with the email and password');
  expect(byId.btn_search.description).toBe('Opens search');
  expect(byId.promo_banner.disabled).toBe(true);
  expect(byId.input_password).toMatchObject({ secure: true, value: undefined, actions: ['type', 'submit'] });
  expect(byId.input_you_example_com).toMatchObject({ keyboardType: 'email-address', value: '' });
});

test('types, toggles and presses with fresh state', async () => {
  expect(await execute({ type: 'type', elementId: 'input_you_example_com', text: 'a@b.co' })).toEqual({ ok: true });
  expect(await execute({ type: 'toggle', elementId: 'switch_remember_me', value: true })).toMatchObject({ ok: true });
  expect(await execute({ type: 'press', elementId: 'btn_log_in' })).toMatchObject({ ok: true });
  expect(log).toEqual(['login:a@b.co:true']);

  const snap = controller.captureSync();
  const byId = Object.fromEntries(snap.elements.map(e => [e.id, e]));
  expect(byId.input_you_example_com.value).toBe('a@b.co');
  expect(byId.switch_remember_me.checked).toBe(true);
});

test('type with submit, custom actions, and errors', async () => {
  expect(await execute({ type: 'type', elementId: 'input_password', text: 'x', submit: true })).toMatchObject({ ok: true });
  expect(await execute({ type: 'run', elementId: 'action_refresh', args: { force: true } })).toMatchObject({ ok: true });
  expect(log).toEqual(['submit', 'refresh:{"force":true}']);
  // A field with nothing to submit: the typing still counts.
  expect(await execute({ type: 'type', elementId: 'input_you_example_com', text: 'x@y.co', submit: true })).toMatchObject({ ok: true });

  expect((await execute({ type: 'press', elementId: 'promo_banner' })).error).toMatch(/disabled/);
  expect((await execute({ type: 'press', elementId: 'btn_hidden' })).error).toMatch(/No element "btn_hidden"/);
  expect((await execute({ type: 'toggle', elementId: 'btn_log_in' })).error).toMatch(/does not support "toggle"/);
});

test('tool calls round-trip and return the new screen', async () => {
  let res: any;
  await act(async () => {
    res = await controller.executeToolCall('press_element', { element_id: 'btn_forgot_password' }, { settleMs: 0, measure: false });
  });
  expect(res.isError).toBe(false);
  expect(res.content).toMatch(/^OK: press on btn_forgot_password/);
  expect(res.content).toContain('[btn_log_in] button "Log in" — Signs in with the email and password');
  expect(log).toEqual(['forgot']);
  expect(openAITools().map(t => t.function.name)).toEqual(['press_element', 'type_text', 'toggle_switch', 'wait_for_screen', 'scroll', 'run_screen_action']);
});

test('formatSnapshot', () => {
  expect(formatSnapshot(controller.captureSync())).toMatchInlineSnapshot(`
"Screen: Login
Visible text:
- Welcome back
- Total: ₹180, incl. tax
- Remember me
Interactive elements (refer to them by the id in brackets):
- [input_you_example_com] text input "you@example.com" value="" keyboard=email-address
- [input_password] text input "Password" (secure, value hidden) (submittable)
- [switch_remember_me] switch "Remember me" = off
- [btn_log_in] button "Log in" — Signs in with the email and password
- [btn_forgot_password] button "Forgot password?"
- [btn_search] button "search" — Opens search
- [promo_banner] button "Promo" [disabled]
- [action_refresh] action "refresh" args schema: {"type":"object"} — Reloads the account"
`);
});

test("a card component's inner Pressable label wins over its title, even with hidden content", () => {
  function RideCard({ title, fare, selected, onPress }: { title: string; fare: number; selected: boolean; onPress: () => void }) {
    return (
      <Pressable onPress={onPress} accessibilityLabel={`${title}, ₹ ${fare}, capacity 4`}>
        <View importantForAccessibility={selected ? 'yes' : 'no-hide-descendants'}>
          <Text>{title}</Text>
          <Text>₹{fare}</Text>
        </View>
      </Pressable>
    );
  }
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      <ScreenContextProvider>
        <RideCard title="Non-AC Mini" fare={120} selected={false} onPress={() => {}} />
        <RideCard title="AC Cab" fare={180} selected onPress={() => {}} />
      </ScreenContextProvider>,
    );
  });
  const provider = renderer.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
  expect(provider.controller.captureSync().elements.map(e => e.label)).toEqual(['Non-AC Mini, ₹ 120, capacity 4', 'AC Cab, ₹ 180, capacity 4']);
  act(() => renderer.unmount());
});

function Prices() {
  const [state, setState] = useState<'idle' | 'loading' | 'ready'>('idle');
  const load = () => {
    setState('loading');
    setTimeout(() => setState('ready'), 600);
  };
  return (
    <View>
      <Button title="Show prices" onPress={load} />
      {state === 'loading' && <ActivityIndicator />}
      {state === 'ready' && <Text>Auto ₹45</Text>}
    </View>
  );
}

/**
 * Runs outside act(), the way an agent runs in the app: act() holds React updates until it ends,
 * so a screen that loads after a tap would never change while we wait for it.
 */
async function live<T>(fn: () => Promise<T>): Promise<T> {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  try {
    return await fn();
  } finally {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  }
}

async function mountPrices() {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <ScreenContextProvider>
        <Prices />
      </ScreenContextProvider>,
    );
  });
  return { renderer, controller: (renderer.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).controller };
}

test('an action waits for the spinner it started, so the result shows what loaded', async () => {
  const { renderer, controller } = await mountPrices();
  const res = await live(() => controller.executeToolCall('press_element', { element_id: 'btn_show_prices' }, { measure: false }));
  expect(res.content).toContain('Auto ₹45');
  expect(res.content).not.toContain('Still loading');
  await act(async () => renderer.unmount());
});

test('the snapshot says when a spinner is showing', async () => {
  const { renderer, controller } = await mountPrices();
  await live(() => controller.execute({ type: 'press', elementId: 'btn_show_prices' }, { maxSettleMs: 0 }));
  expect(controller.captureSync().loading).toBe(true);
  expect(formatSnapshot(controller.captureSync())).toContain('Still loading');
  await act(async () => renderer.unmount());
});

function Estimates({ loadMs }: { loadMs: number }) {
  const [state, setState] = useState<'idle' | 'loading' | 'ready'>('idle');
  const find = () => {
    setState('loading');
    if (Number.isFinite(loadMs)) setTimeout(() => setState('ready'), loadMs);
  };
  return (
    <View>
      <Button title="Find rides" onPress={find} />
      <AIBusy when={state === 'loading'} label="ride options">
        <View>
          {state === 'loading' && <ActivityIndicator />}
          {state === 'ready' && <Text>Auto ₹223</Text>}
        </View>
      </AIBusy>
    </View>
  );
}

async function mountEstimates(loadMs: number) {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <ScreenContextProvider>
        <Estimates loadMs={loadMs} />
      </ScreenContextProvider>,
    );
  });
  return { renderer, controller: (renderer.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).controller };
}

test('an action waits for an <AIBusy> section past the spinner grace and the usual limit', async () => {
  // 3.5s: longer than a spinner blocks (1.5s) and than an action normally waits (3s).
  const { renderer, controller } = await mountEstimates(3500);
  const res = await live(() => controller.executeToolCall('press_element', { element_id: 'btn_find_rides' }, { measure: false }));
  expect(res.content).toContain('Auto ₹223');
  expect(res.content).not.toContain('Still loading');
  await act(async () => renderer.unmount());
}, 15000);

test('the snapshot names the <AIBusy> sections still loading', async () => {
  const { renderer, controller } = await mountEstimates(Infinity);
  expect(controller.captureSync().busy).toBeUndefined();
  await live(() => controller.execute({ type: 'press', elementId: 'btn_find_rides' }, { maxSettleMs: 0, busyMaxMs: 0 }));
  const snapshot = controller.captureSync();
  expect(snapshot.loading).toBe(true);
  expect(snapshot.busy).toEqual(['ride options']);
  expect(formatSnapshot(snapshot)).toContain('(Still loading: ride options.');
  await act(async () => renderer.unmount());
});

test('a section that never finishes loading stops the wait at busyMaxMs', async () => {
  const { renderer, controller } = await mountEstimates(Infinity);
  const started = Date.now();
  const res = await live(() =>
    controller.executeToolCall('press_element', { element_id: 'btn_find_rides' }, { measure: false, maxSettleMs: 300, busyMaxMs: 800 }),
  );
  expect(Date.now() - started).toBeLessThan(2500);
  expect(res.content).toContain('Still loading: ride options');
  await act(async () => renderer.unmount());
});

test('wait_for_screen returns as soon as the screen changes and settles', async () => {
  const { renderer, controller } = await mountPrices();
  await live(() => controller.execute({ type: 'press', elementId: 'btn_show_prices' }, { maxSettleMs: 0 }));
  const started = Date.now();
  const res = await live(() => controller.executeToolCall('wait_for_screen', '{"seconds": 5}', { measure: false }));
  expect(res.content).toMatch(/^Screen updated/);
  expect(res.content).toContain('Auto ₹45');
  expect(Date.now() - started).toBeLessThan(2500);
  await act(async () => renderer.unmount());
});

test('wait_for_screen on a screen that is already loaded returns quickly instead of waiting it out', async () => {
  const { renderer, controller } = await mountPrices();
  const started = Date.now();
  const res = await live(() => controller.executeToolCall('wait_for_screen', '{"seconds": 5}', { measure: false }));
  expect(res.content).toMatch(/^Nothing is loading; the screen is ready\./);
  expect(Date.now() - started).toBeLessThan(2500);
  await act(async () => renderer.unmount());
});

test("tab bar buttons for other tabs stay visible; those tabs' screens stay hidden", async () => {
  // React Navigation wraps each tab bar item in its own route's NavigationContext, so the buttons
  // for unfocused tabs sit under unfocused contexts, just like those tabs' screens do.
  const tab = (name: string, focused: boolean) => (
    <NavigationContext.Provider key={name} value={nav(focused)}>
      <Pressable role="tab" aria-selected={focused} accessibilityLabel={name} onPress={() => {}}>
        <Text>{name}</Text>
      </Pressable>
    </NavigationContext.Provider>
  );
  const bigScreen = (
    <View>
      {Array.from({ length: 60 }, (_, i) => (
        <Text key={i}>Row {i}</Text>
      ))}
      <Pressable role="tab" aria-selected={false} onPress={() => {}}>
        <Text>A tab inside the profile screen</Text>
      </Pressable>
    </View>
  );
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <ScreenContextProvider>
        <NavigationContext.Provider value={nav(true)}>
          <Button title="Home screen button" onPress={() => {}} />
        </NavigationContext.Provider>
        <NavigationContext.Provider value={nav(false)}>
          <Button title="Profile screen button" onPress={() => {}} />
        </NavigationContext.Provider>
        <NavigationContext.Provider value={nav(false)}>{bigScreen}</NavigationContext.Provider>
        <View>{[tab('Home', true), tab('Services', false), tab('Profile', false)]}</View>
      </ScreenContextProvider>,
    );
  });
  const controller = (renderer.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).controller;
  const labels = controller.captureSync().elements.map(e => e.label);
  expect(labels).toEqual(expect.arrayContaining(['Home screen button', 'Home', 'Services', 'Profile']));
  expect(labels).not.toContain('Profile screen button');
  expect(labels).not.toContain('A tab inside the profile screen'); // a whole screen is not a tab item
  await act(async () => renderer.unmount());
});

test('a row that hands its own value to onPress is pressed where a finger presses it', async () => {
  // Pressing the outer component would call onPress(event): a cancel reason would be lost.
  const picked: unknown[] = [];
  const Row = ({ reason, disabled, onPress }: { reason: { code: string }; disabled?: boolean; onPress: (reason: { code: string }) => void }) => (
    <Pressable accessibilityLabel={reason.code} disabled={disabled} onPress={() => onPress(reason)}>
      <Text>{reason.code}</Text>
    </Pressable>
  );
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider>
        <Row reason={{ code: 'WRONG_PICKUP' }} onPress={v => picked.push(v)} />
        <Row reason={{ code: 'BLOCKED' }} disabled onPress={v => picked.push(v)} />
      </ScreenContextProvider>,
    );
  });
  const c = (r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).controller;
  await act(async () => {
    expect((await c.execute({ type: 'press', elementId: 'btn_wrong_pickup' }, { settleMs: 0 })).ok).toBe(true);
    expect((await c.execute({ type: 'press', elementId: 'btn_blocked' }, { settleMs: 0 })).error).toMatch(/disabled/);
  });
  expect(picked).toEqual([{ code: 'WRONG_PICKUP' }]);
  await act(async () => r.unmount());
});
