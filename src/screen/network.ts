// Knows when the app is waiting for its server. React Native's fetch (and axios, RTK Query…) all go
// through XMLHttpRequest, so watching its start and end covers every screen. Only when a call starts
// and ends and its address are looked at, never headers, bodies or replies, and only while a session runs.

interface Call {
  key: string;
  startedAt: number;
  endedAt?: number;
}

/** The same address called this often without the agent acting is the app polling (a driver's position). */
const POLL_STARTS = 2;
const POLL_WINDOW_MS = 30000;
/** Calls this soon after the agent acts are taken as set off by it, so they never count as polling. */
const ACTION_MS = 1500;
/** Finished calls are only needed by a wait that is still going on. */
const KEEP_MS = 15000;

export class NetworkActivity {
  private calls = new Set<Call>();
  private starts = new Map<string, number[]>();
  private actedAt = -Infinity;
  private watching = false;

  /** Turned on for a session. Turning it off forgets everything. */
  watch(on: boolean): void {
    this.watching = on;
    if (on) return;
    this.calls.clear();
    this.starts.clear();
    this.actedAt = -Infinity;
  }

  /** The agent is about to act; returns the moment to pass to `since`. */
  acting(): number {
    this.actedAt = Date.now();
    return this.actedAt;
  }

  /** A call started; returns what to run when it's over (however it ended). */
  begin(key: string): () => void {
    if (!this.watching) return () => undefined;
    const now = Date.now();
    for (const call of this.calls) if (call.endedAt !== undefined && now - call.endedAt > KEEP_MS) this.calls.delete(call);
    const recent = (this.starts.get(key) ?? []).filter(at => now - at < POLL_WINDOW_MS);
    const polling = recent.length >= POLL_STARTS;
    if (polling || now - this.actedAt > ACTION_MS) this.starts.set(key, [...recent, now]);
    if (polling) return () => undefined;
    const call: Call = { key, startedAt: now };
    this.calls.add(call);
    return () => {
      call.endedAt ??= Date.now();
    };
  }

  /** Calls running now, and when the last one ended, counting those started at or after `since`. */
  since(since: number): { running: boolean; endedAt?: number } {
    let running = false;
    let endedAt: number | undefined;
    for (const call of this.calls) {
      if (call.endedAt === undefined) running ||= call.startedAt >= since;
      else if (call.startedAt >= since) endedAt = Math.max(endedAt ?? 0, call.endedAt);
    }
    return { running, endedAt };
  }

  /** When the oldest call still running started, for a wait that begins while the app is loading. */
  oldestRunning(): number | undefined {
    let oldest: number | undefined;
    for (const call of this.calls) if (call.endedAt === undefined) oldest = Math.min(oldest ?? Infinity, call.startedAt);
    return oldest;
  }
}

/** The app has one network, however many providers are mounted. */
export const network = new NetworkActivity();

let installed = false;

/** Starts reporting the app's calls to `network`. Safe to call again; the calls themselves are untouched. */
export function installNetworkWatch(): void {
  const proto = (globalThis as any).XMLHttpRequest?.prototype;
  if (installed || typeof proto?.open !== 'function' || typeof proto?.send !== 'function') return;
  installed = true;
  const keys = new WeakMap<object, string>();
  const { open, send } = proto;
  proto.open = function (this: any, method: string, url: unknown, ...rest: unknown[]) {
    keys.set(this, `${method} ${String(url)}`);
    return open.call(this, method, url, ...rest);
  };
  proto.send = function (this: any, ...args: unknown[]) {
    const end = network.begin(keys.get(this) ?? '');
    this.addEventListener?.('loadend', end);
    try {
      return send.apply(this, args);
    } catch (e) {
      end();
      throw e;
    }
  };
}
