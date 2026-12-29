import { Component, createContext, type ReactNode } from 'react';
import { Button, Dimensions, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { formatSnapshot, nextScrollOffset, ScreenContextProvider } from '../src';
import { currentRootOf, fiberOfInstance } from '../src/screen/fiber';
import { FiberTag, type Fiber } from '../src/screen/fiber';
import { boundsOf, distanceOutside } from '../src/screen/measure';
import { scrollScreen, type Scrollable } from '../src/screen/scroll';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

test('nextScrollOffset pages by most of the viewport and stops at the ends', () => {
  expect(nextScrollOffset(0, 800, 3000, 'down')).toBe(640);
  expect(nextScrollOffset(2100, 800, 3000, 'down')).toBe(2200); // clamped to content - viewport
  expect(nextScrollOffset(2200, 800, 3000, 'down')).toBeNull(); // already at the end
  expect(nextScrollOffset(300, 800, 3000, 'up')).toBe(0);
  expect(nextScrollOffset(0, 800, 3000, 'up')).toBeNull();
  expect(nextScrollOffset(0, 800, 500, 'down')).toBeNull(); // content fits
});

test('off-screen elements are listed as pressable without scrolling', () => {
  const text = formatSnapshot({
    screen: 'Rides',
    capturedAt: 0,
    texts: [],
    elements: [{ id: 'btn_xl_cab', kind: 'button', label: 'XL Cab', actions: ['press'], disabled: false, offscreen: true }],
  });
  expect(text).toContain('[btn_xl_cab] button "XL Cab" [off-screen; press works without scrolling]');
});

test('off-screen noise is left out: bare or broken labels, repeats, and anything past the limit', () => {
  const button = (id: string, label: string, offscreen = true) => ({ id, kind: 'button' as const, label, actions: ['press' as const], disabled: false, offscreen });
  const text = formatSnapshot({
    screen: 'Home',
    capturedAt: 0,
    texts: [],
    elements: [
      button('home_banner', 'Home Banner button', false),
      button('home_banner_2', 'Home Banner button'),
      button('btn_unlabeled', 'unlabeled button'),
      button('btn_slide_2', 'Slide 2 of 7 - undefined'),
      button('safety', 'Our Safety Pledge. Watch now'),
      ...Array.from({ length: 20 }, (_, i) => button(`chip_${i}`, `Chip ${i}`)),
    ],
  });
  expect(text).toContain('[home_banner] button "Home Banner button"');
  expect(text).not.toContain('home_banner_2');
  expect(text).not.toContain('btn_unlabeled');
  expect(text).not.toContain('btn_slide_2');
  expect(text).toContain('[safety]');
  expect(text).toContain('[chip_13]');
  expect(text).not.toContain('[chip_14]');
  expect(text).toContain('(9 more off-screen elements not listed; scroll to see them.)');
});

/** Stands in for React Native's ScrollView class: the scroll tool finds lists by scrollTo + getScrollResponder. */
class FakeScrollView extends Component<{ horizontal?: boolean; children: ReactNode; name: string }> {
  scrolledTo: unknown[] = [];
  scrollTo(o: unknown) {
    this.scrolledTo.push(o);
  }
  getScrollResponder() {
    return this;
  }
  render() {
    return <View>{this.props.children}</View>;
  }
}

test('scroll pages the biggest list that scrolls that way, or the one around an element', async () => {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <ScreenContextProvider>
        <FakeScrollView name="page">
          <Button title="Top" onPress={() => {}} />
        </FakeScrollView>
        <FakeScrollView name="rides">
          <Button title="Auto" onPress={() => {}} />
        </FakeScrollView>
        <FakeScrollView name="chips" horizontal>
          <Button title="Tip" onPress={() => {}} />
        </FakeScrollView>
      </ScreenContextProvider>,
    );
  });
  const [page, rides, chips] = renderer.root.findAllByType(FakeScrollView).map(n => n.instance as FakeScrollView);
  const provider = renderer.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
  const root = currentRootOf(fiberOfInstance(provider));
  // page: big, scrolled 100 down; rides: smaller; chips: horizontal.
  const sizes = new Map<any, { frame: any; content: any }>([
    [page, { frame: { x: 0, y: 0, width: 400, height: 800 }, content: { x: 0, y: -100, width: 400, height: 3000 } }],
    [rides, { frame: { x: 0, y: 400, width: 400, height: 300 }, content: { x: 0, y: 400, width: 400, height: 900 } }],
    [chips, { frame: { x: 0, y: 700, width: 400, height: 50 }, content: { x: 0, y: 700, width: 1000, height: 50 } }],
  ]);
  const measure = async (s: Scrollable) => sizes.get(s.instance) ?? null;

  expect(await scrollScreen(root, 'down', undefined, measure)).toEqual({ ok: true, message: 'Scrolled down.' });
  expect(page.scrolledTo).toEqual([{ y: 740, animated: true }]); // 100 + 0.8 × 800

  const autoFiber = fiberOfInstance(rides)!;
  expect(await scrollScreen(root, 'down', autoFiber, measure)).toEqual({ ok: true, message: 'Scrolled down.' });
  expect(rides.scrolledTo).toEqual([{ y: 240, animated: true }]);

  await scrollScreen(root, 'right', undefined, measure);
  expect(chips.scrolledTo).toEqual([{ x: 320, animated: true }]);

  expect((await scrollScreen(root, 'up', autoFiber, measure)).message).toBe('Already at the start of the list.');
  await act(async () => renderer.unmount());
});

test('generic scroll targets the list in the foreground sheet, not the bigger background feed', async () => {
  const SheetCtx = createContext<unknown>(null);
  const sheet = { expand: () => {}, collapse: () => {}, snapToIndex: () => {} };
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <ScreenContextProvider>
        <FakeScrollView name="feed">
          <Button title="Ride" onPress={() => {}} />
        </FakeScrollView>
        <SheetCtx.Provider value={sheet}>
          <FakeScrollView name="sheetlist">
            <Button title="Confirm" onPress={() => {}} />
          </FakeScrollView>
        </SheetCtx.Provider>
      </ScreenContextProvider>,
    );
  });
  const [feed, sheetlist] = renderer.root.findAllByType(FakeScrollView).map(n => n.instance as FakeScrollView);
  const provider = renderer.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
  const root = currentRootOf(fiberOfInstance(provider));
  const sizes = new Map<any, { frame: any; content: any }>([
    [feed, { frame: { x: 0, y: 0, width: 400, height: 800 }, content: { x: 0, y: 0, width: 400, height: 3000 } }],
    [sheetlist, { frame: { x: 0, y: 400, width: 400, height: 400 }, content: { x: 0, y: 400, width: 400, height: 1200 } }],
  ]);
  const measure = async (s: Scrollable) => sizes.get(s.instance) ?? null;
  expect(await scrollScreen(root, 'down', undefined, measure)).toEqual({ ok: true, message: 'Scrolled down.' });
  expect(sheetlist.scrolledTo).toHaveLength(1); // foreground sheet list scrolls
  expect(feed.scrolledTo).toEqual([]); // background feed behind the sheet does not
  await act(async () => renderer.unmount());
});

test('the off-screen elements nearest to the screen are the ones listed', () => {
  const far = Array.from({ length: 20 }, (_, i) => ({ id: `far_${i}`, kind: 'button' as const, label: `Far ${i}`, actions: ['press' as const], disabled: false, offscreen: true, offscreenBy: 900 + i }));
  const yes = { ...far[0], id: 'extra_fare_yes', label: 'Yes', offscreenBy: 40 };
  const text = formatSnapshot({ screen: 'Ongoing ride', capturedAt: 0, texts: ['OTP'], offscreenTexts: ['Did the driver demand for extra cash?'], elements: [...far, yes] });
  expect(text).toContain('[extra_fare_yes] button "Yes" [off-screen');
  expect(text).toContain('[far_13]');
  expect(text).not.toContain('[far_14]');
  expect(text).toContain("Visible text:\n- OTP\nOff-screen text (the user can't see it until you scroll there):\n- Did the driver demand for extra cash?");
});

test('distanceOutside: 0 when partly inside, else the gap to the window', () => {
  const box = (x: number, y: number) => ({ x, y, width: 100, height: 50 });
  expect(distanceOutside(box(0, 780), 400, 800)).toBe(0);
  expect(distanceOutside(box(0, 900), 400, 800)).toBe(101);
  expect(distanceOutside(box(0, -80), 400, 800)).toBe(31);
  expect(distanceOutside(box(450, 0), 400, 800)).toBe(51);
});

describe('a pull-up sheet', () => {
  const SheetContext = createContext<unknown>(null);
  // Half open: 500 px of an 800 px list is in view. Its element is 700 px down the content.
  const setup = async (elementAt = 700) => {
    const { height: H, width } = Dimensions.get('window');
    const down = H - 300;
    const up = 50;
    let y = down;
    let scrolled = 0;
    const calls: string[] = [];
    const sheet = {
      expand: () => { calls.push('expand'); y = up; },
      collapse: () => { calls.push('collapse'); y = down; },
      snapToIndex: () => {},
    };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <ScreenContextProvider>
          <SheetContext.Provider value={sheet}>
            <FakeScrollView name="ride">
              <Button title="Yes" onPress={() => {}} />
            </FakeScrollView>
          </SheetContext.Provider>
        </ScreenContextProvider>,
      );
    });
    const list = renderer.root.findByType(FakeScrollView).instance as FakeScrollView;
    const provider = renderer.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
    const measure = async () => ({ frame: { x: 0, y, width, height: H - up }, content: { x: 0, y: y - scrolled, width, height: 3000 } });
    const measureElement = async () => ({ x: 0, y: y - scrolled + elementAt, width: 80, height: 40 });
    return {
      H, up, calls, list,
      scrollBy: (n: number) => { scrolled = n; },
      scroll: (direction: 'up' | 'down', element = false) =>
        scrollScreen(currentRootOf(fiberOfInstance(provider)), direction, element ? fiberOfInstance(list)!.child! : undefined, measure, measureElement),
      done: () => act(async () => renderer.unmount()),
    };
  };

  test('down pulls it up first, then scrolls its content', async () => {
    const t = await setup();
    expect(await t.scroll('down')).toEqual({ ok: true, message: 'Pulled the sheet up.' });
    expect(t.list.scrolledTo).toEqual([]);
    expect(await t.scroll('down')).toEqual({ ok: true, message: 'Scrolled down.' });
    expect(t.list.scrolledTo).toHaveLength(1);
    await t.done();
  });

  test('up scrolls back to the start, then lowers it', async () => {
    const t = await setup();
    await t.scroll('down');
    t.scrollBy(300);
    expect((await t.scroll('up')).message).toBe('Scrolled up.');
    expect(t.calls).not.toContain('collapse');
    t.scrollBy(0);
    expect((await t.scroll('up')).message).toBe('Lowered the sheet.');
    expect((await t.scroll('up')).message).toBe('Already at the start of the list.');
    await t.done();
  });

  test('an element just below comes into view by pulling the sheet up, with no scroll', async () => {
    const t = await setup(400);
    expect(await t.scroll('down', true)).toEqual({ ok: true, message: 'Scrolled to it.' });
    expect(t.calls).toEqual(['expand']);
    expect(t.list.scrolledTo).toEqual([]);
    await t.done();
  });

  test('an element further down is scrolled to the middle of the screen as well', async () => {
    const t = await setup(2000);
    await t.scroll('down', true);
    expect(t.calls).toEqual(['expand']);
    expect(t.list.scrolledTo).toEqual([{ y: Math.round(t.up + 2020 - (t.up + t.H) / 2), animated: true }]);
    await t.done();
  });
});

describe('an empty wrapper', () => {
  const host = (width: number, style: object, child: Fiber | null = null) =>
    ({
      tag: FiberTag.HostComponent,
      memoizedProps: { style },
      stateNode: { measureInWindow: (done: (...b: number[]) => void) => done(300, 700, width, 40) },
      child,
      sibling: null,
    }) as unknown as Fiber;

  test('around a floating button takes its size, so the button is not dropped as hidden', async () => {
    expect((await boundsOf(host(0, {}, host(48, { position: 'absolute' }))))?.width).toBe(48);
  });

  test('that is collapsed or clips its content stays hidden', async () => {
    expect((await boundsOf(host(0, {}, host(48, {}))))?.width).toBe(0);
    expect((await boundsOf(host(0, { overflow: 'hidden' }, host(48, { position: 'absolute' }))))?.width).toBe(0);
  });
});
