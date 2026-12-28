import React, { useState } from 'react';
import { Pressable, Text, TextInput } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { ScreenContextProvider, type ScreenContextController } from '../src/screen/ScreenContextProvider';

/** Stands in for the phone's network: replies come when the test says how late they are. */
class FakeXHR {
  static delays: number[] = [];
  private ended: (() => void)[] = [];
  onload?: () => void;
  open(_method: string, _url: string) {}
  addEventListener(type: string, fn: () => void) {
    if (type === 'loadend') this.ended.push(fn);
  }
  send() {
    const delay = FakeXHR.delays.shift() ?? 0;
    setTimeout(() => {
      this.ended.forEach(fn => fn());
      this.onload?.();
    }, delay);
  }
}
(globalThis as any).XMLHttpRequest = FakeXHR;

const call = (url: string, done: () => void = () => undefined) => {
  const xhr = new FakeXHR();
  xhr.open('GET', url);
  xhr.onload = done;
  xhr.send();
};

/** The support chat: "No" shows the user's message at once, and the text box once the server replied. */
function Chat({ onNo }: { onNo: (show: (text: string) => void) => void }) {
  const [lines, setLines] = useState<string[]>([]);
  const add = (text: string) => setLines(l => [...l, text]);
  return (
    <>
      {lines.map(l => (
        <Text key={l}>{l}</Text>
      ))}
      <Pressable
        accessibilityLabel="No"
        onPress={() => {
          add('You said No');
          onNo(add);
        }}>
        <Text>No</Text>
      </Pressable>
    </>
  );
}

let controller: ScreenContextController;
let tree: TestRenderer.ReactTestRenderer;

const mount = (onNo: (show: (text: string) => void) => void, screen = <Chat onNo={onNo} />) => {
  const ref = React.createRef<ScreenContextProvider>();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  act(() => {
    tree = TestRenderer.create(
      <ScreenContextProvider ref={ref} glow={false}>
        {screen}
      </ScreenContextProvider>,
    );
  });
  // Redraws happen when they happen, as on a phone, not held back until act() ends.
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  controller = ref.current!.controller;
  controller.setActive(true);
};

const press = async (callsMaxMs?: number) => {
  const start = Date.now();
  const { content } = await controller.executeToolCall('press_element', { element_id: 'btn_no' }, { measure: false, callsMaxMs });
  return { content, ms: Date.now() - start };
};

beforeEach(() => {
  FakeXHR.delays = [];
});
afterEach(() => {
  controller.setActive(false);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  act(() => tree.unmount());
});

test('the screen is sent after the server replied, not after the first redraw', async () => {
  FakeXHR.delays = [1200];
  mount(show => call('/issue/option', () => show('Type your question')));
  const { content } = await press();
  expect(content).toContain('You said No');
  expect(content).toContain('Type your question');
});

test('a reply that is drawn late is still waited for', async () => {
  FakeXHR.delays = [600];
  mount(show => call('/issue/option', () => setTimeout(() => show('Type your question'), 700)));
  expect((await press()).content).toContain('Type your question');
});

test('one call that leads to another: both are waited for', async () => {
  FakeXHR.delays = [500, 900];
  mount(show => call('/a', () => call('/b', () => show('Type your question'))));
  expect((await press()).content).toContain('Type your question');
});

test('a press without a call is as quick as before', async () => {
  mount(() => undefined);
  const { content, ms } = await press();
  expect(content).toContain('You said No');
  expect(ms).toBeLessThan(900);
});

test('a reply that changes nothing holds the press for a moment only', async () => {
  FakeXHR.delays = [300];
  mount(() => call('/log'));
  expect((await press()).ms).toBeLessThan(1900);
});

test('calls the app keeps repeating are not waited for', async () => {
  mount(() => call('/driver/location'));
  FakeXHR.delays = [10, 10, 5000];
  call('/driver/location');
  call('/driver/location');
  await new Promise(res => setTimeout(res, 50)); // the press comes later than these
  expect((await press()).ms).toBeLessThan(900);
});

test('a server that never answers: gives up and says it is still loading', async () => {
  FakeXHR.delays = [3000];
  mount(() => call('/issue/option'));
  const { content, ms } = await press(1000);
  expect(ms).toBeGreaterThan(900);
  expect(ms).toBeLessThan(2500);
  expect(content).toContain('Still loading');
});

test('wait_for_screen also waits for a call that is already running', async () => {
  FakeXHR.delays = [2500];
  let show: (text: string) => void = () => undefined;
  mount(s => {
    show = s;
  });
  await press();
  call('/issue/option', () => show('Type your question'));
  const { content } = await controller.executeToolCall('wait_for_screen', { seconds: 5 }, { measure: false });
  expect(content).toContain('Type your question');
});

/** Searches 800ms after the last letter, like the app's place search. */
function Search() {
  const [places, setPlaces] = useState<string[]>([]);
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  const search = (text: string) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => call('/autoComplete', () => setPlaces([`${text} Terminal 3`])), 800);
  };
  return (
    <>
      <TextInput accessibilityLabel="Where to" onChangeText={search} />
      {places.map(p => (
        <Text key={p}>{p}</Text>
      ))}
    </>
  );
}

test('typing in a search box: the suggestions are waited for, though the call starts late', async () => {
  FakeXHR.delays = [500];
  mount(() => undefined, <Search />);
  const { content } = await controller.executeToolCall('type_text', { element_id: 'input_where_to', text: 'Delhi Airport' }, { measure: false });
  expect(content).toContain('Delhi Airport Terminal 3');
});
