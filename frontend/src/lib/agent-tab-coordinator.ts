/**
 * One tab handles each agent UI command.
 *
 * Every open LogSonic tab subscribes to the same ui_command broadcast. Without
 * coordination each tab applies every command, so a save_workspace saves N
 * copies and a navigate moves every tab. Tabs here agree on a single handler:
 *
 * - Presence: each tab announces itself on a BroadcastChannel with a score
 *   (focused and visible > visible > hidden) and when it last had focus.
 * - Preference: the best-ranked tab claims a command at once; the others
 *   wait a short, rank-based delay so the preferred tab normally wins.
 * - Exactly once: a claim takes a Web Lock named after the command id
 *   (atomic across tabs) and announces the id, and the lock is held well past
 *   the server's ack timeout, so a slow hidden tab cannot claim it later.
 *
 * Without Web Locks the announced ids alone decide; without BroadcastChannel
 * every tab handles every command (the old behaviour), so the agent is never
 * left without a handler. Tabs in other browsers or profiles cannot see each
 * other; the server keeps only the first ack in that case.
 */

export interface TabInfo {
  id: string;
  /** 2 focused and visible, 1 visible, 0 hidden. */
  score: number;
  /** When the tab last gained focus or became visible (ms). */
  focusedAt: number;
}

interface Peer extends TabInfo {
  seenAt: number;
}

type Message =
  | { kind: 'presence'; tab: TabInfo }
  | { kind: 'ask' }
  | { kind: 'claim'; id: string }
  | { kind: 'bye'; id: string };

export interface ChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

export interface LocksLike {
  request(
    name: string,
    options: { ifAvailable: boolean },
    callback: (lock: unknown) => unknown
  ): Promise<unknown>;
}

export interface CoordinatorDeps {
  tabId: string;
  channel: ChannelLike | null;
  locks: LocksLike | null;
  now: () => number;
  /** Current score and last focus time of this tab. */
  self: () => Omit<TabInfo, 'id'>;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  /** How long a claim's lock is kept after the command was handled. */
  holdMs?: number;
}

/** Peers not heard from for this long are treated as gone. */
export const PEER_STALE_MS = 6000;
const HEARTBEAT_MS = 2000;
const CLAIM_MEMORY_MS = 60_000;

/** True when a should handle commands before b. */
export const outranks = (a: TabInfo, b: TabInfo): boolean =>
  a.score !== b.score
    ? a.score > b.score
    : a.focusedAt !== b.focusedAt
      ? a.focusedAt > b.focusedAt
      : a.id < b.id;

/** How many live peers outrank this tab (0 = this tab is preferred). */
export const rankAmong = (self: TabInfo, peers: Peer[], now: number): number =>
  peers.filter((p) => p.id !== self.id && now - p.seenAt <= PEER_STALE_MS && outranks(p, self))
    .length;

/** How long a tab of this rank waits before trying to claim a command. */
export const claimDelayMs = (rank: number): number =>
  rank === 0 ? 0 : Math.min(400 + 200 * (rank - 1), 1500);

export class TabCoordinator {
  private peers = new Map<string, Peer>();
  private claimed = new Map<string, number>();
  private heartbeat: unknown = null;
  private readonly holdMs: number;

  constructor(private deps: CoordinatorDeps) {
    this.holdMs = deps.holdMs ?? 15_000;
  }

  start() {
    const { channel } = this.deps;
    if (!channel) return;
    channel.onmessage = (event) => this.receive(event.data as Message);
    this.announce();
    this.post({ kind: 'ask' });
    const beat = () => {
      this.announce();
      this.heartbeat = this.deps.setTimeout(beat, HEARTBEAT_MS);
    };
    this.heartbeat = this.deps.setTimeout(beat, HEARTBEAT_MS);
  }

  stop() {
    if (this.heartbeat !== null) this.deps.clearTimeout(this.heartbeat);
    this.heartbeat = null;
    this.post({ kind: 'bye', id: this.deps.tabId });
    if (this.deps.channel) this.deps.channel.onmessage = null;
  }

  /** Tell the other tabs this tab's focus or visibility changed. */
  announce() {
    this.post({ kind: 'presence', tab: this.info() });
  }

  /** This tab's rank among live peers (0 = preferred handler). */
  rank(): number {
    return rankAmong(this.info(), [...this.peers.values()], this.deps.now());
  }

  /**
   * Decide whether this tab handles command `id`. Resolves true at most once
   * across tabs (when locks or the channel are available); call release()
   * once the command has been handled.
   */
  async claim(id: string): Promise<{ handle: boolean; release: () => void }> {
    const skip = { handle: false, release: () => undefined };
    if (!this.deps.channel && !this.deps.locks) return { handle: true, release: () => undefined };
    const delay = this.deps.channel ? claimDelayMs(this.rank()) : 0;
    if (delay > 0) await new Promise<void>((r) => this.deps.setTimeout(r, delay));
    if (this.claimed.has(id)) return skip;
    const unlock = await this.lock(id);
    if (!unlock) return skip;
    // Re-check: the claim message may have arrived while the lock was taken.
    if (this.claimed.has(id)) {
      unlock();
      return skip;
    }
    this.remember(id);
    this.post({ kind: 'claim', id });
    let released = false;
    return {
      handle: true,
      release: () => {
        if (released) return;
        released = true;
        // Keep the lock past the server's ack timeout so a throttled tab
        // that wakes up late cannot take the command again.
        this.deps.setTimeout(unlock, this.holdMs);
      },
    };
  }

  private info(): TabInfo {
    return { id: this.deps.tabId, ...this.deps.self() };
  }

  private post(message: Message) {
    try {
      this.deps.channel?.postMessage(message);
    } catch {
      // A closed channel: nothing to tell.
    }
  }

  private receive(message: Message) {
    if (!message || typeof message !== 'object') return;
    switch (message.kind) {
      case 'presence':
        if (message.tab && message.tab.id !== this.deps.tabId) {
          this.peers.set(message.tab.id, { ...message.tab, seenAt: this.deps.now() });
        }
        break;
      case 'ask':
        this.announce();
        break;
      case 'claim':
        if (typeof message.id === 'string') this.remember(message.id);
        break;
      case 'bye':
        this.peers.delete(message.id);
        break;
    }
  }

  private remember(id: string) {
    const now = this.deps.now();
    this.claimed.set(id, now);
    for (const [key, at] of this.claimed) {
      if (now - at > CLAIM_MEMORY_MS) this.claimed.delete(key);
    }
  }

  /** Take the per-command Web Lock if free; resolves an unlock function, or null. */
  private lock(id: string): Promise<(() => void) | null> {
    const { locks } = this.deps;
    if (!locks) return Promise.resolve(() => undefined);
    return new Promise((resolve) => {
      let settled = false;
      locks
        .request(`logsonic-ui-command:${id}`, { ifAvailable: true }, (lock) => {
          if (!lock) {
            settled = true;
            resolve(null);
            return undefined;
          }
          return new Promise<void>((unlock) => {
            settled = true;
            resolve(() => unlock());
          });
        })
        .catch(() => {
          // Locks unusable (for example a sandboxed frame): fall back to the
          // announced claims rather than leaving the command unhandled.
          if (!settled) resolve(() => undefined);
        });
    });
  }
}

/** A coordinator wired to this browser tab, or null outside a browser. */
export const createBrowserCoordinator = (): TabCoordinator | null => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  let channel: ChannelLike | null = null;
  try {
    channel =
      typeof BroadcastChannel === 'function'
        ? (new BroadcastChannel('logsonic-agent-ui') as unknown as ChannelLike)
        : null;
  } catch {
    channel = null;
  }
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const locks = (nav as { locks?: LocksLike } | undefined)?.locks ?? null;
  const tabId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  let focusedAt = document.hasFocus?.() ? Date.now() : 0;
  const coordinator = new TabCoordinator({
    tabId,
    channel,
    locks,
    now: () => Date.now(),
    self: () => {
      const visible = document.visibilityState === 'visible';
      return { score: visible ? (document.hasFocus?.() ? 2 : 1) : 0, focusedAt };
    },
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (h) => window.clearTimeout(h as number),
  });
  const changed = () => {
    if (document.visibilityState === 'visible' && document.hasFocus?.()) focusedAt = Date.now();
    coordinator.announce();
  };
  const closeChannel = () => {
    try {
      channel?.close();
    } catch {
      // already closed
    }
  };
  const original = coordinator.stop.bind(coordinator);
  coordinator.stop = () => {
    window.removeEventListener('focus', changed);
    window.removeEventListener('blur', changed);
    document.removeEventListener('visibilitychange', changed);
    original();
    closeChannel();
  };
  window.addEventListener('focus', changed);
  window.addEventListener('blur', changed);
  document.addEventListener('visibilitychange', changed);
  coordinator.start();
  return coordinator;
};
