import type { AgentStep } from '@/stores/useAgentStore';

import {
  addFilterClause,
  applyAgentCommand,
  visibleSummary,
  waitForSearch,
  type AgentCommandContext,
  type SearchOutcome,
  type VisibleSummary,
} from '@/lib/agent-commands';

/** The log-table view a tool step looked at, when it can be shown. */
export type StepView = {
  query: string;
  sources: string[];
  start?: string;
  end?: string;
  /** A relative range ("last-24-hours"), used when there is no start/end. */
  relative?: string;
  /** Columns to show after the search (ui_* steps). */
  columns?: string[];
  sort?: { field?: string; order?: string };
};

/** What applyStepView left on screen. */
export type StepViewOutcome = VisibleSummary & {
  /** Notes from the commands (interpreted names, unknown columns). */
  warnings: string[];
  /** How the wait ended: not_started or timeout mean the counts may be stale. */
  search: SearchOutcome;
};

const str = (input: Record<string, unknown>, key: string) =>
  typeof input[key] === 'string' ? (input[key] as string).trim() : '';

const sourceList = (value: string) =>
  value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const validTime = (value: string) =>
  value && !Number.isNaN(Date.parse(value)) ? value : undefined;

const stringArray = (value: unknown): string[] | undefined => {
  if (typeof value === 'string') return sourceList(value);
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
    return (value as string[]).map((v) => v.trim()).filter(Boolean);
  }
  return undefined;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

const SEARCH_TOOLS = new Set([
  'query_logs',
  'analyze_logs',
  'facet_logs',
  'log_histogram',
  'log_context',
  'compare_windows',
  'log_patterns',
  'save_view',
]);

/**
 * UI tools whose acknowledgement describes a log-table view worth restoring.
 * Their view is read from the ack state (the whole view after the change),
 * not from the input, which for ui_add_filter and friends is only a delta.
 */
const UI_VIEW_TOOLS = new Set([
  'ui_show_view',
  'ui_set_query',
  'ui_set_time',
  'ui_set_sources',
  'ui_add_filter',
  'ui_remove_filter',
  'ui_clear_filters',
  'ui_set_columns',
  'ui_set_sort',
  'ui_run_search',
  'ui_open_workspace',
]);

/** Imported source names from an ingest step's output. */
const importedSources = (output: unknown): string[] => {
  if (!output || typeof output !== 'object') return [];
  const value = output as Record<string, unknown>;
  const names: string[] = [];
  const collect = (entry: unknown) => {
    if (
      entry &&
      typeof entry === 'object' &&
      typeof (entry as { source?: unknown }).source === 'string'
    ) {
      names.push((entry as { source: string }).source);
    }
  };
  collect(value);
  collect(value.import);
  if (Array.isArray(value.imports)) value.imports.forEach(collect);
  return names;
};

/** The view a UI command's ack reports (output.state), or null without one. */
const viewFromState = (output: unknown): StepView | null => {
  if (!isRecord(output)) return null;
  const state = output.state;
  if (!isRecord(state) || typeof state.query !== 'string') return null;
  const view: StepView = {
    query: state.query,
    sources: stringArray(state.sources) ?? [],
  };
  const time = isRecord(state.time) ? state.time : {};
  const relative = typeof time.relative === 'string' ? time.relative : '';
  if (time.is_relative === true && relative && !relative.startsWith('last ')) {
    view.relative = relative;
  } else {
    const start = validTime(typeof time.start === 'string' ? time.start : '');
    const end = validTime(typeof time.end === 'string' ? time.end : '');
    if (start && end) {
      view.start = start;
      view.end = end;
    }
  }
  const columns = isRecord(state.columns) ? stringArray(state.columns.selected) : undefined;
  if (columns && columns.length > 0) view.columns = columns;
  if (isRecord(state.sort)) {
    const field = typeof state.sort.field === 'string' ? state.sort.field : undefined;
    const order = typeof state.sort.order === 'string' ? state.sort.order : undefined;
    if (field || order) view.sort = { field, order };
  }
  return view;
};

/** ui_show_view's own arguments, for when the ack state is not available. */
const viewFromShowViewInput = (input: Record<string, unknown>): StepView | null => {
  let query = str(input, 'query');
  const filters = Array.isArray(input.filters)
    ? input.filters
    : isRecord(input.filters)
      ? [input.filters]
      : [];
  for (const f of filters) {
    if (isRecord(f) && typeof f.field === 'string' && f.value !== undefined && f.value !== null) {
      const exclude = f.exclude === true || f.exclude === 'true';
      query = addFilterClause(query, f.field, String(f.value), exclude);
    }
  }
  const view: StepView = { query, sources: stringArray(input.sources) ?? [] };
  const start = validTime(str(input, 'start_date'));
  const end = validTime(str(input, 'end_date'));
  if (start && end) {
    view.start = start;
    view.end = end;
  } else if (str(input, 'relative_time')) {
    view.relative = str(input, 'relative_time');
  }
  const columns = stringArray(input.columns);
  if (columns && columns.length > 0) view.columns = columns;
  const field = str(input, 'sort_by');
  const order = str(input, 'sort_order');
  if (field || order) view.sort = { field: field || undefined, order: order || undefined };
  const meaningful =
    view.query ||
    view.sources.length > 0 ||
    view.start ||
    view.relative ||
    view.columns ||
    view.sort;
  return meaningful ? view : null;
};

export const stepView = (step: AgentStep): StepView | null => {
  if (step.status !== 'done') return null;
  const input = step.input || {};
  if (step.tool.startsWith('ingest_')) {
    const sources = importedSources(step.output);
    return sources.length ? { query: '', sources } : null;
  }
  if (UI_VIEW_TOOLS.has(step.tool)) {
    const fromState = viewFromState(step.output);
    if (fromState) return fromState;
    return step.tool === 'ui_show_view' ? viewFromShowViewInput(input) : null;
  }
  if (!SEARCH_TOOLS.has(step.tool)) return null;
  const view: StepView = {
    query: str(input, 'query'),
    sources: sourceList(str(input, 'source')),
    start: validTime(str(input, 'start_time')),
    end: validTime(str(input, 'end_time')),
  };
  if (step.tool === 'compare_windows') {
    view.start = validTime(str(input, 'incident_start'));
    view.end = validTime(str(input, 'incident_end'));
  }
  if (step.tool === 'log_context') {
    const at = Date.parse(str(input, 'timestamp'));
    if (Number.isNaN(at)) return null;
    const before = Number(input.before_seconds) || 60;
    const after = Number(input.after_seconds) || 60;
    view.start = new Date(at - before * 1000).toISOString();
    view.end = new Date(at + after * 1000).toISOString();
  }
  return view;
};

export interface ApplyStepViewOptions {
  /** Wait for the search to finish; defaults to waitForSearch (bounded, ~4.4 s). */
  waitForSearch?: () => Promise<SearchOutcome>;
}

/**
 * Apply a step's view to the log table through the same commands the agent
 * uses, then report what became visible (rows, an error, or still loading)
 * so the caller can say "0 rows" instead of a plain "In table".
 */
export const applyStepView = async (
  view: StepView,
  ctx: AgentCommandContext,
  opts: ApplyStepViewOptions = {}
): Promise<StepViewOutcome> => {
  const wait = opts.waitForSearch ?? (() => waitForSearch());
  const warnings: string[] = [];
  const apply = async (type: string, args: Record<string, unknown>) => {
    const result = await applyAgentCommand({ id: `view-${type}`, type, args }, ctx);
    warnings.push(...result.warnings);
    return result;
  };
  await apply('set_sources', { sources: view.sources, run: false });
  if (view.start && view.end) {
    await apply('set_time', { start: view.start, end: view.end, run: false });
  } else if (view.relative) {
    await apply('set_time', { relative: view.relative, run: false });
  }
  if (view.sort && (view.sort.field || view.sort.order)) {
    const sort: Record<string, unknown> = {};
    if (view.sort.field) sort.field = view.sort.field;
    if (view.sort.order) sort.order = view.sort.order;
    await apply('set_sort', sort).catch((e: unknown) => {
      warnings.push(e instanceof Error ? e.message : String(e));
    });
  }
  await apply('set_query', { query: view.query });
  let outcome = await wait();
  // Columns last, once the search knows which columns exist.
  if (view.columns && view.columns.length > 0) {
    const result = await apply('set_columns', { columns: view.columns });
    if (result.searched) outcome = await wait();
  }
  return { ...visibleSummary(outcome), warnings, search: outcome };
};
