import { Dimensions, StyleSheet } from 'react-native';
import type { ElementEntry } from './extract';
import { firstHostFiber, FiberTag, publicInstanceOf, type Fiber } from './fiber';
import type { Bounds } from './types';

const MEASURE_TIMEOUT_MS = 250;

export function measureInWindow(instance: any): Promise<Bounds | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), MEASURE_TIMEOUT_MS);
    try {
      instance.measureInWindow((x: number, y: number, width: number, height: number) => {
        clearTimeout(timer);
        resolve(Number.isFinite(x) ? { x, y, width, height } : null);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

const styleOf = (host: Fiber) => StyleSheet.flatten(host.memoizedProps?.style) as { position?: string; overflow?: string } | undefined;

/** The first absolutely placed native view below `host`, unless `host` clips what sticks out of it. */
function floatingChild(host: Fiber): Fiber | null {
  if (styleOf(host)?.overflow === 'hidden') return null;
  for (let c = host.child; c; c = c.sibling) {
    const child = c.tag === FiberTag.HostComponent ? c : firstHostFiber(c);
    if (child && styleOf(child)?.position === 'absolute') return child;
  }
  return null;
}

/**
 * Window bounds of the native view at or below `fiber`. An empty wrapper around an absolutely placed
 * view (a send button floating over its text field) has no size of its own: the view inside counts.
 */
export async function boundsOf(fiber: Fiber | null): Promise<Bounds | null> {
  const host = fiber && firstHostFiber(fiber);
  const instance = publicInstanceOf(host);
  if (typeof instance?.measureInWindow !== 'function') return null;
  const b = await measureInWindow(instance);
  if (!host || !b || (b.width > 0 && b.height > 0)) return b;
  const inner = floatingChild(host);
  return inner ? ((await boundsOf(inner)) ?? b) : b;
}

/** How far `b` lies outside the window, in px; 0 when any of it is inside. */
export function distanceOutside(b: Bounds, W: number, H: number): number {
  const dx = Math.max(0, b.x >= W ? b.x - W + 1 : 0, b.x + b.width <= 0 ? 1 - b.x - b.width : 0);
  const dy = Math.max(0, b.y >= H ? b.y - H + 1 : 0, b.y + b.height <= 0 ? 1 - b.y - b.height : 0);
  return Math.round(dx + dy);
}

/** Which of these native text views lie outside the window. Ones that can't be measured count as visible. */
export async function measureTexts(hosts: (Fiber | null)[]): Promise<boolean[]> {
  const { width: W, height: H } = Dimensions.get('window');
  return Promise.all(
    hosts.map(async host => {
      const b = await boundsOf(host);
      return !!b && b.width > 0 && b.height > 0 && distanceOutside(b, W, H) > 0;
    }),
  );
}

/**
 * Attaches window bounds to each entry and returns the ids that are not visible: `hidden` ones are
 * zero-sized (collapsed, not really there), `offscreen` ones lie outside the window (usually
 * scrolled away; still mounted, still pressable), with how far outside. Entries that can't be measured are kept.
 */
export async function measureEntries(entries: Iterable<ElementEntry>): Promise<{ hidden: Set<string>; offscreen: Map<string, number> }> {
  const { width: W, height: H } = Dimensions.get('window');
  const hidden = new Set<string>();
  const offscreen = new Map<string, number>();
  await Promise.all(
    [...entries].map(async entry => {
      if (entry.element.kind === 'custom_action') return;
      const b = await boundsOf(entry.fiber);
      if (!b) return;
      entry.element.bounds = { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
      if (b.width <= 0 || b.height <= 0) hidden.add(entry.element.id);
      else {
        const by = distanceOutside(b, W, H);
        if (by > 0) offscreen.set(entry.element.id, by);
      }
    }),
  );
  return { hidden, offscreen };
}
