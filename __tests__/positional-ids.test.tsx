import { Button, Text, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { runAgent, ScreenContextProvider, type AgentModel } from '../src';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function Rows({ items, log }: { items: string[]; log: string[] }) {
  return (
    <View>
      {items.map(id => (
        <View key={id}>
          <Text>Invoice {id}</Text>
          <Button title="Delete" onPress={() => log.push(`deleted:${id}`)} />
        </View>
      ))}
    </View>
  );
}

async function mount(items: string[], log: string[]) {
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider glow={false}>
        <Rows items={items} log={log} />
      </ScreenContextProvider>,
    );
  });
  const c = (r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).controller;
  return { r, c };
}

test('a positional id that retargeted after a reorder is refused, then works after re-describing', async () => {
  const log: string[] = [];
  const { r, c } = await mount(['inv1', 'inv2', 'inv3'], log);
  // Snapshot shown to the model: btn_delete=inv1, btn_delete_2=inv2, btn_delete_3=inv3.
  await act(async () => {
    await c.describe();
  });
  expect(c.captureSync().elements.map(e => e.id)).toEqual(['btn_delete', 'btn_delete_2', 'btn_delete_3']);
  // A background sync prepends a row before the model's press lands: btn_delete_2 is now inv1.
  await act(async () => {
    r.update(
      <ScreenContextProvider glow={false}>
        <Rows items={['inv0', 'inv1', 'inv2', 'inv3']} log={log} />
      </ScreenContextProvider>,
    );
  });
  await act(async () => {});
  expect(c.captureSync().elements).toHaveLength(4);
  // Middleware-style raw captures in between must not rebase the baseline to the new tree.
  c.captureSync();
  const refused = await c.execute({ type: 'press', elementId: 'btn_delete_2' }, { settleMs: 0, maxSettleMs: 0, busyMaxMs: 0 });
  expect(refused.ok).toBe(false);
  expect(refused.error).toMatch(/has changed since it was shown/);
  expect(log).toEqual([]);
  // Re-describing refreshes the fingerprints: btn_delete_3 is inv2 now, and pressing it works.
  await act(async () => {
    await c.describe();
  });
  const ok = await c.execute({ type: 'press', elementId: 'btn_delete_3' }, { settleMs: 0, maxSettleMs: 0, busyMaxMs: 0 });
  expect(ok.ok).toBe(true);
  expect(log).toEqual(['deleted:inv2']);
  await act(async () => r.unmount());
});

test('an unchanged screen presses exactly as before', async () => {
  const log: string[] = [];
  const { r, c } = await mount(['inv1', 'inv2', 'inv3'], log);
  await act(async () => {
    await c.describe();
  });
  const res = await c.execute({ type: 'press', elementId: 'btn_delete_2' }, { settleMs: 0, maxSettleMs: 0, busyMaxMs: 0 });
  expect(res.ok).toBe(true);
  expect(log).toEqual(['deleted:inv2']);
  await act(async () => r.unmount());
});

test('multi-step agent turn re-baselines at the continue boundary (no refusal loop)', async () => {
  const log: string[] = [];
  const { r, c } = await mount(['inv1', 'inv2', 'inv3'], log);
  const press = (id: string) => ({ id, name: 'press_element', input: { element_id: 'btn_delete_2' } });
  const model: AgentModel = {
    start: async () => {
      // A sync prepends inv0 after the snapshot was shown, before the press lands.
      await act(async () => {
        r.update(
          <ScreenContextProvider glow={false}>
            <Rows items={['inv0', 'inv1', 'inv2', 'inv3']} log={log} />
          </ScreenContextProvider>,
        );
      });
      await act(async () => {});
      return { toolCalls: [press('1')] };
    },
    continue: async results =>
      // First press was refused (retargeted); the model re-issues it against the new screen.
      results[0]?.isError ? { toolCalls: [press('2')] } : { text: 'done', toolCalls: [] },
  };
  const answer = await runAgent(c, model, 'delete inv2', { maxSteps: 5 });
  expect(answer).toBe('done');
  // Exactly one press landed, against the re-baselined screen (btn_delete_2 = inv1 there) —
  // no refusal loop, and the retargeted first attempt never fired.
  expect(log).toEqual(['deleted:inv1']);
  await act(async () => r.unmount());
});

test('execute without any prior capture still works (no baseline to compare against)', async () => {
  const log: string[] = [];
  const { r, c } = await mount(['inv1', 'inv2'], log);
  const res = await c.execute({ type: 'press', elementId: 'btn_delete' }, { settleMs: 0, maxSettleMs: 0, busyMaxMs: 0 });
  expect(res.ok).toBe(true);
  expect(log).toEqual(['deleted:inv1']);
  await act(async () => r.unmount());
});
