import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentStep } from '@/stores/useAgentStore';

import { applyStepView, stepView } from '@/lib/agent-view';
import { useLogResultStore } from '@/stores/useLogResultStore';
import { useSearchQueryParamsStore } from '@/stores/useSearchQueryParams';
import { useSystemInfoStore } from '@/stores/useSystemInfoStore';

vi.mock('@/lib/api-client', () => ({
  getWorkspace: vi.fn(),
  listWorkspaces: vi.fn(),
  createWorkspace: vi.fn(),
}));

const step = (over: Partial<AgentStep>): AgentStep => ({
  id: 'x',
  tool: 'ui_show_view',
  input: {},
  status: 'done',
  ...over,
});

const ackState = {
  visible: { rows_total: 4, rows_on_page: 4, empty: false, still_loading: false },
  query: 'timeout +level:"error"',
  sources: ['payments.jsonl'],
  time: {
    is_relative: false,
    start: '2026-10-28T10:00:00.000Z',
    end: '2026-10-28T11:00:00.000Z',
  },
  columns: { selected: ['timestamp', 'level', 'message'] },
  sort: { field: 'timestamp', order: 'desc' },
  result_count: 4,
};

describe('stepView for UI steps', () => {
  it('restores the whole view a ui_* step left, from its ack state', () => {
    const view = stepView(
      step({
        tool: 'ui_add_filter',
        input: { field: 'level', value: 'error' },
        output: { status: 'applied', state: ackState },
      })
    );
    expect(view).toEqual({
      query: 'timeout +level:"error"',
      sources: ['payments.jsonl'],
      start: '2026-10-28T10:00:00.000Z',
      end: '2026-10-28T11:00:00.000Z',
      columns: ['timestamp', 'level', 'message'],
      sort: { field: 'timestamp', order: 'desc' },
    });
  });

  it('keeps a relative preset, and uses the window for a custom range', () => {
    const relative = {
      ...ackState,
      time: { ...ackState.time, is_relative: true, relative: 'last-7-days' },
    };
    expect(stepView(step({ output: { state: relative } }))?.relative).toBe('last-7-days');
    const custom = {
      ...ackState,
      time: { ...ackState.time, is_relative: true, relative: 'last 2 hours' },
    };
    const view = stepView(step({ output: { state: custom } }));
    expect(view?.relative).toBeUndefined();
    expect(view?.start).toBe('2026-10-28T10:00:00.000Z');
  });

  it('falls back to ui_show_view input, adding filters to the query', () => {
    const view = stepView(
      step({
        input: {
          query: 'timeout',
          sources: ['a.log'],
          relative_time: 'last-24-hours',
          filters: [
            { field: 'level', value: 'error' },
            { field: 'host', value: 'db1', exclude: true },
          ],
          columns: ['timestamp', 'message'],
        },
      })
    );
    expect(view).toEqual({
      query: 'timeout +level:"error" -host:"db1"',
      sources: ['a.log'],
      relative: 'last-24-hours',
      columns: ['timestamp', 'message'],
    });
  });

  it('has nothing to restore for empty, partial or failed UI steps', () => {
    expect(stepView(step({}))).toBeNull();
    expect(stepView(step({ tool: 'ui_set_query', input: { query: 'x' } }))).toBeNull();
    expect(stepView(step({ status: 'error', output: { state: ackState } }))).toBeNull();
    expect(stepView(step({ tool: 'ui_get_state', output: { state: ackState } }))).toBeNull();
  });
});

describe('applyStepView', () => {
  const ctx = () => ({ route: '/', navigate: vi.fn() });

  beforeEach(() => {
    useSearchQueryParamsStore.getState().resetStore();
    useLogResultStore.getState().reset();
    useSystemInfoStore.setState({
      systemInfo: { storage_info: { source_names: ['payments.jsonl', 'gateway.jsonl'] } },
    });
  });

  it('applies the view and reports what became visible', async () => {
    const wait = vi.fn(async () => {
      useSearchQueryParamsStore.setState({
        hasSearched: true,
        resultCount: 0,
        availableColumns: ['timestamp', 'level', 'message'],
      });
      return 'finished' as const;
    });
    const outcome = await applyStepView(
      {
        query: '+level:"error"',
        sources: ['payments'],
        relative: 'last-7-days',
        columns: ['timestamp', 'Level', 'bogus'],
        sort: { order: 'asc' },
      },
      ctx(),
      { waitForSearch: wait }
    );
    const s = useSearchQueryParamsStore.getState();
    expect(s.sources).toEqual(['payments.jsonl']);
    expect(s.relativeValue).toBe('last-7-days');
    expect(s.searchQuery).toBe('+level:"error"');
    expect(s.sortOrder).toBe('asc');
    expect(s.selectedColumns).toEqual(['timestamp', 'level']);
    expect(outcome).toMatchObject({
      rows_total: 0,
      empty: true,
      still_loading: false,
      search: 'finished',
    });
    expect(outcome.warnings).toContain('read source "payments" as "payments.jsonl"');
    expect(outcome.warnings.join(' ')).toMatch(/unknown column "bogus"/);
  });

  it('reports a failed search', async () => {
    const outcome = await applyStepView({ query: 'level:', sources: [] }, ctx(), {
      waitForSearch: async () => {
        useLogResultStore.getState().setError('bad query');
        return 'finished';
      },
    });
    expect(outcome).toMatchObject({ error: 'bad query', rows_total: null, empty: false });
  });
});
