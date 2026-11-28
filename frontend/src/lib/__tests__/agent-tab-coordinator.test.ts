import { describe, expect, it } from 'vitest';

import {
  claimDelayMs,
  outranks,
  rankAmong,
  TabCoordinator,
  type ChannelLike,
  type LocksLike,
} from '@/lib/agent-tab-coordinator';

/** A shared in-memory bus standing in for BroadcastChannel across tabs. */
const makeBus = () => {
  const members: ChannelLike[] = [];
  const channel = (): ChannelLike => {
    const ch: ChannelLike = {
      onmessage: null,
      postMessage(message) {
        for (const other of members) {
          if (other !== ch) other.onmessage?.({ data: message } as MessageEvent);
        }
      },
      close() {
        members.splice(members.indexOf(ch), 1);
      },
    };
    members.push(ch);
    return ch;
  };
  return { channel };
};

/** Web Locks with ifAvailable semantics, shared across tabs. */
const makeLocks = (): LocksLike & { held: Set<string> } => {
  const held = new Set<string>();
  return {
    held,
    async request(name, _opts, callback) {
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
};

/** Manual clock and timers so the test controls delays. */
const makeClock = () => {
  let now = 1000;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimeout: (id: unknown) => {
      timers = timers.filter((t) => t.id !== id);
    },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        now = due.at;
        due.fn();
        await Promise.resolve();
        await Promise.resolve();
      }
      now = end;
    },
  };
};

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const makeTab = (
  id: string,
  score: number,
  deps: {
    bus: ReturnType<typeof makeBus> | null;
    locks: LocksLike | null;
    clock: ReturnType<typeof makeClock>;
  }
) => {
  const state = { score, focusedAt: score === 2 ? 900 : 0 };
  const tab = new TabCoordinator({
    tabId: id,
    channel: deps.bus ? deps.bus.channel() : null,
    locks: deps.locks,
    now: deps.clock.now,
    self: () => ({ ...state }),
    setTimeout: deps.clock.setTimeout,
    clearTimeout: deps.clock.clearTimeout,
    holdMs: 15_000,
  });
  tab.start();
  return { tab, state };
};

describe('ranking', () => {
  it('prefers focused, then visible, then the most recently focused tab', () => {
    const a = { id: 'a', score: 2, focusedAt: 1 };
    const b = { id: 'b', score: 1, focusedAt: 5 };
    expect(outranks(a, b)).toBe(true);
    expect(outranks({ ...b, score: 2 }, a)).toBe(true);
    expect(outranks({ id: 'a', score: 0, focusedAt: 0 }, { id: 'b', score: 0, focusedAt: 0 })).toBe(
      true
    );
    expect(rankAmong(b, [{ ...a, seenAt: 100 }], 100)).toBe(1);
    // A peer not heard from for a while no longer counts.
    expect(rankAmong(b, [{ ...a, seenAt: 100 }], 100_000)).toBe(0);
    expect(claimDelayMs(0)).toBe(0);
    expect(claimDelayMs(1)).toBeGreaterThan(0);
  });
});

describe('TabCoordinator', () => {
  it('lets exactly one tab, the focused one, handle a command', async () => {
    const bus = makeBus();
    const locks = makeLocks();
    const clock = makeClock();
    const hidden = makeTab('hidden', 0, { bus, locks, clock });
    const focused = makeTab('focused', 2, { bus, locks, clock });
    const visible = makeTab('visible', 1, { bus, locks, clock });
    expect(focused.tab.rank()).toBe(0);
    expect(hidden.tab.rank()).toBe(2);

    const results = [hidden, focused, visible].map(({ tab }) => tab.claim('cmd-1'));
    await flush();
    await clock.advance(2000);
    const decided = await Promise.all(results);
    expect(decided.map((d) => d.handle)).toEqual([false, true, false]);
    decided[1].release();
    // Still held after release, so a tab that wakes up late cannot take it.
    expect(locks.held.has('logsonic-ui-command:cmd-1')).toBe(true);
    const late = await (async () => {
      const p = hidden.tab.claim('cmd-1');
      await clock.advance(2000);
      return p;
    })();
    expect(late.handle).toBe(false);
  });

  it('falls back to another tab when the preferred one never claims', async () => {
    const bus = makeBus();
    const locks = makeLocks();
    const clock = makeClock();
    const focused = makeTab('focused', 2, { bus, locks, clock });
    const other = makeTab('other', 1, { bus, locks, clock });
    focused.tab.stop();
    // The stopped tab said goodbye, so the other one is now preferred.
    expect(other.tab.rank()).toBe(0);
    const p = other.tab.claim('cmd-2');
    await clock.advance(2000);
    expect((await p).handle).toBe(true);
  });

  it('uses the announced claims alone when Web Locks are missing', async () => {
    const bus = makeBus();
    const clock = makeClock();
    const a = makeTab('a', 2, { bus, locks: null, clock });
    const b = makeTab('b', 0, { bus, locks: null, clock });
    const pa = a.tab.claim('cmd-3');
    const pb = b.tab.claim('cmd-3');
    await flush();
    await clock.advance(2000);
    expect([(await pa).handle, (await pb).handle]).toEqual([true, false]);
  });

  it('handles every command when neither channel nor locks exist', async () => {
    const clock = makeClock();
    const a = makeTab('a', 0, { bus: null, locks: null, clock });
    expect((await a.tab.claim('cmd-4')).handle).toBe(true);
  });

  it('with locks but no channel, exactly one tab wins', async () => {
    const locks = makeLocks();
    const clock = makeClock();
    const a = makeTab('a', 2, { bus: null, locks, clock });
    const b = makeTab('b', 2, { bus: null, locks, clock });
    const [ra, rb] = await Promise.all([a.tab.claim('cmd-5'), b.tab.claim('cmd-5')]);
    expect([ra.handle, rb.handle].filter(Boolean)).toHaveLength(1);
  });
});
