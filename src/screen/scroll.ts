import { Dimensions, Modal } from 'react-native';
import { Fiber, FiberTag, firstHostFiber, publicInstanceOf } from './fiber';
import { isHidden } from './extract';
import { boundsOf, distanceOutside, measureInWindow } from './measure';
import type { Bounds } from './types';

export type ScrollDirection = 'up' | 'down' | 'left' | 'right';

/** How far one scroll goes, as a share of the visible length (keeps some overlap for context). */
const PAGE = 0.8;

/**
 * Where a scroll in `direction` should land: one page on from `offset`, clamped to the content.
 * Returns null when it is already at that end.
 */
export function nextScrollOffset(offset: number, viewport: number, content: number, direction: ScrollDirection): number | null {
  const max = Math.max(0, content - viewport);
  const forward = direction === 'down' || direction === 'right';
  const next = Math.min(max, Math.max(0, offset + (forward ? 1 : -1) * viewport * PAGE));
  return Math.abs(next - offset) < 1 ? null : Math.round(next);
}

export interface Scrollable {
  fiber: Fiber;
  /** The ScrollView component instance (has scrollTo). */
  instance: { scrollTo: (o: { x?: number; y?: number; animated?: boolean }) => void };
  horizontal: boolean;
}

const isScrollView = (fiber: Fiber) =>
  fiber.tag === FiberTag.ClassComponent && typeof fiber.stateNode?.scrollTo === 'function' && typeof fiber.stateNode?.getScrollResponder === 'function';

/** Every mounted ScrollView (FlatList, SectionList and gesture-handler lists render one too), outermost first. */
export function findScrollables(root: Fiber | null): Scrollable[] {
  const found: Scrollable[] = [];
  const visit = (fiber: Fiber | null) => {
    for (let n = fiber; n; n = n.sibling) {
      if (isHidden(n)) continue;
      if (isScrollView(n)) found.push({ fiber: n, instance: n.stateNode, horizontal: n.memoizedProps?.horizontal === true });
      visit(n.child);
    }
  };
  visit(root?.child ?? null);
  return found;
}

function contains(ancestor: Fiber, node: Fiber): boolean {
  for (let n: Fiber | null = node; n; n = n.return) if (n === ancestor || n === (ancestor as any).alternate) return true;
  return false;
}

/** The scroll view's frame and its content's frame, in window coordinates. */
async function geometry(s: Scrollable): Promise<{ frame: Bounds; content: Bounds } | null> {
  const host = firstHostFiber(s.fiber);
  const contentHost = host?.child ? firstHostFiber(host.child) : null;
  const frameOf = publicInstanceOf(host);
  const contentOf = publicInstanceOf(contentHost);
  if (!frameOf || !contentOf) return null;
  const [frame, content] = await Promise.all([measureInWindow(frameOf), measureInWindow(contentOf)]);
  return frame && content ? { frame, content } : null;
}

/** The controls of a pull-up sheet (@gorhom/bottom-sheet gives them to its content by context). */
interface Sheet {
  expand: () => void;
  collapse: () => void;
}

/** Whether `fiber` sits inside a React Native Modal (rendered above everything else). */
function inModal(fiber: Fiber): boolean {
  for (let n: Fiber | null = fiber; n; n = n.return) {
    if (n.elementType === Modal) return true;
  }
  return false;
}

/** The pull-up sheet `fiber` is in, if any. */
export function sheetAround(fiber: Fiber): Sheet | null {
  for (let n = fiber.return; n; n = n.return) {
    const value = n.tag === FiberTag.ContextProvider ? n.memoizedProps?.value : null;
    if (value && typeof value.expand === 'function' && typeof value.collapse === 'function' && typeof value.snapToIndex === 'function') return value;
  }
  return null;
}

const SHEET_POLL_MS = 100;
const SHEET_MAX_MS = 1200;

/** Runs `move` and waits for the sheet to stop. True when it moved (false: it was there already). */
async function moveSheet(move: () => void, top: () => Promise<number | undefined>): Promise<boolean> {
  const from = await top();
  move();
  let last = from;
  for (let waited = SHEET_POLL_MS; waited <= SHEET_MAX_MS; waited += SHEET_POLL_MS) {
    await new Promise<void>(resolve => setTimeout(resolve, SHEET_POLL_MS));
    const now = await top();
    if (now === last && waited > SHEET_POLL_MS) break; // two polls: the first may be before it starts
    last = now;
  }
  return from !== undefined && last !== undefined && Math.abs(last - from) > 4;
}

const area = (b: Bounds) => Math.max(0, b.width) * Math.max(0, b.height);

/**
 * Scrolls one page in `direction`: in the list that contains `inside` when given, otherwise in the
 * largest visible list that scrolls that way. An `inside` element that is out of view is brought
 * into view instead. Returns what happened, for the model.
 *
 * A pull-up sheet is moved first, like a finger does: its content can't scroll until it is fully up.
 */
export async function scrollScreen(
  root: Fiber | null,
  direction: ScrollDirection,
  inside?: Fiber,
  measure: (s: Scrollable) => Promise<{ frame: Bounds; content: Bounds } | null> = geometry,
  measureElement: (fiber: Fiber) => Promise<Bounds | null> = boundsOf,
): Promise<{ ok: boolean; message: string }> {
  const { width: W, height: H } = Dimensions.get('window');
  const at = inside && (await measureElement(inside));
  const reveal = !!at && distanceOutside(at, W, H) > 0;
  // Out of view above or below: that comes first, whatever the direction asked for.
  const horizontal = at && reveal ? at.y < H && at.y + at.height > 0 : direction === 'left' || direction === 'right';
  const candidates = findScrollables(root).filter(s => s.horizontal === horizontal && (!inside || contains(s.fiber, inside)));
  const measured = (await Promise.all(candidates.map(async s => ({ s, g: await measure(s) })))).filter(
    (m): m is { s: Scrollable; g: { frame: Bounds; content: Bounds } } =>
      !!m.g && m.g.frame.width > 0 && m.g.frame.height > 0 && m.g.frame.y < H && m.g.frame.y + m.g.frame.height > 0 && m.g.frame.x < W && m.g.frame.x + m.g.frame.width > 0,
  );
  // With an element: the innermost list around it. Otherwise: the biggest foreground list —
  // a list inside a modal or pull-up sheet counts as foreground, since a bigger background
  // list behind it also overlaps the window but scrolling that one moves content the user
  // cannot see (and the sheet never expands).
  const foreground = measured.filter(m => sheetAround(m.s.fiber) !== null || inModal(m.s.fiber));
  const pool = foreground.length ? foreground : measured;
  const target = inside ? measured[measured.length - 1] : [...pool].sort((a, b) => area(b.g.frame) - area(a.g.frame))[0];
  if (!target) return { ok: false, message: `Nothing on screen scrolls ${horizontal ? 'sideways' : 'up or down'}${inside ? ' around that element' : ''}.` };

  const sheet = horizontal ? null : sheetAround(target.s.fiber);
  const top = async () => (await measure(target.s))?.frame.y;
  if (sheet && (reveal || direction === 'down')) {
    const moved = await moveSheet(sheet.expand, top);
    if (moved && !reveal) return { ok: true, message: 'Pulled the sheet up.' };
    if (moved) target.g = (await measure(target.s)) ?? target.g;
  }

  const { frame, content } = target.g;
  const offset = horizontal ? frame.x - content.x : frame.y - content.y;
  const viewport = horizontal ? frame.width : frame.height;
  const length = horizontal ? content.width : content.height;
  if (reveal && inside) {
    const el = (await measureElement(inside)) ?? at;
    // The part of the list that is really in view (it can run past the bottom of the window).
    const start = Math.max(0, horizontal ? frame.x : frame.y);
    const end = Math.min(horizontal ? W : H, horizontal ? frame.x + frame.width : frame.y + frame.height);
    const from = horizontal ? el.x : el.y;
    const size = horizontal ? el.width : el.height;
    if (from < start || from + size > end) {
      const wanted = offset + from + size / 2 - (start + end) / 2; // in the middle
      const to = Math.round(Math.min(Math.max(0, length - viewport), Math.max(0, wanted)));
      target.s.instance.scrollTo(horizontal ? { x: to, animated: true } : { y: to, animated: true });
    }
    return { ok: true, message: 'Scrolled to it.' };
  }
  const next = nextScrollOffset(offset, viewport, length, direction);
  if (next === null && sheet && direction === 'up' && (await moveSheet(sheet.collapse, top))) return { ok: true, message: 'Lowered the sheet.' };
  if (next === null) return { ok: true, message: `Already at the ${direction === 'down' || direction === 'right' ? 'end' : 'start'} of the list.` };
  target.s.instance.scrollTo(horizontal ? { x: next, animated: true } : { y: next, animated: true });
  return { ok: true, message: `Scrolled ${direction}.` };
}
