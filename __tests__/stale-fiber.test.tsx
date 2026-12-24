import { Button, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { ScreenContextProvider } from '../src';

// Slow the native measure down so a re-render can land between capture and action.
jest.mock('../src/screen/measure', () => {
  const actual = jest.requireActual('../src/screen/measure');
  return {
    ...actual,
    measureEntries: async (...args: any[]) => {
      await new Promise(r => setTimeout(r, 80));
      return (actual.measureEntries as any)(...args);
    },
  };
});

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function Screen({ onAct }: { onAct: () => void }) {
  return (
    <View>
      <Button title="Action" onPress={onAct} />
    </View>
  );
}

test('S2: execute presses the current handler, not the one captured before the measure await', async () => {
  const calls: string[] = [];
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <ScreenContextProvider>
        <Screen onAct={() => calls.push('A')} />
      </ScreenContextProvider>,
    );
  });
  const controller = (renderer.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).controller;

  let pending!: Promise<unknown>;
  await act(async () => {
    pending = controller.execute({ type: 'press', elementId: 'btn_action' }, { settleMs: 0, maxSettleMs: 0, busyMaxMs: 0 });
  });
  // During the (mocked slow) measure, the screen re-renders with a new handler for the same element.
  await act(async () => {
    await new Promise(r => setTimeout(r, 30));
    renderer.update(
      <ScreenContextProvider>
        <Screen onAct={() => calls.push('B')} />
      </ScreenContextProvider>,
    );
  });
  await act(async () => {
    await pending;
  });
  expect(calls).toEqual(['B']); // desired: fresh handler; buggy code fires stale 'A'
  await act(async () => renderer.unmount());
});
