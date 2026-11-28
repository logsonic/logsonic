import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addFilterClause,
  applyAgentCommand,
  buildAck,
  buildErrorAck,
  clipCell,
  compactUIState,
  removeFilterClauses,
  snapshotUIState,
  splitQuery,
  visibleSummary,
  waitForSearch,
} from '@/lib/agent-commands';
import { createWorkspace, getWorkspace, listWorkspaces } from '@/lib/api-client';
import { useAgentStore } from '@/stores/useAgentStore';
import { useColorRuleStore } from '@/stores/useColorRuleStore';
import { useFacetStore } from '@/stores/useFacetStore';
import { useLogResultStore } from '@/stores/useLogResultStore';
import { useSavedQueryDraftStore } from '@/stores/useSavedQueryDraftStore';
import { useSearchQueryParamsStore } from '@/stores/useSearchQueryParams';
import { useSidebarStore } from '@/stores/useSidebarStore';
import { useSystemInfoStore } from '@/stores/useSystemInfoStore';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';

vi.mock('@/lib/api-client', () => ({
  getWorkspace: vi.fn(),
  listWorkspaces: vi.fn(),
  createWorkspace: vi.fn(),
}));

const ctx = (route = '/') => {
  const c = { route, navigate: vi.fn((r: string) => (c.route = r)) };
  return c;
};

const run = (type: string, args: Record<string, unknown> = {}, c = ctx()) =>
  applyAgentCommand({ id: 'x', type, args }, c);

beforeEach(() => {
  useSearchQueryParamsStore.getState().resetStore();
  useSearchQueryParamsStore.setState({
    availableColumns: ['timestamp', 'level', 'message', 'status'],
    selectedColumns: ['timestamp', 'message'],
  });
  useFacetStore.setState({ panelOpen: false });
  useLogResultStore.getState().reset();
  useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null });
  useColorRuleStore.getState().setRules([]);
  useSavedQueryDraftStore.getState().setAll([]);
  vi.mocked(listWorkspaces).mockReset();
  vi.mocked(getWorkspace).mockReset();
  vi.mocked(createWorkspace).mockReset();
});

describe('query clause helpers', () => {
  it('adds a filter idempotently and flips polarity', () => {
    let q = addFilterClause('error', 'level', 'warn', false);
    expect(q).toBe('error +level:"warn"');
    expect(addFilterClause(q, 'level', 'warn', false)).toBe(q);
    q = addFilterClause(q, 'level', 'warn', true);
    expect(q).toBe('error -level:"warn"');
  });

  it('keeps numeric values unquoted so numeric fields match', () => {
    const q = addFilterClause('+status:"404"', 'status', '404', false);
    expect(q).toBe('+status:404');
    expect(addFilterClause(q, 'status', '404', true)).toBe('-status:404');
    expect(splitQuery('-bytes:12.5').filters).toEqual([
      { field: 'bytes', value: '12.5', exclude: true },
    ]);
    expect(removeFilterClauses('+status:404 x', 'status', '404')).toBe('x');
  });

  it('removes one value or every clause on a field', () => {
    const q = '+level:"a" -level:"b" +status:"500" timeout';
    expect(removeFilterClauses(q, 'level', 'b')).toBe('+level:"a" +status:"500" timeout');
    expect(removeFilterClauses(q, 'level')).toBe('+status:"500" timeout');
  });

  it('splits filters from free text, unescaping values', () => {
    expect(splitQuery('timeout +msg:"say \\"hi\\"" -host:"a b"')).toEqual({
      filters: [
        { field: 'msg', value: 'say "hi"', exclude: false },
        { field: 'host', value: 'a b', exclude: true },
      ],
      text: 'timeout',
    });
  });
});

describe('applyAgentCommand', () => {
  it('add_filter updates the query, runs a search and goes home', async () => {
    const c = ctx('/import');
    const nonce = useSearchQueryParamsStore.getState().searchNonce;
    const res = await run('add_filter', { field: 'level', value: 'error' }, c);
    const s = useSearchQueryParamsStore.getState();
    expect(s.searchQuery).toBe('+level:"error"');
    expect(s.searchNonce).toBe(nonce + 1);
    expect(res.searched).toBe(true);
    expect(c.navigate).toHaveBeenCalledWith('/');
  });

  it('keeps Agent mode open while changing the log query and filters', async () => {
    const c = ctx('/agent');
    const nonce = useSearchQueryParamsStore.getState().searchNonce;
    await run('set_query', { query: 'timeout', run: false }, c);
    await run('add_filter', { field: 'level', value: 'error' }, c);
    expect(c.navigate).not.toHaveBeenCalled();
    expect(c.route).toBe('/agent');
    expect(useSearchQueryParamsStore.getState().searchQuery).toBe('timeout +level:"error"');
    expect(useSearchQueryParamsStore.getState().searchNonce).toBe(nonce + 1);
    expect(snapshotUIState(c.route).route).toBe('/agent');
  });

  it('preserves the actual Agent hash through time, source, and filter URL writes', async () => {
    const previousUrl = window.location.href;
    try {
      window.history.replaceState(null, '', '#/agent');
      const c = ctx('/agent');
      await run('set_time', { relative: 'last-7-days' }, c);
      expect(window.location.hash).toBe('#/agent');
      await run('set_sources', { sources: ['payments'] }, c);
      expect(window.location.hash).toBe('#/agent');
      await run('add_filter', { field: 'level', value: 'error' }, c);
      expect(window.location.hash).toBe('#/agent');
      expect(useSearchQueryParamsStore.getState().sources).toEqual(['payments']);
      expect(useSearchQueryParamsStore.getState().searchQuery).toBe('+level:"error"');
      expect(c.navigate).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, '', previousUrl);
    }
  });

  it('add_filter warns about a field absent from the results', async () => {
    const res = await run('add_filter', { field: 'nope', value: '1' });
    expect(res.warnings[0]).toMatch(/nope/);
  });

  it('add_filter with run:false does not search', async () => {
    const nonce = useSearchQueryParamsStore.getState().searchNonce;
    const res = await run('add_filter', { field: 'level', value: 'x', run: false });
    expect(useSearchQueryParamsStore.getState().searchNonce).toBe(nonce);
    expect(res.searched).toBe(false);
  });

  it('rejects unfilterable field names', async () => {
    await expect(run('add_filter', { field: 'a b', value: '1' })).rejects.toThrow(
      /cannot be filtered/
    );
  });

  it('clear_filters keeps free text when asked', async () => {
    useSearchQueryParamsStore.setState({ searchQuery: 'timeout +level:"error"' });
    await run('clear_filters', { keep_text: true });
    expect(useSearchQueryParamsStore.getState().searchQuery).toBe('timeout');
    await run('clear_filters');
    expect(useSearchQueryParamsStore.getState().searchQuery).toBe('');
  });

  it('set/show/hide columns keep mandatory columns and leave out unknowns', async () => {
    let res = await run('set_columns', { columns: ['level', 'bogus'] });
    expect(useSearchQueryParamsStore.getState().selectedColumns).toEqual(['timestamp', 'level']);
    expect(res.warnings[0]).toMatch(/unknown column "bogus" was left out/);

    // Only unknown names: fail and keep the current selection.
    await expect(run('set_columns', { columns: ['mesage'] })).rejects.toThrow(
      /no column matched.*selection was not changed/
    );
    expect(useSearchQueryParamsStore.getState().selectedColumns).toEqual(['timestamp', 'level']);

    await run('show_columns', { columns: 'status,level' });
    expect(useSearchQueryParamsStore.getState().selectedColumns).toEqual([
      'timestamp',
      'level',
      'status',
    ]);

    res = await run('hide_columns', { columns: ['timestamp', 'bogus'] });
    expect(useSearchQueryParamsStore.getState().selectedColumns).toEqual([
      'timestamp',
      'level',
      'status',
    ]);
    expect(res.warnings[0]).toMatch(/mandatory/);
  });

  it('adding columns to an existing result waits for the refetch', async () => {
    useSearchQueryParamsStore.setState({ hasSearched: true });
    expect((await run('show_columns', { columns: ['status'] })).searched).toBe(true);
    expect((await run('hide_columns', { columns: ['status'] })).searched).toBe(false);
  });

  it('set_time accepts relative presets and absolute ranges', async () => {
    await run('set_time', { relative: 'last-7-days' });
    let s = useSearchQueryParamsStore.getState();
    expect(s.isRelative).toBe(true);
    expect(s.relativeValue).toBe('last-7-days');

    await run('set_time', { start: '2025-01-01T00:00:00Z', end: 1735776000000 });
    s = useSearchQueryParamsStore.getState();
    expect(s.isRelative).toBe(false);
    expect(s.UTCTimeSinceMs).toBe(Date.parse('2025-01-01T00:00:00Z'));
    expect(s.UTCTimeToMs).toBe(1735776000000);

    await expect(run('set_time', { relative: 'last-eon' })).rejects.toThrow(/unknown relative/);
    await expect(run('set_time', { start: 'x', end: 'y' })).rejects.toThrow(/valid/);
  });

  it('set_sources with an empty list returns to all sources, not none', async () => {
    await run('set_sources', { sources: ['nginx'] });
    expect(useSearchQueryParamsStore.getState().sourcesInitialized).toBe(true);
    useSystemInfoStore.setState({
      systemInfo: { storage_info: { source_names: ['nginx', 'app'] } },
    });
    await run('set_sources', { sources: [] });
    const state = useSearchQueryParamsStore.getState();
    expect(state.sources).toEqual(['nginx', 'app']);
    expect(state.sourcesInitialized).toBe(true);
    useSystemInfoStore.setState({ systemInfo: null });
  });

  it('set_sources refreshes the source list for a just-imported source', async () => {
    useSystemInfoStore.setState({
      systemInfo: { storage_info: { source_names: ['nginx'] } },
    });
    const refresh = vi.fn(async () => {
      useSystemInfoStore.setState({
        systemInfo: { storage_info: { source_names: ['nginx', 'Apache_2k.log'] } },
      });
    });
    const original = useSystemInfoStore.getState().refreshSystemInfo;
    useSystemInfoStore.setState({ refreshSystemInfo: refresh });
    try {
      await expect(run('set_sources', { sources: ['Apache_2k.log', 'missing'] })).rejects.toThrow(
        /unknown source "missing"; available sources: nginx, Apache_2k.log/
      );
      expect(refresh).toHaveBeenCalledWith(true);
      const res = await run('set_sources', { sources: ['Apache_2k.log'] });
      expect(useSearchQueryParamsStore.getState().sources).toEqual(['Apache_2k.log']);
      expect(res.warnings).toEqual([]);

      refresh.mockClear();
      await run('set_sources', { sources: ['nginx'] });
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      useSystemInfoStore.setState({ systemInfo: null, refreshSystemInfo: original });
    }
  });

  it('set_sort, set_page, set_sources, set_fields_panel', async () => {
    await run('set_sort', { field: 'status', order: 'asc' });
    await run('set_page', { page: 3, page_size: 50 });
    await run('set_sources', { sources: ['nginx'] });
    // Play Home: apply the sidebar request as soon as it is made.
    const unsub = useSidebarStore.subscribe((st) => {
      const req = st.pending;
      if (req) {
        st.clearPending();
        useFacetStore.getState().setPanelOpen(req.panel === 'fields' && req.open);
        st.setCurrent(req.panel, req.open);
      }
    });
    await run('set_sidebar', { panel: 'sources', open: true });
    expect(useSidebarStore.getState().current).toEqual({ panel: 'sources', open: true });
    await run('set_fields_panel', { open: true });
    expect(useSidebarStore.getState().current).toEqual({ panel: 'fields', open: true });
    await expect(run('set_sidebar', { panel: 'nope', open: true })).rejects.toThrow(
      /panel must be/
    );
    unsub();
    const s = useSearchQueryParamsStore.getState();
    expect([s.sortBy, s.sortOrder]).toEqual(['status', 'asc']);
    expect([s.currentPage, s.pageSize]).toEqual([1, 50]);
    expect(s.sources).toEqual(['nginx']);
    expect(useFacetStore.getState().panelOpen).toBe(true);
    await expect(run('set_sort', { order: 'up' })).rejects.toThrow(/asc or desc/);
  });

  it('navigate validates the route', async () => {
    const c = ctx();
    await run('navigate', { route: '/import' }, c);
    expect(c.navigate).toHaveBeenCalledWith('/import');
    // The agent is a dock on the log view: /agent opens it there.
    useAgentStore.setState({ panelOpen: false });
    await run('navigate', { route: '/agent' }, c);
    expect(c.navigate).toHaveBeenLastCalledWith('/');
    expect(useAgentStore.getState().panelOpen).toBe(true);
    await expect(run('navigate', { route: '/nope' })).rejects.toThrow(/unknown route/);
  });

  it('rejects unknown commands', async () => {
    await expect(run('explode')).rejects.toThrow(/unknown ui command/);
  });
});

describe('snapshotUIState', () => {
  it('reports filters, columns and preview rows from the selected columns', () => {
    useSearchQueryParamsStore.setState({ searchQuery: 'oops +level:"error"', resultCount: 7 });
    useLogResultStore.setState({
      logData: { logs: [{ timestamp: 't', message: 'm', hidden: 'h' }] } as never,
    });
    const snap = snapshotUIState('/');
    expect(snap.filters).toEqual([{ field: 'level', value: 'error', exclude: false }]);
    expect(snap.free_text).toBe('oops');
    expect(snap.result_count).toBe(7);
    expect(snap.columns.selected).toEqual(['timestamp', 'message']);
    expect(snap.preview_rows).toEqual([{ timestamp: 't', message: 'm' }]);
  });

  it('exposes viewer preferences, current styling, drafts, and available options', () => {
    useSearchQueryParamsStore.setState({
      timeZone: 'Europe/Zurich',
      isColumnLocked: true,
      columnWidths: { message: 420 },
    });
    useColorRuleStore
      .getState()
      .setRules([
        { id: 'rule', field: 'level', operator: 'eq', value: 'error', color: 'red', enabled: true },
      ]);
    const snap = snapshotUIState('/');
    expect(snap.columns.widths).toEqual({ message: 420 });
    expect(snap.columns.locked).toBe(true);
    expect(snap.time.timezone).toBe('Europe/Zurich');
    expect(snap.color_rules).toHaveLength(1);
    expect(snap.available_options.relative_time_presets).toContain('last-7-days');
    expect(snap.available_options.sidebar_panels).toContain('styling');
    expect(snap.workspace_format.viewer_preferences_not_saved).toContain('timezone');
  });

  it('limits workspace summaries and reports truncation', () => {
    useWorkspaceStore.setState({
      workspaces: Array.from({ length: 101 }, (_, i) => ({
        id: String(i),
        name: `Workspace ${i}`,
        time: { mode: 'relative', relative: 'last-24-hours' },
        visualization: { type: 'logs' },
      })),
    });
    const snap = snapshotUIState('/');
    expect(snap.workspaces.items.length).toBeLessThanOrEqual(100);
    expect(snap.workspaces.items.length).toBeGreaterThan(0);
    expect(snap.workspaces.truncated).toBe(true);
  });

  it('bounds workspace descriptions and styling metadata in the state response', () => {
    useWorkspaceStore.setState({
      workspaces: Array.from({ length: 100 }, (_, i) => ({
        id: String(i),
        name: `Workspace ${i}`,
        description: 'x'.repeat(1000),
        time: { mode: 'relative', relative: 'last-24-hours' },
        visualization: { type: 'logs' },
      })),
    });
    useColorRuleStore.getState().setRules(
      Array.from({ length: 100 }, (_, i) => ({
        id: String(i),
        field: 'message',
        operator: 'contains',
        value: 'x'.repeat(500),
        color: 'red',
        enabled: true,
      }))
    );
    const snap = snapshotUIState('/');
    expect(JSON.stringify(snap.workspaces).length).toBeLessThan(9000);
    expect(snap.workspaces.truncated).toBe(true);
    expect(snap.color_rules_truncated).toBe(true);
  });
});

describe('workspace and viewer commands', () => {
  it('validates timezone and changes viewer-only preferences', async () => {
    await expect(run('set_viewer_options', { timezone: 'Invalid/Zone' })).rejects.toThrow(
      /timezone/
    );
    await run('set_viewer_options', { timezone: 'Europe/Zurich', column_locked: true });
    expect(useSearchQueryParamsStore.getState().timeZone).toBe('Europe/Zurich');
    expect(useSearchQueryParamsStore.getState().isColumnLocked).toBe(true);
  });

  it('refreshes the workspace list and returns a requested workspace without loading it', async () => {
    const workspace = {
      id: 'w1',
      name: 'Saved',
      query: 'level:error',
      time: { mode: 'relative' as const, relative: 'last-7-days' },
      visualization: { type: 'logs' as const },
    };
    vi.mocked(listWorkspaces).mockResolvedValue({ status: 'ok', workspaces: [workspace] });
    vi.mocked(getWorkspace).mockResolvedValue({ status: 'ok', workspace });
    await run('list_workspaces');
    expect(snapshotUIState('/').workspaces.items[0].name).toBe('Saved');
    const result = await run('get_workspace', { id: 'w1' });
    expect(getWorkspace).toHaveBeenCalledWith('w1');
    expect(result.details?.requested_workspace).toEqual(workspace);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBeNull();
  });

  it('saves the entire current view and returns the new workspace identity', async () => {
    useSearchQueryParamsStore.setState({
      searchQuery: 'error',
      sources: ['api'],
      sortBy: 'level',
      selectedColumns: ['timestamp', 'level'],
      columnWidths: { level: 180 },
    });
    useColorRuleStore
      .getState()
      .setRules([
        { id: 'r1', field: 'level', operator: 'eq', value: 'error', color: 'red', enabled: true },
      ]);
    useSavedQueryDraftStore
      .getState()
      .setAll([{ id: 'q1', name: 'Errors', query: 'error', created_at: '2026-01-01T00:00:00Z' }]);
    vi.mocked(createWorkspace).mockImplementation(async (workspace) => ({
      status: 'ok',
      workspace: { ...workspace, id: 'new' },
    }));
    const result = await run('save_workspace', { name: ' Errors ', description: 'For review' });
    expect(result.details?.saved_workspace).toEqual({ id: 'new', name: 'Errors' });
    const submitted = vi.mocked(createWorkspace).mock.calls[0][0];
    expect(submitted).toMatchObject({
      query: 'error',
      sources: ['api'],
      sort_by: 'level',
      columns: ['timestamp', 'level'],
      column_widths: { level: 180 },
      color_rules: [{ id: 'r1' }],
      saved_queries: [{ id: 'q1' }],
    });
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe('new');
  });
});

describe('lenient arguments', () => {
  const withSources = async (names: string[], fn: () => Promise<void>) => {
    useSystemInfoStore.setState({ systemInfo: { storage_info: { source_names: names } } });
    try {
      await fn();
    } finally {
      useSystemInfoStore.setState({ systemInfo: null });
    }
  };

  it('reads booleans sent as strings', async () => {
    const nonce = useSearchQueryParamsStore.getState().searchNonce;
    const res = await run('add_filter', {
      field: 'level',
      value: 'error',
      exclude: 'true',
      run: 'false',
    });
    expect(useSearchQueryParamsStore.getState().searchQuery).toBe('-level:"error"');
    expect(useSearchQueryParamsStore.getState().searchNonce).toBe(nonce);
    expect(res.searched).toBe(false);
    useSearchQueryParamsStore.setState({ searchQuery: 'timeout +level:"error"' });
    await run('clear_filters', { keep_text: 'yes' });
    expect(useSearchQueryParamsStore.getState().searchQuery).toBe('timeout');
    await run('set_viewer_options', { column_locked: 'true' });
    expect(useSearchQueryParamsStore.getState().isColumnLocked).toBe(true);
    await expect(
      run('add_filter', { field: 'level', value: 'x', exclude: 'sometimes' })
    ).rejects.toThrow(/exclude must be true or false/);
  });

  it('closes the sidebar for open:"false" and reports the sidebar in details', async () => {
    const unsub = useSidebarStore.subscribe((st) => {
      if (st.pending) {
        const req = st.pending;
        st.clearPending();
        st.setCurrent(req.panel, req.open);
      }
    });
    try {
      const res = await run('set_sidebar', { panel: 'sources', open: 'false' });
      expect(useSidebarStore.getState().current.open).toBe(false);
      expect(res.details?.sidebar).toEqual(useSidebarStore.getState().current);
      await expect(run('set_sidebar', { panel: 'sources' })).rejects.toThrow(/open is required/);
    } finally {
      unsub();
    }
  });

  it('accepts numeric strings for widths and pages', async () => {
    await run('set_column_widths', { widths: { message: '600', level: '120px' } });
    expect(useSearchQueryParamsStore.getState().columnWidths).toMatchObject({
      message: 600,
      level: 120,
    });
    await run('set_page', { page: '2', page_size: '50' });
    expect(useSearchQueryParamsStore.getState().pageSize).toBe(50);
  });

  it('resolves a source by stem and case, and says so', async () => {
    await withSources(['payments.jsonl', 'gateway.jsonl'], async () => {
      const res = await run('set_sources', { sources: ['Payments'] });
      expect(useSearchQueryParamsStore.getState().sources).toEqual(['payments.jsonl']);
      expect(res.warnings).toEqual(['read source "Payments" as "payments.jsonl"']);
    });
  });

  it('fails an ambiguous or unknown source and lists the available ones', async () => {
    await withSources(['payments.jsonl', 'gateway.jsonl'], async () => {
      useSearchQueryParamsStore.setState({ sources: ['gateway.jsonl'] });
      await expect(run('set_sources', { sources: 'jsonl' })).rejects.toThrow(
        /source "jsonl" matches payments.jsonl, gateway.jsonl; available sources: payments.jsonl, gateway.jsonl/
      );
      await expect(run('set_sources', { sources: ['billing'] })).rejects.toThrow(
        /unknown source "billing"/
      );
      // Nothing was applied.
      expect(useSearchQueryParamsStore.getState().sources).toEqual(['gateway.jsonl']);
    });
  });

  it('passes source names through with a warning when no source list is known', async () => {
    useSystemInfoStore.setState({ systemInfo: null });
    const res = await run('set_sources', { sources: ['payments'] });
    expect(useSearchQueryParamsStore.getState().sources).toEqual(['payments']);
    expect(res.warnings[0]).toMatch(/not checked/);
  });

  it('reads relative time spellings and absolute times without a zone', async () => {
    let res = await run('set_time', { relative: 'last hour' });
    expect(useSearchQueryParamsStore.getState().relativeValue).toBe('last-60-minutes');
    expect(res.warnings[0]).toMatch(/as last-60-minutes/);

    res = await run('set_time', { relative: '2h', start: 'x' });
    let s = useSearchQueryParamsStore.getState();
    expect([s.relativeValue, s.customRelativeCount, s.customRelativeUnit]).toEqual([
      'custom',
      2,
      'hours',
    ]);
    expect(res.warnings[1]).toMatch(/ignored start\/end/);
    expect(snapshotUIState('/').time.relative).toBe('last 2 hours');

    res = await run('set_time', { start: '2026-10-28 10:00', end: '2026-10-28' });
    s = useSearchQueryParamsStore.getState();
    expect(s.UTCTimeSinceMs).toBe(Date.parse('2026-10-28T10:00:00Z'));
    expect(s.UTCTimeToMs).toBe(Date.parse('2026-10-28T23:59:59.999Z'));
    expect(res.warnings.join(' ')).toMatch(/assumed UTC/);
  });

  it('normalises a quoted query with single-quoted values', async () => {
    const res = await run('set_query', { query: '"level:\'ERROR\'"\n' });
    expect(useSearchQueryParamsStore.getState().searchQuery).toBe('level:"ERROR"');
    expect(res.warnings).toEqual([
      'removed line breaks from the query',
      'removed the quotes around the whole query',
      'changed single-quoted values to double quotes',
    ]);
  });

  it('resolves filter fields and columns case-insensitively and suggests close names', async () => {
    let res = await run('add_filter', { field: 'Level', value: "'ERROR'" });
    expect(useSearchQueryParamsStore.getState().searchQuery).toBe('+level:"ERROR"');
    expect(res.warnings).toContain('read field "Level" as "level"');
    res = await run('add_filter', { field: 'stat', value: '500' });
    expect(res.warnings).toContain('read field "stat" as "status"');
    res = await run('add_filter', { field: 'stauts', value: '1', run: false });
    expect(res.warnings.join(' ')).toMatch(/may match nothing; closest: status/);
    await run('remove_filter', { field: 'stauts' });
    res = await run('set_columns', { columns: ['Message', 'mesage'] });
    expect(useSearchQueryParamsStore.getState().selectedColumns).toEqual(['timestamp', 'message']);
    expect(res.warnings.join(' ')).toMatch(
      /unknown column "mesage" was left out; closest: message/
    );
    res = await run('remove_filter', { field: 'LEVEL' });
    expect(useSearchQueryParamsStore.getState().searchQuery).toBe('+status:500');
  });

  it('rejects sorting by an unknown field with suggestions', async () => {
    await expect(run('set_sort', { field: 'stauts' })).rejects.toThrow(
      /cannot sort by unknown field stauts; closest: status/
    );
    await run('set_sort', { field: 'Status', order: 'ASC' });
    const s = useSearchQueryParamsStore.getState();
    expect([s.sortBy, s.sortOrder]).toEqual(['status', 'asc']);
  });
});

describe('compact acknowledgements', () => {
  it('leaves out workspaces, styling and options, clips cells and caps columns', () => {
    useSearchQueryParamsStore.setState({
      availableColumns: Array.from({ length: 40 }, (_, i) => `c${i}`),
      selectedColumns: ['timestamp', 'message'],
      resultCount: 9,
      hasSearched: true,
    });
    useLogResultStore.setState({
      logData: {
        logs: Array.from({ length: 6 }, () => ({ timestamp: 't', message: 'x'.repeat(500) })),
      } as never,
    });
    const snap = compactUIState('/');
    expect(Object.keys(snap)[0]).toBe('visible');
    expect(snap).not.toHaveProperty('workspaces');
    expect(snap).not.toHaveProperty('color_rules');
    expect(snap).not.toHaveProperty('available_options');
    expect(snap).not.toHaveProperty('workspace_format');
    expect(snap.columns.available).toHaveLength(30);
    expect(snap.columns.available_count).toBe(40);
    expect(snap.preview_rows).toHaveLength(3);
    expect(String(snap.preview_rows[0].message).length).toBeLessThan(200);
    expect(snap.result_count).toBe(9);
    expect(snap.visible).toEqual({
      rows_total: 9,
      rows_on_page: 6,
      empty: false,
      still_loading: false,
    });
  });

  it('clips long strings and objects only', () => {
    expect(clipCell(42)).toBe(42);
    expect(clipCell('short')).toBe('short');
    expect(clipCell('y'.repeat(300))).toMatch(/\[clipped, 300 chars\]$/);
    expect(clipCell({ a: 'z'.repeat(300) })).toMatch(/clipped/);
  });

  it('acks a failed search as an error, not a success', () => {
    useSearchQueryParamsStore.setState({ hasSearched: true, resultCount: 12 });
    useLogResultStore.setState({ error: 'parse error near level:', logData: null });
    const ack = buildAck(
      { id: 'c1', type: 'set_query', args: { query: 'level:' } },
      { warnings: [], searched: true },
      '/',
      'finished'
    );
    expect(ack.ok).toBe(false);
    expect(ack.error).toMatch(/^the search failed: parse error near level:/);
    expect(ack.state.visible).toMatchObject({ rows_total: null, error: 'parse error near level:' });
  });

  it('does not fail a command whose search never ran because of an older error', () => {
    useSearchQueryParamsStore.setState({ hasSearched: true });
    useLogResultStore.setState({ error: 'old parse error' });
    const ack = buildAck(
      { id: 's', type: 'set_sort' },
      { warnings: [], searched: true },
      '/',
      'not_started'
    );
    expect(ack.ok).toBe(true);
    expect(ack.warnings?.[0]).toBe(
      'the table still shows an error from an earlier search: old parse error'
    );
  });

  it('confirms widths and viewer options in the compact ack', async () => {
    let res = await run('set_column_widths', { widths: { message: 500 } });
    expect(res.details?.column_widths).toMatchObject({ message: 500 });
    res = await run('set_viewer_options', { timezone: 'Europe/Zurich' });
    expect(res.details).toMatchObject({ timezone: 'Europe/Zurich', column_locked: false });
  });

  it('warns about 0 rows, a running search and a search that never started', () => {
    useSearchQueryParamsStore.setState({
      hasSearched: true,
      resultCount: 0,
      searchQuery: '+level:"x"',
    });
    const cmd = { id: 'c', type: 'add_filter' };
    let ack = buildAck(cmd, { warnings: ['note'], searched: true }, '/', 'finished');
    expect(ack.ok).toBe(true);
    expect(ack.warnings?.[0]).toMatch(/^the filter matched 0 rows/);
    expect(ack.warnings?.[1]).toBe('note');
    expect(ack.state.visible).toMatchObject({ empty: true, rows_total: 0 });

    ack = buildAck(cmd, { warnings: [], searched: true }, '/', 'timeout');
    expect(ack.warnings?.[0]).toMatch(/still running; counts may be stale/);
    expect(ack.state.visible).toMatchObject({ still_loading: true, empty: false });

    useSearchQueryParamsStore.setState({ resultCount: 4 });
    ack = buildAck(cmd, { warnings: [], searched: true }, '/', 'not_started');
    expect(ack.warnings).toEqual([
      'no new search started; the counts may describe the previous search',
    ]);

    ack = buildAck({ id: 'g', type: 'get_state' }, { warnings: [], searched: false }, '/');
    expect(ack.warnings).toBeUndefined();
  });

  it('returns the full state for get_state, list_workspaces and verbose:true', async () => {
    const full = buildAck({ id: 'g', type: 'get_state' }, await run('get_state'), '/');
    expect(full.state).toHaveProperty('workspaces');
    expect(full.state).toHaveProperty('available_options');
    const verbose = buildAck(
      { id: 'v', type: 'set_page', args: { verbose: 'true' } },
      { warnings: [], searched: false },
      '/'
    );
    expect(verbose.state).toHaveProperty('color_rules');
    const compact = buildAck({ id: 'p', type: 'set_page' }, { warnings: [], searched: false }, '/');
    expect(compact.state).not.toHaveProperty('workspaces');
  });

  it('acks a rejected command with the message and the compact state', () => {
    const ack = buildErrorAck({ id: 'e', type: 'set_time' }, new Error('bad'), '/');
    expect(ack).toMatchObject({ id: 'e', ok: false, error: 'bad' });
    expect(ack.state).toHaveProperty('visible');
  });

  it('reports no rows before the first search', () => {
    expect(visibleSummary()).toEqual({
      rows_total: null,
      rows_on_page: 0,
      empty: false,
      still_loading: false,
    });
  });
});

describe('waitForSearch', () => {
  it('says whether the search finished, never started or timed out', async () => {
    vi.useFakeTimers();
    try {
      let p = waitForSearch(400, 1000);
      useLogResultStore.getState().setLoading(true);
      useLogResultStore.getState().setLoading(false);
      await expect(p).resolves.toBe('finished');

      p = waitForSearch(400, 1000);
      vi.advanceTimersByTime(401);
      await expect(p).resolves.toBe('not_started');

      p = waitForSearch(400, 1000);
      useLogResultStore.getState().setLoading(true);
      vi.advanceTimersByTime(1401);
      await expect(p).resolves.toBe('timeout');
      useLogResultStore.getState().setLoading(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
