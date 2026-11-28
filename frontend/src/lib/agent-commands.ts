/**
 * Agent commands for the web UI.
 *
 * An MCP agent sends a `ui_command` (POST /ui/command); the server
 * broadcasts it on /live/events; AgentBridge hands it to applyAgentCommand
 * here, then acks with snapshotUIState. Every command maps onto an existing
 * store action -- the same ones the search bar, Fields panel, column picker
 * and workspace menu use -- so an agent drives the UI exactly like a user.
 *
 * Kept free of React so it can be unit-tested against the stores directly.
 */
import type { SidebarTabId } from '@/components/Home/SidebarPanel';

import {
  asBool,
  asPositiveNumber,
  closestNames,
  listNames,
  normalizeQuery,
  normalizeRelative,
  normalizeValue,
  parseTimeArg,
  RELATIVE_PRESET_VALUES,
  resolveNames,
} from '@/lib/agent-args';
import { getWorkspace } from '@/lib/api-client';
import { RELATIVE_DATE_PRESETS } from '@/lib/date-utils';
import { bleveFieldClause, isQueryableFieldName, tokenizeQuery } from '@/lib/query-clauses';
import { applyWorkspaceTimeToSearchState } from '@/lib/workspace-utils';
import { useAgentStore } from '@/stores/useAgentStore';
import { useColorRuleStore } from '@/stores/useColorRuleStore';
import { useFacetStore } from '@/stores/useFacetStore';
import { useLogResultStore } from '@/stores/useLogResultStore';
import { useSavedQueryDraftStore } from '@/stores/useSavedQueryDraftStore';
import { useSearchQueryParamsStore } from '@/stores/useSearchQueryParams';
import { SIDEBAR_PANELS, useSidebarStore } from '@/stores/useSidebarStore';
import { useSystemInfoStore } from '@/stores/useSystemInfoStore';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';

export interface AgentCommand {
  id: string;
  type: string;
  args?: Record<string, unknown>;
}

export interface AgentCommandContext {
  /** Current router pathname, e.g. "/" or "/import". */
  route: string;
  navigate: (route: string) => void;
}

export interface AgentCommandResult {
  warnings: string[];
  /** True when the command started a search the ack should wait for. */
  searched: boolean;
  /** Command-specific data included in the acknowledgement state. */
  details?: Record<string, unknown>;
  /** Ack with the full state (workspaces, color rules, options) instead of the compact one. */
  fullState?: boolean;
}

export interface AgentFilter {
  field: string;
  value: string;
  exclude: boolean;
}

export const AGENT_ROUTES = [
  '/',
  '/agent',
  '/import',
  '/settings/patterns',
  '/settings/storage',
  '/settings/watches',
  '/settings/mcp',
  '/settings/about',
];

/** Parse `+field:"value"` / `-field:"value"` / `+field:123`; null for anything else. */
export const parseFilterClause = (token: string): AgentFilter | null => {
  const quoted = /^([+-])([A-Za-z0-9_.]+):"((?:[^"\\]|\\.)*)"$/.exec(token);
  if (quoted) {
    return {
      field: quoted[2],
      value: quoted[3].replace(/\\(.)/g, '$1'),
      exclude: quoted[1] === '-',
    };
  }
  const numeric = /^([+-])([A-Za-z0-9_.]+):(\d+(?:\.\d+)?)$/.exec(token);
  if (numeric) return { field: numeric[2], value: numeric[3], exclude: numeric[1] === '-' };
  return null;
};

/** Split a query into facet-style filter clauses and the remaining free text. */
export const splitQuery = (query: string): { filters: AgentFilter[]; text: string } => {
  const filters: AgentFilter[] = [];
  const rest: string[] = [];
  for (const token of tokenizeQuery(query)) {
    const filter = parseFilterClause(token);
    if (filter) filters.push(filter);
    else rest.push(token);
  }
  return { filters, text: rest.join(' ') };
};

/** Idempotent add: drop the opposite-polarity twin, append the clause once. */
export const addFilterClause = (
  query: string,
  field: string,
  value: string,
  exclude: boolean
): string => {
  const target = bleveFieldClause(field, value, exclude ? '-' : '+');
  // Drop any existing clause on this field/value -- the opposite polarity,
  // or the quoted form a Fields-panel click wrote for the same value.
  const tokens = tokenizeQuery(query).filter((t) => {
    const f = parseFilterClause(t);
    return t === target || !f || f.field !== field || f.value !== value;
  });
  if (!tokens.includes(target)) tokens.push(target);
  return tokens.join(' ');
};

/**
 * Remove filter clauses. With a value, removes that field/value in either
 * polarity; without one, removes every clause on the field.
 */
export const removeFilterClauses = (query: string, field: string, value?: string): string =>
  tokenizeQuery(query)
    .filter((token) => {
      const f = parseFilterClause(token);
      if (!f || f.field !== field) return true;
      return value !== undefined && f.value !== value;
    })
    .join(' ');

const asString = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

const asStringList = (v: unknown, name: string): string[] => {
  if (typeof v === 'string') {
    return v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
    return (v as string[]).map((s) => s.trim()).filter(Boolean);
  }
  throw new Error(`${name} must be an array of strings or a comma-separated string`);
};

const requireString = (args: Record<string, unknown>, name: string): string => {
  const v = asString(args[name]);
  if (v === undefined || v.trim() === '') throw new Error(`${name} is required`);
  return v;
};

const runSearch = () => {
  const store = useSearchQueryParamsStore.getState();
  store.resetPagination();
  store.triggerSearch();
};

/** "closest: a, b" or "available: ..." for a name that matched nothing. */
const suggestion = (name: string, valid: string[]) => {
  const close = closestNames(name, valid);
  return close.length > 0 ? `closest: ${close.join(', ')}` : `available: ${listNames(valid)}`;
};

/**
 * Resolve column names against the current results' columns (case and
 * unique-prefix tolerant). Unknown or ambiguous names are dropped with a
 * warning naming the closest valid columns. Before the first search there is
 * nothing to check against, so names pass through.
 */
const resolveColumns = (
  columns: string[],
  warnings: string[],
  valid = useSearchQueryParamsStore.getState().availableColumns
): string[] => {
  if (valid.length === 0) return columns;
  const r = resolveNames(columns, valid, 'column', { substring: false, stem: false });
  warnings.push(...r.notes);
  for (const name of r.unknown) {
    warnings.push(`unknown column "${name}" was left out; ${suggestion(name, valid)}`);
  }
  for (const { name, candidates } of r.ambiguous) {
    warnings.push(
      `column "${name}" matches several columns (${listNames(candidates, 8)}); it was left out`
    );
  }
  return r.resolved;
};

/**
 * LogViewer refetches when columns are added (searches project rows to the
 * visible columns), so the ack should wait for that search.
 */
const columnsAdded = (before: string[]): boolean => {
  const s = useSearchQueryParamsStore.getState();
  return s.hasSearched && s.selectedColumns.some((c) => !before.includes(c));
};

const goHome = (ctx: AgentCommandContext) => {
  if (ctx.route !== '/' && ctx.route !== '/agent') ctx.navigate('/');
};

/** Apply one agent command. Throws with a user-readable message on bad args. */
export const applyAgentCommand = async (
  cmd: AgentCommand,
  ctx: AgentCommandContext
): Promise<AgentCommandResult> => {
  const args = cmd.args ?? {};
  const warnings: string[] = [];
  const store = useSearchQueryParamsStore.getState();
  // Commands that start a search run it unless the agent passes run:false
  // (to batch several changes and run once).
  const run = asBool(args.run, 'run', true);

  switch (cmd.type) {
    case 'get_state':
      return { warnings, searched: false, fullState: true };

    case 'list_workspaces': {
      await useWorkspaceStore.getState().refreshWorkspaces();
      const error = useWorkspaceStore.getState().error;
      if (error) throw new Error(error);
      return { warnings, searched: false, fullState: true };
    }

    case 'get_workspace': {
      const id = requireString(args, 'id');
      await useWorkspaceStore.getState().refreshWorkspaces();
      const error = useWorkspaceStore.getState().error;
      if (error) throw new Error(error);
      const { workspace } = await getWorkspace(id);
      const full = JSON.stringify(workspace);
      return {
        warnings,
        searched: false,
        details:
          full.length <= 8000
            ? { requested_workspace: workspace }
            : {
                requested_workspace: {
                  id: workspace.id,
                  name: workspace.name,
                  description: workspace.description,
                  truncated: true,
                },
              },
      };
    }

    case 'save_workspace': {
      const name = requireString(args, 'name').trim();
      const description = args.description === undefined ? '' : asString(args.description);
      if (description === undefined) throw new Error('description must be a string');
      const saved = await useWorkspaceStore.getState().saveCurrentWorkspace(name, description);
      return {
        warnings,
        searched: false,
        details: {
          saved_workspace: { id: saved.id, name: saved.name },
          active_workspace_id: useWorkspaceStore.getState().activeWorkspaceId,
        },
      };
    }

    case 'set_viewer_options': {
      if (args.timezone === undefined && args.column_locked === undefined)
        throw new Error('pass timezone and/or column_locked');
      const columnLocked =
        args.column_locked === undefined ? undefined : asBool(args.column_locked, 'column_locked');
      if (args.timezone !== undefined) {
        const timezone = requireString(args, 'timezone');
        try {
          new Intl.DateTimeFormat('en', { timeZone: timezone });
        } catch {
          throw new Error(`invalid timezone ${timezone}`);
        }
        store.setTimeZone(timezone);
      }
      if (columnLocked !== undefined) {
        store.setColumnLocked(columnLocked);
      }
      return {
        warnings,
        searched: false,
        details: {
          timezone: useSearchQueryParamsStore.getState().timeZone,
          column_locked: useSearchQueryParamsStore.getState().isColumnLocked,
        },
      };
    }

    case 'navigate': {
      const route = requireString(args, 'route');
      if (!AGENT_ROUTES.includes(route)) {
        throw new Error(`unknown route ${route}; one of ${AGENT_ROUTES.join(', ')}`);
      }
      if (route === '/agent') {
        // The agent is a dock beside the log view, not a page of its own.
        useAgentStore.getState().setPanelOpen(true);
        ctx.navigate('/');
      } else {
        ctx.navigate(route);
      }
      return { warnings, searched: false };
    }

    case 'run_search':
      goHome(ctx);
      runSearch();
      return { warnings, searched: true };

    case 'set_query': {
      const raw = asString(args.query);
      if (raw === undefined) throw new Error('query is required (use "" to clear)');
      const { query, notes } = normalizeQuery(raw, { fields: store.availableColumns });
      warnings.push(...notes);
      goHome(ctx);
      store.setSearchQuery(query);
      if (run) runSearch();
      return { warnings, searched: run };
    }

    case 'add_filter': {
      let field = requireString(args, 'field').trim();
      if (args.value === undefined || args.value === null) throw new Error('value is required');
      const exclude = asBool(args.exclude, 'exclude', false);
      const { value, note } = normalizeValue(String(args.value));
      if (note) warnings.push(note);
      const available = store.availableColumns;
      if (available.length > 0 && !available.includes(field)) {
        const r = resolveNames([field], available, 'field', { substring: false, stem: false });
        if (r.resolved.length === 1 && isQueryableFieldName(r.resolved[0])) {
          warnings.push(...r.notes);
          field = r.resolved[0];
        } else {
          warnings.push(
            `field ${field} is not in the current results' columns; the filter may match nothing; ${suggestion(field, available)}`
          );
        }
      }
      if (!isQueryableFieldName(field)) {
        throw new Error(
          `field ${field} cannot be filtered; names may only use letters, digits, _ and .`
        );
      }
      goHome(ctx);
      store.setSearchQuery(addFilterClause(store.searchQuery, field, value, exclude));
      if (run) runSearch();
      return { warnings, searched: run };
    }

    case 'remove_filter': {
      let field = requireString(args, 'field').trim();
      const value =
        args.value === undefined || args.value === null
          ? undefined
          : normalizeValue(String(args.value)).value;
      const active = splitQuery(store.searchQuery).filters.map((f) => f.field);
      if (!active.includes(field)) {
        const match = active.find((f) => f.toLowerCase() === field.toLowerCase());
        if (match) {
          warnings.push(`read field "${field}" as "${match}"`);
          field = match;
        }
      }
      const next = removeFilterClauses(store.searchQuery, field, value);
      if (next === tokenizeQuery(store.searchQuery).join(' ')) {
        warnings.push(
          `no filter on ${field}${value !== undefined ? `="${value}"` : ''} was active`
        );
      }
      goHome(ctx);
      store.setSearchQuery(next);
      if (run) runSearch();
      return { warnings, searched: run };
    }

    case 'clear_filters': {
      goHome(ctx);
      // keep_text keeps the free-text part of the query and drops only
      // field filters; the default clears the whole query.
      const next = asBool(args.keep_text, 'keep_text', false)
        ? splitQuery(store.searchQuery).text
        : '';
      store.setSearchQuery(next);
      if (run) runSearch();
      return { warnings, searched: run };
    }

    case 'set_time': {
      goHome(ctx);
      const relative = asString(args.relative)?.trim();
      if (relative) {
        const rel = normalizeRelative(relative);
        if (!rel) {
          throw new Error(
            `unknown relative range ${relative}; use one of ${RELATIVE_PRESET_VALUES.join(', ')}, or a span like 2h, 90m, 3d`
          );
        }
        if (rel.note) warnings.push(rel.note);
        if (args.start !== undefined || args.end !== undefined) {
          warnings.push(
            'both relative and start/end were given; used relative and ignored start/end'
          );
        }
        useSearchQueryParamsStore.setState(
          applyWorkspaceTimeToSearchState(
            rel.kind === 'preset'
              ? { mode: 'relative', relative: rel.value }
              : {
                  mode: 'relative',
                  relative: 'custom',
                  custom_relative_count: rel.count,
                  custom_relative_unit: rel.unit,
                },
            store
          )
        );
      } else {
        if (args.start === undefined || args.end === undefined) {
          throw new Error('pass relative, or both start and end');
        }
        const startArg = parseTimeArg(args.start, 'start');
        const endArg = parseTimeArg(args.end, 'end', { end: true });
        for (const n of [startArg.note, endArg.note]) if (n) warnings.push(n);
        const start = startArg.date;
        const end = endArg.date;
        if (start.getTime() > end.getTime()) throw new Error('start is after end');
        useSearchQueryParamsStore.setState(
          applyWorkspaceTimeToSearchState(
            { mode: 'absolute', start: start.toISOString(), end: end.toISOString() },
            store
          )
        );
      }
      if (run) runSearch();
      return { warnings, searched: run };
    }

    case 'set_sources': {
      let sources = asStringList(args.sources ?? [], 'sources');
      // A source the agent just imported is not in the cached source list
      // yet, and the sidebar drops selected names it does not know. Refresh
      // the list first so the new source stays selected.
      const info = useSystemInfoStore.getState();
      const cached = info.systemInfo?.storage_info?.source_names;
      if (cached && sources.some((s) => !cached.includes(s))) {
        await info.refreshSystemInfo(true).catch(() => undefined);
      }
      // An empty list means "all sources", as ui_set_sources documents. An
      // initialized empty selection would instead query no source at all.
      const known = useSystemInfoStore.getState().systemInfo?.storage_info?.source_names ?? [];
      if (cached && known.length > 0) {
        // Match "payments" to "payments.jsonl", "API.log" to "api.log". An
        // unknown or ambiguous name fails the command instead of selecting a
        // source that does not exist (an empty table).
        const r = resolveNames(sources, known, 'source');
        const problems = [
          ...r.unknown.map((n) => `unknown source "${n}"`),
          ...r.ambiguous.map((a) => `source "${a.name}" matches ${listNames(a.candidates, 8)}`),
        ];
        if (problems.length > 0) {
          throw new Error(`${problems.join('; ')}; available sources: ${listNames(known, 40)}`);
        }
        warnings.push(...r.notes);
        sources = r.resolved;
      } else if (sources.length > 0) {
        warnings.push('the source list is not loaded yet, so source names were not checked');
      }
      goHome(ctx);
      store.setSources(sources.length > 0 ? sources : [...known]);
      store.setSourcesInitialized(sources.length > 0 || known.length > 0);
      if (run) runSearch();
      return { warnings, searched: run };
    }

    case 'set_columns': {
      const requested = asStringList(args.columns, 'columns');
      const columns = resolveColumns(requested, warnings);
      if (requested.length > 0 && columns.length === 0) {
        // Clearing the selection because of a typo would hide the user's columns.
        throw new Error(
          `no column matched (${warnings.join('; ')}); the column selection was not changed`
        );
      }
      const before = store.selectedColumns;
      goHome(ctx);
      store.setSelectedColumns(columns);
      return { warnings, searched: columnsAdded(before) };
    }

    case 'show_columns': {
      const columns = resolveColumns(asStringList(args.columns, 'columns'), warnings);
      const current = store.selectedColumns;
      goHome(ctx);
      store.setSelectedColumns([...current, ...columns.filter((c) => !current.includes(c))]);
      return { warnings, searched: columnsAdded(current) };
    }

    case 'hide_columns': {
      const shown = [...new Set([...store.selectedColumns, ...store.mandatoryColumns])];
      const columns = asStringList(args.columns, 'columns').map((c) => {
        if (shown.includes(c)) return c;
        const match = shown.find((s) => s.toLowerCase() === c.toLowerCase());
        if (match) warnings.push(`read column "${c}" as "${match}"`);
        return match ?? c;
      });
      const mandatory = columns.filter((c) => store.mandatoryColumns.includes(c));
      if (mandatory.length > 0)
        warnings.push(`cannot hide mandatory columns: ${mandatory.join(', ')}`);
      const notShown = columns.filter(
        (c) => !store.selectedColumns.includes(c) && !mandatory.includes(c)
      );
      if (notShown.length > 0) warnings.push(`columns not shown: ${notShown.join(', ')}`);
      goHome(ctx);
      store.setSelectedColumns(store.selectedColumns.filter((c) => !columns.includes(c)));
      return { warnings, searched: false };
    }

    case 'set_column_widths': {
      const widths = args.widths;
      if (!widths || typeof widths !== 'object' || Array.isArray(widths)) {
        throw new Error('widths must be an object of column -> pixels');
      }
      const next = { ...store.columnWidths };
      for (const [col, w] of Object.entries(widths as Record<string, unknown>)) {
        next[col] = asPositiveNumber(w, `width for ${col}`);
      }
      goHome(ctx);
      store.setColumnWidths(next);
      return { warnings, searched: false, details: { column_widths: next } };
    }

    case 'set_sort': {
      let field = asString(args.field)?.trim() || store.sortBy;
      const order = (asString(args.order)?.trim().toLowerCase() || store.sortOrder) as string;
      const available = store.availableColumns;
      if (field !== store.sortBy && available.length > 0 && !available.includes(field)) {
        const r = resolveNames([field], available, 'field', { substring: false, stem: false });
        if (r.resolved.length !== 1) {
          throw new Error(`cannot sort by unknown field ${field}; ${suggestion(field, available)}`);
        }
        warnings.push(...r.notes);
        field = r.resolved[0];
      }
      if (order !== 'asc' && order !== 'desc') throw new Error('order must be asc or desc');
      goHome(ctx);
      // LogViewer refetches when sortBy/sortOrder/currentPage change.
      useSearchQueryParamsStore.setState({ sortBy: field, sortOrder: order, currentPage: 1 });
      return { warnings, searched: true };
    }

    case 'set_page': {
      const updates: { currentPage?: number; pageSize?: number } = {};
      if (args.page !== undefined) {
        const page = Number(args.page);
        if (!Number.isInteger(page) || page < 1) throw new Error('page must be an integer >= 1');
        updates.currentPage = page;
      }
      if (args.page_size !== undefined) {
        const size = Number(args.page_size);
        if (!Number.isInteger(size) || size < 1 || size > 10000) {
          throw new Error('page_size must be an integer between 1 and 10000');
        }
        updates.pageSize = size;
        if (updates.currentPage === undefined) updates.currentPage = 1;
      }
      if (Object.keys(updates).length === 0) throw new Error('pass page and/or page_size');
      goHome(ctx);
      useSearchQueryParamsStore.setState(updates);
      return { warnings, searched: true };
    }

    case 'set_fields_panel':
    case 'set_sidebar': {
      const open = asBool(args.open, 'open');
      const panel = (
        cmd.type === 'set_fields_panel' ? 'fields' : asString(args.panel)
      ) as SidebarTabId;
      if (!SIDEBAR_PANELS.includes(panel)) {
        throw new Error(`panel must be one of ${SIDEBAR_PANELS.join(', ')}`);
      }
      goHome(ctx);
      // Home owns the sidebar; it applies the request (on mount too, after
      // goHome) and clears it. Wait for that so the ack reports the result.
      useSidebarStore.getState().request(panel, open);
      if (!(await waitForSidebar(panel, open)))
        warnings.push('the log view did not apply the sidebar change yet');
      return {
        warnings,
        searched: false,
        details: {
          sidebar: useSidebarStore.getState().current,
          fields_panel_open: useFacetStore.getState().panelOpen,
        },
      };
    }

    case 'open_workspace': {
      const id = requireString(args, 'id');
      goHome(ctx);
      // loadWorkspace fetches, applies (which runs the search) and marks it
      // active, the same as picking it in the workspace menu.
      await useWorkspaceStore.getState().loadWorkspace(id);
      return {
        warnings,
        searched: true,
        details: { active_workspace_id: useWorkspaceStore.getState().activeWorkspaceId },
      };
    }

    default:
      throw new Error(`unknown ui command ${cmd.type}`);
  }
};

const PREVIEW_ROWS_FULL = 5;
const PREVIEW_ROWS_COMPACT = 3;
const PREVIEW_CELL_CHARS = 160;
const AVAILABLE_COLUMNS_COMPACT = 30;
const AVAILABLE_COLUMNS_FULL = 300;

const boundedItems = <T>(items: T[], maxItems: number, maxChars: number) => {
  const selected: T[] = [];
  let chars = 0;
  for (const item of items) {
    const length = JSON.stringify(item).length;
    if (selected.length >= maxItems || chars + length > maxChars) break;
    selected.push(item);
    chars += length;
  }
  return { items: selected, total: items.length, truncated: selected.length < items.length };
};

/** Clip a preview cell so one long message cannot flood the ack. */
export const clipCell = (value: unknown, max = PREVIEW_CELL_CHARS): unknown => {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return value;
  if (text.length <= max) return value;
  return `${text.slice(0, max - 1)}… [clipped, ${text.length} chars]`;
};

/** How the wait for a command's search ended. */
export type SearchOutcome = 'finished' | 'not_started' | 'timeout';

/** What the table shows right now, in a form a small model can read at a glance. */
export interface VisibleSummary {
  /** Total matching rows; null when no search has run or the search failed. */
  rows_total: number | null;
  rows_on_page: number;
  empty: boolean;
  error?: string;
  still_loading: boolean;
}

export const visibleSummary = (outcome?: SearchOutcome): VisibleSummary => {
  const s = useSearchQueryParamsStore.getState();
  const results = useLogResultStore.getState();
  const error = results.error || undefined;
  const stillLoading = results.isLoading || outcome === 'timeout';
  const rowsOnPage = error ? 0 : (results.logData?.logs?.length ?? 0);
  const rowsTotal = error || !s.hasSearched ? null : s.resultCount;
  return {
    rows_total: rowsTotal,
    rows_on_page: rowsOnPage,
    empty: !error && !stillLoading && s.hasSearched && rowsTotal === 0,
    ...(error ? { error } : {}),
    still_loading: stillLoading,
  };
};

/** Plain-language warnings about what the search left on screen. */
export const visibleWarnings = (visible: VisibleSummary, query: string): string[] => {
  if (visible.error) return [];
  if (visible.still_loading) {
    return ['the search is still running; counts may be stale. Call ui_get_state to check'];
  }
  if (visible.empty) {
    const { filters } = splitQuery(query);
    if (filters.length > 0) {
      return [
        'the filter matched 0 rows; values are matched exactly, so check the spelling and case with facet_logs',
      ];
    }
    return ['the search matched 0 rows'];
  }
  return [];
};

const timeState = (s: ReturnType<typeof useSearchQueryParamsStore.getState>) => ({
  is_relative: s.isRelative,
  relative: s.isRelative
    ? s.relativeValue === 'custom'
      ? `last ${s.customRelativeCount} ${s.customRelativeUnit}`
      : s.relativeValue
    : undefined,
  start: new Date(s.UTCTimeSinceMs).toISOString(),
  end: new Date(s.UTCTimeToMs).toISOString(),
  timezone: s.timeZone,
});

const previewRows = (count: number, clip: boolean) => {
  const s = useSearchQueryParamsStore.getState();
  const results = useLogResultStore.getState();
  // The first rows as the table shows them (selected columns only), so the
  // agent can confirm what is on screen without a second query.
  return (results.logData?.logs ?? []).slice(0, count).map((row) => {
    const out: Record<string, unknown> = {};
    for (const col of s.selectedColumns) {
      if (row[col] !== undefined) out[col] = clip ? clipCell(row[col]) : row[col];
    }
    return out;
  });
};

/**
 * The compact state every ui_* ack carries: what is on screen and nothing
 * else. Workspaces, color rules, drafts, options and the full column list
 * are in the full state (ui_get_state, ui_list_workspaces).
 */
export const compactUIState = (
  route: string,
  details: Record<string, unknown> = {},
  outcome?: SearchOutcome
) => {
  const s = useSearchQueryParamsStore.getState();
  const results = useLogResultStore.getState();
  const { filters, text } = splitQuery(s.searchQuery);
  return {
    visible: visibleSummary(outcome),
    route,
    query: s.searchQuery,
    filters,
    free_text: text,
    sources: s.sources,
    time: timeState(s),
    columns: {
      selected: s.selectedColumns,
      available: s.availableColumns.slice(0, AVAILABLE_COLUMNS_COMPACT),
      available_count: s.availableColumns.length,
    },
    sort: { field: s.sortBy, order: s.sortOrder },
    page: s.currentPage,
    page_size: s.pageSize,
    result_count: s.resultCount,
    is_loading: results.isLoading,
    search_error: results.error,
    has_searched: s.hasSearched,
    preview_rows: previewRows(PREVIEW_ROWS_COMPACT, true),
    ...details,
  };
};

/** The full UI state (ui_get_state): the compact view plus workspaces, styling and options. */
export const snapshotUIState = (
  route: string,
  details: Record<string, unknown> = {},
  outcome?: SearchOutcome
) => {
  const s = useSearchQueryParamsStore.getState();
  const facets = useFacetStore.getState();
  const results = useLogResultStore.getState();
  const workspaces = boundedItems(
    useWorkspaceStore.getState().workspaces.map((w) => ({
      id: w.id,
      name: w.name.slice(0, 120),
      description: w.description?.slice(0, 160),
      query: w.query?.slice(0, 120),
      sources: w.sources?.slice(0, 8),
      sources_truncated: (w.sources?.length ?? 0) > 8,
      time: w.time,
      favorite: !!w.favorite,
      updated_at: w.updated_at,
    })),
    100,
    4096
  );
  const colorRules = boundedItems(useColorRuleStore.getState().colorRules, 50, 3072);
  const savedQueryDrafts = boundedItems(useSavedQueryDraftStore.getState().savedQueries, 50, 3072);
  const { filters, text } = splitQuery(s.searchQuery);
  return {
    visible: visibleSummary(outcome),
    route,
    query: s.searchQuery,
    filters,
    free_text: text,
    sources: s.sources,
    time: timeState(s),
    columns: {
      selected: s.selectedColumns,
      available: s.availableColumns.slice(0, AVAILABLE_COLUMNS_FULL),
      available_count: s.availableColumns.length,
      mandatory: s.mandatoryColumns,
      widths: s.columnWidths,
      locked: s.isColumnLocked,
    },
    sort: { field: s.sortBy, order: s.sortOrder },
    page: s.currentPage,
    page_size: s.pageSize,
    result_count: s.resultCount,
    is_loading: results.isLoading,
    search_error: results.error,
    preview_rows: previewRows(PREVIEW_ROWS_FULL, true),
    has_searched: s.hasSearched,
    fields_panel_open: facets.panelOpen,
    // Only meaningful on the log view, where the sidebar lives.
    sidebar: route === '/' ? useSidebarStore.getState().current : null,
    active_workspace_id: useWorkspaceStore.getState().activeWorkspaceId,
    color_rules: colorRules.items,
    color_rules_truncated: colorRules.truncated,
    saved_query_drafts: savedQueryDrafts.items,
    saved_query_drafts_truncated: savedQueryDrafts.truncated,
    workspaces,
    available_options: {
      relative_time_presets: RELATIVE_DATE_PRESETS.map((p) => p.value),
      sidebar_panels: SIDEBAR_PANELS,
      column_modes: ['set', 'show', 'hide'],
      sort_orders: ['asc', 'desc'],
      page: { min: 1, page_size_min: 1, page_size_max: 10000 },
    },
    workspace_format: {
      saved_fields: [
        'query',
        'sources',
        'time',
        'sort',
        'columns',
        'column_widths',
        'color_rules',
        'saved_queries',
      ],
      viewer_preferences_not_saved: ['timezone', 'column_locked', 'page', 'sidebar'],
    },
    ...details,
  };
};

export interface AgentAck {
  id: string;
  ok: boolean;
  error?: string;
  warnings?: string[];
  state: Record<string, unknown>;
}

/**
 * Build the acknowledgement for a command that applied. A command that ran a
 * search reports what became visible; a failed search is not a success.
 */
export const buildAck = (
  cmd: AgentCommand,
  result: AgentCommandResult,
  route: string,
  outcome?: SearchOutcome
): AgentAck => {
  const full = result.fullState || asBool(cmd.args?.verbose, 'verbose', false);
  const state = full
    ? snapshotUIState(route, result.details, outcome)
    : compactUIState(route, result.details, outcome);
  const warnings = [...result.warnings];
  const visible = state.visible;
  if (result.searched) {
    if (visible.error && outcome === 'finished') {
      return {
        id: cmd.id,
        ok: false,
        error: `the search failed: ${visible.error}. The change was applied; fix the query and try again`,
        warnings: warnings.length > 0 ? warnings : undefined,
        state,
      };
    }
    const notes = visible.error
      ? [`the table still shows an error from an earlier search: ${visible.error}`]
      : visibleWarnings(visible, state.query);
    if (outcome === 'not_started') {
      notes.push('no new search started; the counts may describe the previous search');
    }
    warnings.unshift(...notes);
  }
  return { id: cmd.id, ok: true, warnings: warnings.length > 0 ? warnings : undefined, state };
};

/** The acknowledgement for a command that was rejected. */
export const buildErrorAck = (cmd: AgentCommand, error: unknown, route: string): AgentAck => ({
  id: cmd.id,
  ok: false,
  error: error instanceof Error ? error.message : String(error),
  state: compactUIState(route),
});

/**
 * Resolve true once Home shows the requested sidebar state, false after
 * timeoutMs. Closing is satisfied by any closed state (closing a panel
 * that isn't shown is a no-op).
 */
export const waitForSidebar = (
  panel: SidebarTabId,
  open: boolean,
  timeoutMs = 3000
): Promise<boolean> =>
  new Promise((resolve) => {
    const applied = () => {
      const { pending, current } = useSidebarStore.getState();
      if (pending !== null) return false;
      return open
        ? current.open && current.panel === panel
        : !(current.open && current.panel === panel);
    };
    if (applied()) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      unsubscribe();
      resolve(false);
    }, timeoutMs);
    const unsubscribe = useSidebarStore.subscribe(() => {
      if (applied()) {
        clearTimeout(timer);
        unsubscribe();
        resolve(true);
      }
    });
  });

/**
 * Resolve once a search started by a command has finished, so the ack's
 * result_count and columns describe the new results. Waits up to startMs for
 * loading to begin (LogViewer fetches on the next render), then up to
 * finishMs for it to end. Never rejects; it says how the wait ended:
 * finished, not_started (no search began; counts may describe the previous
 * search) or timeout (still running).
 */
export const waitForSearch = (startMs = 400, finishMs = 4000): Promise<SearchOutcome> =>
  new Promise((resolve) => {
    let started = useLogResultStore.getState().isLoading;
    let done = false;
    const finish = (outcome: SearchOutcome) => {
      if (done) return;
      done = true;
      unsubscribe();
      clearTimeout(startTimer);
      clearTimeout(finishTimer);
      resolve(outcome);
    };
    const unsubscribe = useLogResultStore.subscribe((state) => {
      if (state.isLoading) started = true;
      else if (started) finish('finished');
    });
    const startTimer = setTimeout(() => {
      if (!started) finish('not_started');
    }, startMs);
    const finishTimer = setTimeout(() => finish('timeout'), startMs + finishMs);
  });
