import { createContext } from 'react';
import { Button, Pressable, Text, TextInput, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { AIScreenAction, ScreenContextProvider, composeTools, confirmBefore, type ToolContext } from '../src';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// Stand-ins for react-navigation's NavigationContext (same as extract.test.tsx).
const NavigationContext = createContext<any>(null);
const nav = (focused: boolean) => ({ isFocused: () => focused, navigate() {} });

async function mount(tree: React.ReactNode) {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(<ScreenContextProvider>{tree}</ScreenContextProvider>);
  });
  const controller = (renderer.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).controller;
  return { renderer, controller };
}

test('S5: a small unfocused screen is hidden even when it contains a selected tab-like control', async () => {
  const { renderer, controller } = await mount(
    <View>
      <NavigationContext.Provider value={nav(true)}>
        <Button title="Home screen button" onPress={() => {}} />
      </NavigationContext.Provider>
      <NavigationContext.Provider value={nav(false)}>
        <View>
          <Text>Private account screen</Text>
          <Pressable accessibilityState={{ selected: true }} accessibilityLabel="Monthly" onPress={() => {}}>
            <Text>Monthly</Text>
          </Pressable>
          <Button title="Delete account" onPress={() => {}} />
        </View>
      </NavigationContext.Provider>
      <NavigationContext.Provider value={nav(false)}>
        <Pressable role="tab" aria-selected={false} accessibilityLabel="Services tab" onPress={() => {}}>
          <Text>Services</Text>
        </Pressable>
      </NavigationContext.Provider>
    </View>,
  );
  const snap = controller.captureSync();
  const labels = snap.elements.map(e => e.label);
  // Desired: focused screen + the tab bar item stay; the unfocused screen is hidden.
  expect(labels).toContain('Home screen button');
  expect(labels).toContain('Services tab');
  expect(labels).not.toContain('Delete account');
  expect(snap.texts).not.toContain('Private account screen');
  await act(async () => renderer.unmount());
});

test('S5b: a tab item whose pressable wraps the marked element stays visible', async () => {
  const { renderer, controller } = await mount(
    <View>
      <NavigationContext.Provider value={nav(false)}>
        <Pressable accessibilityLabel="Custom tab" onPress={() => {}}>
          <View accessibilityState={{ selected: true }}>
            <Text>CustomTab</Text>
          </View>
        </Pressable>
      </NavigationContext.Provider>
      <NavigationContext.Provider value={nav(true)}>
        <Button title="Home screen button" onPress={() => {}} />
      </NavigationContext.Provider>
    </View>,
  );
  const labels = controller.captureSync().elements.map(e => e.label);
  expect(labels).toContain('Custom tab');
  expect(labels).toContain('Home screen button');
  await act(async () => renderer.unmount());
});

test('S3: one-time-code inputs are treated as secure (value hidden from the model)', async () => {
  const { renderer, controller } = await mount(
    <View>
      <TextInput placeholder="Email" keyboardType="email-address" value="a@b.c" onChangeText={() => {}} />
      <TextInput placeholder="Code" textContentType="oneTimeCode" keyboardType="number-pad" maxLength={6} value="482913" onChangeText={() => {}} />
      <TextInput placeholder="SMS code" {...({ autoComplete: 'sms-otp' } as any)} keyboardType="number-pad" maxLength={6} value="112233" onChangeText={() => {}} />
    </View>,
  );
  const inputs = controller.captureSync().elements.filter(e => e.kind === 'text_input');
  const byLabel = (l: string) => inputs.find(i => i.label === l)!;
  expect(byLabel('Email').value).toBe('a@b.c'); // control: ordinary input stays readable
  expect(byLabel('Code').secure).toBe(true);
  expect(byLabel('Code').value).toBeUndefined();
  expect(byLabel('SMS code').secure).toBe(true);
  expect(byLabel('SMS code').value).toBeUndefined();
  await act(async () => renderer.unmount());
});

test('S1: run_screen_action args are validated against the declared parameters schema', async () => {
  const ran: unknown[] = [];
  const { renderer, controller } = await mount(
    <AIScreenAction
      name="delete_account"
      description="Deletes the account"
      parameters={{ type: 'object', properties: { scope: { type: 'string' } }, required: ['scope'], additionalProperties: false }}
      onRun={args => ran.push(args)}
    />,
  );
  // Missing required arg + undeclared arg: must be refused before onRun sees it.
  const bad = await controller.executeToolCall('run_screen_action', { element_id: 'action_delete_account', args: { confirm: true } }, { measure: false });
  expect(bad.isError).toBe(true);
  expect(ran).toEqual([]);
  const good = await controller.executeToolCall('run_screen_action', { element_id: 'action_delete_account', args: { scope: 'saved' } }, { measure: false });
  expect(good.isError).toBe(false);
  expect(ran).toEqual([{ scope: 'saved' }]);
  // additionalProperties:false without properties still rejects unknown args; enum/integer enforced.
  const ran2: unknown[] = [];
  const r2 = await mount(
    <AIScreenAction
      name="wipe_cache"
      description="Wipes the cache"
      parameters={{ type: 'object', additionalProperties: false, properties: { level: { type: 'integer', enum: [1, 2] } } }}
      onRun={args => ran2.push(args)}
    />,
  );
  expect((await r2.controller.executeToolCall('run_screen_action', { element_id: 'action_wipe_cache', args: { path: '/x' } }, { measure: false })).isError).toBe(true);
  expect((await r2.controller.executeToolCall('run_screen_action', { element_id: 'action_wipe_cache', args: { level: 3 } }, { measure: false })).isError).toBe(true);
  expect((await r2.controller.executeToolCall('run_screen_action', { element_id: 'action_wipe_cache', args: { level: 1.5 } }, { measure: false })).isError).toBe(true);
  expect((await r2.controller.executeToolCall('run_screen_action', { element_id: 'action_wipe_cache', args: { level: 2 } }, { measure: false })).isError).toBe(false);
  expect(ran2).toEqual([{ level: 2 }]);
  await act(async () => r2.renderer.unmount());
  await act(async () => renderer.unmount());
});

test('A1: a yes to one sensitive control does not authorize pressing a different sensitive control', async () => {
  const ran: string[] = [];
  const next = async (call: { name: string; input: unknown }) => {
    ran.push(String((call.input as any)?.element_id));
    return { isError: false, content: 'ok' };
  };
  const controller = {
    captureSync: () => ({
      screen: 'x',
      capturedAt: 0,
      texts: [],
      elements: [
        { id: 'btn_pay', kind: 'button', label: 'Pay', actions: ['press'] },
        { id: 'btn_delete', kind: 'button', label: 'Delete account', actions: ['press'] },
      ],
    }),
  } as any;
  const run = composeTools(next as any, [confirmBefore({ isSensitive: () => true })]);
  const ctx = (userTurns: number, lastUserText: string): ToolContext =>
    ({ sessionId: 1, userTurns, lastUserText, controller }) as ToolContext;
  const press = (id: string) => ({ name: 'press_element', input: { element_id: id } });

  // Turn 1: model tries to pay without asking -> refused (asked about Pay).
  const refused = await run(press('btn_pay'), ctx(1, 'pay for this'));
  expect(refused.isError).toBe(true);
  // Turn 2: user says yes (to paying). Model now tries a DIFFERENT sensitive control.
  const cross = await run(press('btn_delete'), ctx(2, 'yes'));
  expect(cross.isError).toBe(true); // desired: Delete was never asked about
  // Same turn, the control that was asked about -> allowed.
  const ok = await run(press('btn_pay'), ctx(2, 'yes'));
  expect(ok.isError).toBe(false);
  expect(ran).toEqual(['btn_pay']);
});
