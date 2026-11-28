import type { AgentItem, AgentSession, AgentTurn } from '@/stores/useAgentStore';
import type { PersistStorage, StorageValue } from 'zustand/middleware';

import { compactOutput } from '@/lib/agent-results';

/**
 * Persistence for the agent dock. The store changes on every streamed token,
 * so writes are debounced and the expensive work (marking unfinished turns,
 * capping tool outputs, JSON encoding) happens once per write instead of once
 * per token. A turn that starts or ends flushes at once, so scripts that read
 * localStorage right after a turn finishes see it.
 */

export const PERSIST_DELAY_MS = 500;
/** Per-step output budget (characters of JSON) for the newest investigation. */
export const OUTPUT_CAP_RECENT = 12_000;
/**
 * Per-step output budget for the newest turn of the newest investigation.
 * Evaluation scripts read that turn's raw outputs right after it ends.
 */
export const OUTPUT_CAP_LATEST = 64_000;
/** Per-step output budget for older investigations. */
export const OUTPUT_CAP_OLDER = 3_000;

type Persisted = {
  panelOpen?: boolean;
  panelWidth?: number;
  activeId?: string | null;
  sessions?: AgentSession[];
};

const jsonLength = (value: unknown): number => {
  try {
    return JSON.stringify(value ?? null).length;
  } catch {
    return Infinity;
  }
};

/** Cap one step's output; small outputs are kept exactly. */
export const capOutput = (tool: string, output: unknown, cap: number): unknown => {
  if (output === undefined || jsonLength(output) <= cap) return output;
  const compact = compactOutput(tool, output);
  if (jsonLength(compact) <= cap) return compact;
  const text = typeof output === 'string' ? output : JSON.stringify(output);
  return { _truncated: true, preview: `${text.slice(0, Math.max(0, cap - 200))}…` };
};

const settleItem = (item: AgentItem, cap: number, interrupted: boolean): AgentItem => {
  if (item.kind !== 'step') return item;
  const step = item.step;
  const output = capOutput(step.tool, step.output, cap);
  const status = interrupted && step.status === 'running' ? 'error' : step.status;
  if (output === step.output && status === step.status) return item;
  return { kind: 'step', step: { ...step, output, status } };
};

/** What a turn looks like on disk: never pending, outputs capped. */
export const persistTurn = (turn: AgentTurn, cap: number): AgentTurn => {
  const interrupted = Boolean(turn.pending);
  const items = turn.items.map((item) => settleItem(item, cap, interrupted));
  if (!interrupted) return { ...turn, items };
  return {
    ...turn,
    pending: false,
    error: turn.error ?? 'Interrupted before the agent finished.',
    items,
  };
};

/** Shape the persisted part of the store for disk. The newest session keeps more output. */
export const prepareForDisk = (state: Persisted): Persisted => {
  const sessions = state.sessions ?? [];
  const newest = sessions.reduce<AgentSession | null>(
    (best, session) => (!best || session.updatedAt > best.updatedAt ? session : best),
    null
  );
  return {
    ...state,
    sessions: sessions.map((session) => {
      const cap = session === newest ? OUTPUT_CAP_RECENT : OUTPUT_CAP_OLDER;
      const last = session.turns.length - 1;
      return {
        ...session,
        turns: session.turns.map((turn, index) =>
          persistTurn(turn, session === newest && index === last ? OUTPUT_CAP_LATEST : cap)
        ),
      };
    }),
  };
};

const isQuotaError = (error: unknown): boolean =>
  error instanceof DOMException
    ? error.name === 'QuotaExceededError' ||
      error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      error.code === 22 ||
      error.code === 1014
    : false;

/**
 * Write a value, dropping the oldest investigations until it fits. Returns
 * the number of sessions dropped, or -1 when storage is unusable.
 */
export const writeWithQuota = (
  storage: Pick<Storage, 'setItem'>,
  name: string,
  value: StorageValue<Persisted>
): number => {
  let state = value.state;
  for (let dropped = 0; ; dropped++) {
    try {
      storage.setItem(name, JSON.stringify({ ...value, state }));
      return dropped;
    } catch (error) {
      const sessions = state.sessions ?? [];
      if (!isQuotaError(error) || sessions.length === 0) return -1;
      // Drop the least recently updated investigation and try again.
      const oldest = sessions.reduce((a, b) => (b.updatedAt < a.updatedAt ? b : a));
      state = { ...state, sessions: sessions.filter((session) => session !== oldest) };
    }
  }
};

type Pending = { name: string; value: StorageValue<Persisted> } | null;

/** A debounced zustand PersistStorage over localStorage. */
export const createAgentStorage = (
  getStorage: () => Storage | undefined = () =>
    typeof localStorage === 'undefined' ? undefined : localStorage,
  delay = PERSIST_DELAY_MS
) => {
  let pending: Pending = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const write = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const next = pending;
    pending = null;
    if (!next) return;
    let storage: Storage | undefined;
    try {
      storage = getStorage();
    } catch {
      return;
    }
    if (!storage) return;
    writeWithQuota(storage, next.name, { ...next.value, state: prepareForDisk(next.value.state) });
  };

  const persistStorage: PersistStorage<Persisted> = {
    getItem: (name) => {
      try {
        const raw = getStorage()?.getItem(name);
        return raw ? (JSON.parse(raw) as StorageValue<Persisted>) : null;
      } catch {
        return null;
      }
    },
    setItem: (name, value) => {
      pending = { name, value };
      if (!timer) timer = setTimeout(write, delay);
    },
    removeItem: (name) => {
      pending = null;
      try {
        getStorage()?.removeItem(name);
      } catch {
        // Storage blocked: nothing to remove.
      }
    },
  };

  return {
    storage: persistStorage,
    /** Write any pending value now. */
    flush: write,
    /** Drop a pending write without writing it (tests). */
    cancel: () => {
      if (timer) clearTimeout(timer);
      timer = null;
      pending = null;
    },
    hasPending: () => pending !== null,
  };
};
