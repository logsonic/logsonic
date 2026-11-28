import { beforeEach, describe, expect, it, vi } from 'vitest';

import { handleAgentCommand, waitForCommandSearch } from '@/lib/agent-relay';
import { useLogResultStore } from '@/stores/useLogResultStore';
import { useSearchQueryParamsStore } from '@/stores/useSearchQueryParams';

vi.mock('@/lib/api-client', () => ({
  getWorkspace: vi.fn(),
  listWorkspaces: vi.fn(),
  createWorkspace: vi.fn(),
}));

vi.mock('@/hooks/useSearchLogs', () => ({
  waitForSearchMetadata: () => Promise.resolve(),
}));

const ctx = () => ({ route: '/', navigate: vi.fn() });

beforeEach(() => {
  useSearchQueryParamsStore.getState().resetStore();
  useLogResultStore.getState().reset();
});

describe('waitForCommandSearch', () => {
  it('does not wait at all once the deadline has passed', async () => {
    await expect(waitForCommandSearch(Date.now() - 1)).resolves.toBe('timeout');
  });

  it('reports a search that finished in time', async () => {
    const p = waitForCommandSearch(Date.now() + 8000);
    useLogResultStore.getState().setLoading(true);
    useLogResultStore.getState().setLoading(false);
    await expect(p).resolves.toBe('finished');
  });
});

describe('handleAgentCommand', () => {
  it('acks a search error as a failure that says the change was applied', async () => {
    const pending = handleAgentCommand(
      { id: 'c1', type: 'set_query', args: { query: 'level:' } },
      ctx(),
      Date.now() + 8000,
      () => '/'
    );
    for (let i = 0; i < 5; i++) await Promise.resolve();
    useLogResultStore.getState().setLoading(true);
    useLogResultStore.getState().setError('syntax error');
    useLogResultStore.getState().setLoading(false);
    const ack = await pending;
    expect(ack.ok).toBe(false);
    expect(ack.error).toMatch(/the search failed: syntax error\. The change was applied/);
    expect(useSearchQueryParamsStore.getState().searchQuery).toBe('level:');
  });

  it('acks bad arguments with the reason', async () => {
    const ack = await handleAgentCommand(
      { id: 'c2', type: 'set_time', args: { relative: 'last eon' } },
      ctx(),
      Date.now() + 8000,
      () => '/'
    );
    expect(ack).toMatchObject({ id: 'c2', ok: false });
    expect(ack.error).toMatch(/unknown relative range last eon/);
  });

  it('acks a command without a search compactly', async () => {
    const ack = await handleAgentCommand(
      { id: 'c3', type: 'set_column_widths', args: { widths: { message: 400 } } },
      ctx(),
      Date.now() + 8000,
      () => '/'
    );
    expect(ack.ok).toBe(true);
    expect(ack.state).not.toHaveProperty('workspaces');
  });

  it('acks an error instead of hanging when the command outlives its deadline', async () => {
    vi.useFakeTimers();
    try {
      const { getWorkspace } = await import('@/lib/api-client');
      (getWorkspace as ReturnType<typeof vi.fn>).mockReturnValue(new Promise(() => undefined));
      const pending = handleAgentCommand(
        { id: 'c4', type: 'open_workspace', args: { name: 'w' } },
        ctx(),
        Date.now() + 1000,
        () => '/'
      );
      await vi.advanceTimersByTimeAsync(1100);
      const ack = await pending;
      expect(ack).toMatchObject({ id: 'c4', ok: false });
    } finally {
      vi.useRealTimers();
    }
  });
});
