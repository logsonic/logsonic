import type { AgentStep, AgentTurn } from '@/stores/useAgentStore';

import { parseOutput } from '@/lib/agent-results';
import { stepView, type StepView } from '@/lib/agent-view';
import { bleveFieldClause, escapeQueryValue, isQueryableFieldName } from '@/lib/query-clauses';

/**
 * Evidence links: inline code in an answer that names something the turn's
 * tools actually saw (a trace id, an IP, field:value, a source name) becomes a
 * button that searches the table for it inside the turn's evidence window.
 * Timestamps jump the table to a few minutes around that time. Anything the
 * tools never saw stays plain text, so a link is itself a small check.
 */

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export type EvidenceIndex = {
  /** value -> the field it was seen under ('' when only seen in free text). */
  values: Map<string, string>;
  /** "field:value" pairs seen in rows or inputs. */
  pairs: Set<string>;
  sources: Set<string>;
  window: StepView | null;
};

const MAX_VALUE = 120;
// Identifier-like tokens inside longer text: IPs, UUIDs, long hex, words with digits and - or _.
const TOKEN =
  /\b(?:\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,}|[A-Za-z][\w.-]*\d[\w.-]*|\d+[A-Za-z_-][\w.-]*)\b/gi;

const addValue = (index: EvidenceIndex, value: string, field: string) => {
  const v = value.trim();
  if (!v || v.length > MAX_VALUE) return;
  if (!index.values.has(v) || (field && !index.values.get(v))) index.values.set(v, field);
  if (field && !field.startsWith('_')) index.pairs.add(`${field}:${v}`);
};

const ROW_LISTS = new Set(['logs', 'rows', 'sample_logs', 'samples', 'preview_rows']);

/**
 * Walk a step's input or output. Only keys of log rows are field names (so
 * `trace_id: "order-023"` becomes trace_id:"order-023"); facet values map to
 * their facet's field. Everything else (summary keys like `key`, `value`,
 * `sort`) is a plain value and searches as a quoted phrase.
 */
const collect = (index: EvidenceIndex, value: unknown, depth: number, rowList = false) => {
  if (depth > 6 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (value.length <= MAX_VALUE) addValue(index, value, '');
    // Long strings (messages, raw lines): pick out identifier-like tokens.
    if (value.length > 24) {
      for (const match of value.slice(0, 4000).matchAll(TOKEN)) addValue(index, match[0], '');
    }
    return;
  }
  if (Array.isArray(value)) {
    value
      .slice(0, 400)
      .forEach((entry) =>
        rowList && isObj(entry) ? collectRow(index, entry) : collect(index, entry, depth + 1)
      );
    return;
  }
  if (!isObj(value)) return;
  // A facet field: { field, top: [{ value, count }] }.
  const facetField = typeof value.field === 'string' ? value.field : '';
  const facetValues = Array.isArray(value.top)
    ? value.top
    : Array.isArray(value.values)
      ? value.values
      : null;
  if (facetField && facetValues) {
    for (const entry of facetValues.slice(0, 50)) {
      const v = isObj(entry) ? entry.value : undefined;
      if (typeof v === 'string' || typeof v === 'number') addValue(index, String(v), facetField);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    collect(index, entry, depth + 1, ROW_LISTS.has(key));
  }
};

/** A log row: its keys are real fields. */
const collectRow = (index: EvidenceIndex, row: Obj) => {
  for (const [key, entry] of Object.entries(row)) {
    if (key === '_raw') {
      if (typeof entry === 'string') collect(index, entry, 1);
      continue;
    }
    if (typeof entry === 'string') {
      if (entry.length <= MAX_VALUE) addValue(index, entry, key);
      if (entry.length > 24) collect(index, entry, 1);
    } else if (typeof entry === 'number' || typeof entry === 'boolean') {
      addValue(index, String(entry), key);
    }
  }
};

const queryPairs = (index: EvidenceIndex, query: string) => {
  for (const match of query.matchAll(/([A-Za-z0-9_.]+):(?:"((?:[^"\\]|\\.)*)"|([^\s()]+))/g)) {
    const field = match[1];
    const value = (match[2] ?? match[3] ?? '').replace(/\\(.)/g, '$1');
    if (value) addValue(index, value, field);
  }
};

const viewOf = (step: AgentStep): StepView | null => {
  const view = stepView(step);
  if (view) return view;
  if (step.status !== 'done' || step.tool !== 'ui_show_view') return null;
  const input = step.input || {};
  const text = (key: string) =>
    typeof input[key] === 'string' ? (input[key] as string).trim() : '';
  const sources = Array.isArray(input.sources)
    ? input.sources.filter((s): s is string => typeof s === 'string')
    : text('source')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  const start = text('start_date') || text('start_time') || text('start');
  const end = text('end_date') || text('end_time') || text('end');
  const valid = (t: string) => (t && !Number.isNaN(Date.parse(t)) ? t : undefined);
  return { query: text('query'), sources, start: valid(start), end: valid(end) };
};

/** The view a step looked at, including ui_show_view steps (which agent-view leaves out). */
export const viewForStep = viewOf;

/** The last step of the turn whose view has a time range (else the last with any view). */
export const evidenceStep = (turn: AgentTurn): AgentStep | null => {
  const steps = turn.items.flatMap((item) => (item.kind === 'step' ? [item.step] : []));
  let fallback: AgentStep | null = null;
  for (let i = steps.length - 1; i >= 0; i--) {
    const view = viewOf(steps[i]);
    if (!view) continue;
    if (view.start && view.end) return steps[i];
    fallback = fallback ?? steps[i];
  }
  return fallback;
};

export const buildEvidenceIndex = (turn: AgentTurn): EvidenceIndex => {
  const index: EvidenceIndex = {
    values: new Map(),
    pairs: new Set(),
    sources: new Set(),
    window: null,
  };
  for (const item of turn.items) {
    if (item.kind !== 'step' || item.step.status !== 'done') continue;
    const { input, tool } = item.step;
    const output = parseOutput(item.step.output);
    collect(index, input, 0);
    if (typeof input?.query === 'string') queryPairs(index, input.query);
    collect(index, output, 0);
    // Source names from inputs, list_sources and imports.
    const sourceText = typeof input?.source === 'string' ? input.source : '';
    sourceText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((s) => index.sources.add(s));
    if (Array.isArray(input?.sources))
      input.sources.forEach((s) => typeof s === 'string' && index.sources.add(s));
    if (isObj(output)) {
      const lists = [output.sources, output.imports, output.import ? [output.import] : null];
      for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          if (typeof entry === 'string') index.sources.add(entry);
          else if (isObj(entry)) {
            const name = entry.name ?? entry.source;
            if (typeof name === 'string') index.sources.add(name);
          }
        }
      }
      if (Array.isArray(output.logs)) {
        output.logs.forEach(
          (row) => isObj(row) && typeof row._src === 'string' && index.sources.add(row._src)
        );
      }
    }
    void tool;
  }
  const step = evidenceStep(turn);
  index.window = step ? viewOf(step) : null;
  return index;
};

export type EvidenceTarget =
  | { kind: 'search'; label: string; view: StepView }
  | { kind: 'time'; label: string; view: StepView };

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const TIME_PAD_MS = 5 * 60_000;

const around = (at: number, base: StepView | null): StepView => ({
  query: '',
  sources: base?.sources ?? [],
  start: new Date(at - TIME_PAD_MS).toISOString(),
  end: new Date(at + TIME_PAD_MS).toISOString(),
});

/** Resolve a time in inline code to an instant, or null. HH:MM is read as UTC on the window's date. */
const timeOf = (code: string, window: StepView | null): number | null => {
  if (RFC3339.test(code)) {
    const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(code) ? code : `${code.replace(' ', 'T')}Z`;
    const at = Date.parse(iso);
    return Number.isNaN(at) ? null : at;
  }
  const match = HHMM.exec(code);
  if (!match || !window?.start || !window.end) return null;
  const start = Date.parse(window.start);
  const end = Date.parse(window.end);
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  // Try the window's start date and the next day (windows crossing midnight).
  for (const dayOffset of [0, 1]) {
    const day = new Date(start + dayOffset * 86_400_000);
    const at = Date.UTC(
      day.getUTCFullYear(),
      day.getUTCMonth(),
      day.getUTCDate(),
      Number(match[1]),
      Number(match[2]),
      Number(match[3] ?? 0)
    );
    // Accept times in the window or within an hour of it.
    if (at >= start - 3_600_000 && at <= end + 3_600_000) return at;
  }
  return null;
};

/** What clicking an inline code span should do, or null to leave it plain. */
export const matchEvidence = (code: string, index: EvidenceIndex): EvidenceTarget | null => {
  const text = code.trim();
  if (!text || text.length > MAX_VALUE || /\s{2,}|\n/.test(text)) return null;
  const window = index.window;
  const at = timeOf(text, window);
  if (at !== null) return { kind: 'time', label: text, view: around(at, window) };
  const base: StepView = {
    query: '',
    sources: window?.sources ?? [],
    start: window?.start,
    end: window?.end,
  };
  if (index.sources.has(text)) {
    return { kind: 'search', label: text, view: { ...base, sources: [text] } };
  }
  const pair = /^([A-Za-z0-9_.@-]+)\s*[:=]\s*"?([^"]+?)"?$/.exec(text);
  if (pair && index.pairs.has(`${pair[1]}:${pair[2]}`) && isQueryableFieldName(pair[1])) {
    return {
      kind: 'search',
      label: text,
      view: { ...base, query: bleveFieldClause(pair[1], pair[2], '+').slice(1) },
    };
  }
  if (text.length < 3 || /^\d{1,3}$/.test(text)) return null;
  if (!index.values.has(text)) return null;
  const field = index.values.get(text) ?? '';
  const query =
    field &&
    isQueryableFieldName(field) &&
    !field.startsWith('_') &&
    field !== 'query' &&
    field !== 'message'
      ? bleveFieldClause(field, text, '+').slice(1)
      : `"${escapeQueryValue(text)}"`;
  return { kind: 'search', label: text, view: { ...base, query } };
};
