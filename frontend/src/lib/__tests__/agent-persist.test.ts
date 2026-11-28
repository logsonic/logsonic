import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentSession } from '@/stores/useAgentStore';

import { exportFileName, sessionMarkdown } from '@/lib/agent-export';
import {
  OUTPUT_CAP_OLDER,
  OUTPUT_CAP_RECENT,
  createAgentStorage,
  prepareForDisk,
  writeWithQuota,
} from '@/lib/agent-persist';

const bigOutput = () => ({
  total_count: 5000,
  logs: Array.from({ length: 300 }, (_, i) => ({
    timestamp: `2026-10-28T10:${String(i % 60).padStart(2, '0')}:00Z`,
    level: 'ERROR',
    message: `Payment authorization failed for order-${i}`,
    _raw: 'x'.repeat(200),
  })),
});

const session = (
  id: string,
  updatedAt: number,
  output: unknown = { total_count: 1 }
): AgentSession => ({
  id,
  title: `Session ${id}`,
  createdAt: 0,
  updatedAt,
  turns: [
    {
      id: `${id}-t`,
      user: 'Find errors',
      items: [
        {
          kind: 'step',
          step: {
            id: 's',
            tool: 'query_logs',
            input: { query: 'level:ERROR' },
            output,
            status: 'done',
            ms: 40,
          },
        },
        { kind: 'text', round: 1, text: 'Found `order-1`.' },
      ],
      answer: 'Found `order-1`.',
      pending: false,
      startedAt: 0,
      finishedAt: 4000,
      stats: { input_tokens: 1200, output_tokens: 80, rounds: 2 },
    },
  ],
});

describe('prepareForDisk', () => {
  it('keeps the newest turn whole for scripts that read it right away', () => {
    const output = { ...bigOutput(), logs: bigOutput().logs.slice(0, 120) };
    expect(JSON.stringify(output).length).toBeGreaterThan(OUTPUT_CAP_RECENT);
    const state = prepareForDisk({ sessions: [session('new', 2, output)] });
    const step = state.sessions![0].turns[0].items[0] as { step: { output: unknown } };
    expect(step.step.output).toEqual(output);
  });

  it('caps big step outputs, harder for older sessions, with a marker', () => {
    const newer = session('new', 2, bigOutput());
    // A later turn makes the first one no longer the newest.
    newer.turns.push({ ...newer.turns[0], id: 'later' });
    const state = prepareForDisk({
      sessions: [newer, session('old', 1, bigOutput())],
    });
    const output = (s: AgentSession) =>
      (s.turns[0].items[0] as { step: { output: unknown } }).step.output;
    const recent = JSON.stringify(output(state.sessions![0]));
    const older = JSON.stringify(output(state.sessions![1]));
    expect(recent.length).toBeLessThanOrEqual(OUTPUT_CAP_RECENT);
    expect(older.length).toBeLessThanOrEqual(OUTPUT_CAP_OLDER);
    expect(recent).toContain('"_truncated":true');
    expect(recent).toContain('"total_count":5000');
  });

  it('keeps small outputs exactly and marks unfinished turns as interrupted', () => {
    const s = session('a', 1);
    s.turns[0] = { ...s.turns[0], pending: true, answer: undefined };
    s.turns[0].items[0] = {
      kind: 'step',
      step: { id: 'r', tool: 'query_logs', input: {}, status: 'running' },
    };
    const [disk] = prepareForDisk({ sessions: [s] }).sessions!;
    expect(disk.turns[0].pending).toBe(false);
    expect(disk.turns[0].error).toBe('Interrupted before the agent finished.');
    expect(disk.turns[0].items[0].kind === 'step' && disk.turns[0].items[0].step.status).toBe(
      'error'
    );
    const small = prepareForDisk({ sessions: [session('b', 1)] }).sessions![0];
    expect(small.turns[0].items[0]).toEqual(session('b', 1).turns[0].items[0]);
  });
});

describe('writeWithQuota', () => {
  it('drops the oldest sessions until the value fits', () => {
    const quota = new DOMException('full', 'QuotaExceededError');
    const written: string[] = [];
    const storage = {
      setItem: vi.fn((_name: string, value: string) => {
        if (value.includes('"id":"old"')) throw quota;
        written.push(value);
      }),
    };
    const dropped = writeWithQuota(storage, 'k', {
      state: { sessions: [session('new', 3), session('old', 1), session('mid', 2)] },
      version: 1,
    });
    expect(dropped).toBe(1);
    expect(written[0]).toContain('"id":"new"');
    expect(written[0]).toContain('"id":"mid"');
  });

  it('gives up quietly when storage is blocked', () => {
    const storage = {
      setItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(writeWithQuota(storage, 'k', { state: { sessions: [] }, version: 1 })).toBe(-1);
  });
});

describe('createAgentStorage', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('debounces writes to one per window and flushes on demand', () => {
    const setItem = vi.fn();
    const fake = { setItem, getItem: () => null, removeItem: vi.fn() } as unknown as Storage;
    const { storage, flush } = createAgentStorage(() => fake, 500);
    for (let i = 0; i < 50; i++) storage.setItem('k', { state: { panelWidth: i }, version: 1 });
    expect(setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(499);
    expect(setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(JSON.parse(setItem.mock.calls[0][1]).state.panelWidth).toBe(49);
    storage.setItem('k', { state: { panelWidth: 7 }, version: 1 });
    flush();
    expect(setItem).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1000);
    expect(setItem).toHaveBeenCalledTimes(2);
  });

  it('survives storage that throws on read', () => {
    const { storage } = createAgentStorage(() => {
      throw new Error('blocked');
    });
    expect(storage.getItem('k')).toBeNull();
  });
});

describe('sessionMarkdown', () => {
  it('exports questions, the trail, answers and stats', () => {
    const md = sessionMarkdown(session('a', 1), Date.UTC(2026, 10, 28));
    expect(md).toContain('# Session a');
    expect(md).toContain('> Find errors');
    expect(md).toContain('1. **Search logs**: 1 matching event (40 ms)');
    expect(md).toContain('`query=level:ERROR`');
    expect(md).toContain('### Answer\n\nFound `order-1`.');
    expect(md).toContain('_4.0 s, 1 action, 1,280 tokens, 2 model calls_');
    expect(exportFileName(session('a', 1))).toBe('session-a.md');
  });
});
