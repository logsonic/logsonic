import type { AgentStep } from '@/stores/useAgentStore';

/**
 * Turns a tool step's raw output into the small, typed data the trail draws:
 * a histogram, ranked values, sample rows, a before/after comparison and so
 * on. Every extractor accepts both the older verbose shapes (rows with _raw,
 * whole UI state in acks) and the newer compact ones (summary fields first,
 * rows without _raw, explicit truncation markers), and outputs that arrive as
 * JSON strings.
 */

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

/** Parse a JSON string output; other values pass through. */
export const parseOutput = (output: unknown): unknown => {
  if (typeof output !== 'string') return output;
  const trimmed = output.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return output;
  try {
    return JSON.parse(trimmed);
  } catch {
    return output;
  }
};

export const clipText = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;

/** 1234 -> "1,234", 12345 -> "12.3k", 1234567 -> "1.2M". */
export const compactNumber = (n: number): string => {
  const abs = Math.abs(n);
  if (abs < 10_000) return Math.round(n).toLocaleString('en-US');
  if (abs < 1_000_000) return `${(n / 1000).toFixed(abs < 100_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
};

/** "2026-10-28T10:18:04Z" -> "10:18:04"; other strings are clipped. */
export const clockOf = (time: string, seconds = true): string => {
  const match = /T(\d{2}:\d{2})(:\d{2})?/.exec(time) || /\b(\d{2}:\d{2})(:\d{2})?\b/.exec(time);
  if (!match) return clipText(time, 19);
  return seconds && match[2] ? `${match[1]}${match[2]}` : match[1];
};

export const formatMs = (ms: number): string => {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))} ms`;
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1)} s`;
  if (s < 60) return `${Math.round(s)} s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
};

export type ResultRow = { time?: string; level?: string; message: string; source?: string };
export type Ranked = { value: string; count: number };

export type StepResult =
  | {
      kind: 'histogram';
      counts: number[];
      starts: string[];
      total: number;
      peak: { count: number; at: string } | null;
    }
  | { kind: 'facets'; total?: number; fields: Array<{ field: string; values: Ranked[] }> }
  | {
      kind: 'rows';
      rows: ResultRow[];
      total?: number;
      returned?: number;
      levels?: Ranked[];
    }
  | {
      kind: 'compare';
      baseline: { total: number; perMinute?: number };
      incident: { total: number; perMinute?: number };
      ratio?: number;
      changes: Array<{ key: string; baseline: number; incident: number }>;
    }
  | {
      kind: 'patterns';
      order: 'rare' | 'common';
      distinct?: number;
      scanned?: number;
      patterns: Array<{ template: string; count: number }>;
    }
  | {
      kind: 'sources';
      sources: Array<{ name: string; rows?: number; first?: string; last?: string }>;
    }
  | {
      kind: 'ingest';
      files: Array<{ name: string; rows: number; failed: number }>;
      rows: number;
      skipped: number;
    }
  | { kind: 'saved'; name: string; rows?: number }
  | { kind: 'ui'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'facts'; pairs: Array<[string, string]> };

const TIME_KEYS = ['timestamp', '@timestamp', 'time', 'ts', 'datetime', 'date'];
const LEVEL_KEYS = ['level', 'severity', 'loglevel', 'log_level', 'lvl'];
const MESSAGE_KEYS = ['message', 'msg', 'log', 'text', 'event', '_raw'];

const firstOf = (row: Obj, keys: string[]): string | undefined => {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number') return String(value);
  }
  return undefined;
};

/** One table row reduced to time, level, message and source. */
export const toResultRow = (value: unknown): ResultRow | null => {
  if (typeof value === 'string') return { message: clipText(value, 240) };
  if (!isObj(value)) return null;
  let message = firstOf(value, MESSAGE_KEYS);
  if (!message) {
    // No message-like field: show the parsed fields as key=value.
    message = Object.entries(value)
      .filter(([key, v]) => !key.startsWith('_') && v !== null && typeof v !== 'object')
      .filter(([key]) => !TIME_KEYS.includes(key) && !LEVEL_KEYS.includes(key))
      .slice(0, 6)
      .map(([key, v]) => `${key}=${String(v)}`)
      .join(' ');
  }
  return {
    time: firstOf(value, TIME_KEYS),
    level: firstOf(value, LEVEL_KEYS),
    message: clipText(message || '(empty row)', 240),
    source: str(value._src) ?? str(value.source),
  };
};

const rowsFrom = (value: unknown, limit = 3): ResultRow[] =>
  Array.isArray(value)
    ? value
        .map(toResultRow)
        .filter((row): row is ResultRow => row !== null)
        .slice(0, limit)
    : [];

const rankedFrom = (value: unknown): Ranked[] => {
  if (Array.isArray(value)) {
    return value
      .map((entry): Ranked | null => {
        if (!isObj(entry)) return null;
        const label = entry.value ?? entry.key ?? entry.name ?? entry.term;
        const count = num(entry.count) ?? num(entry.rows) ?? num(entry.n);
        return label !== undefined && label !== null && count !== undefined
          ? { value: String(label), count }
          : null;
      })
      .filter((entry): entry is Ranked => entry !== null);
  }
  if (isObj(value)) {
    return Object.entries(value)
      .filter(([, count]) => typeof count === 'number')
      .map(([key, count]) => ({ value: key, count: count as number }))
      .sort((a, b) => b.count - a.count);
  }
  return [];
};

const histogram = (value: Obj): StepResult | null => {
  let counts: number[] = [];
  let starts: string[] = [];
  if (Array.isArray(value.buckets)) {
    for (const bucket of value.buckets) {
      if (typeof bucket === 'number') {
        counts.push(bucket);
        starts.push('');
      } else if (isObj(bucket)) {
        counts.push(num(bucket.count) ?? 0);
        starts.push(str(bucket.start) ?? str(bucket.time) ?? str(bucket.t) ?? '');
      }
    }
  } else if (Array.isArray(value.counts)) {
    counts = value.counts.map((count) => num(count) ?? 0);
    const first = Date.parse(str(value.start) ?? '');
    const step = num(value.bucket_seconds);
    starts = counts.map((_, index) =>
      !Number.isNaN(first) && step ? new Date(first + index * step * 1000).toISOString() : ''
    );
  } else {
    return null;
  }
  const total = num(value.total_count) ?? num(value.total) ?? counts.reduce((a, b) => a + b, 0);
  let peak: { count: number; at: string } | null = null;
  const explicitPeak = isObj(value.peak) ? value.peak : null;
  if (explicitPeak && num(explicitPeak.count) !== undefined) {
    peak = {
      count: num(explicitPeak.count)!,
      at: str(explicitPeak.start) ?? str(explicitPeak.at) ?? '',
    };
  } else if (counts.length) {
    const max = Math.max(...counts);
    if (max > 0) peak = { count: max, at: starts[counts.indexOf(max)] ?? '' };
  }
  return { kind: 'histogram', counts, starts, total, peak };
};

const facets = (value: Obj): StepResult | null => {
  const total = num(value.total_count);
  let fields: Array<{ field: string; values: Ranked[] }> = [];
  if (Array.isArray(value.fields)) {
    fields = value.fields
      .map((entry) => {
        if (!isObj(entry)) return null;
        const field = str(entry.field) ?? str(entry.name);
        if (!field) return null;
        return { field, values: rankedFrom(entry.top ?? entry.values).slice(0, 5) };
      })
      .filter((entry): entry is { field: string; values: Ranked[] } => entry !== null);
  } else if (isObj(value.fields)) {
    fields = Object.entries(value.fields).map(([field, values]) => ({
      field,
      values: rankedFrom(values).slice(0, 5),
    }));
  } else {
    return null;
  }
  return { kind: 'facets', total, fields: fields.filter((field) => field.values.length > 0) };
};

const windowSummary = (value: unknown) =>
  isObj(value)
    ? {
        total: num(value.total_count) ?? num(value.total) ?? 0,
        perMinute: num(value.per_minute),
      }
    : null;

const compare = (value: Obj): StepResult | null => {
  const baseline = windowSummary(value.baseline);
  const incident = windowSummary(value.incident);
  if (!baseline || !incident) return null;
  const changes: Array<{ key: string; baseline: number; incident: number }> = [];
  for (const list of [value.level_changes, value.source_changes]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!isObj(entry)) continue;
      const key = str(entry.key) ?? str(entry.value);
      if (!key) continue;
      changes.push({ key, baseline: num(entry.baseline) ?? 0, incident: num(entry.incident) ?? 0 });
    }
  }
  changes.sort((a, b) => Math.abs(b.incident - b.baseline) - Math.abs(a.incident - a.baseline));
  return {
    kind: 'compare',
    baseline,
    incident,
    ratio: num(value.rate_ratio),
    changes: changes.slice(0, 3),
  };
};

const patterns = (step: AgentStep, value: Obj): StepResult | null => {
  if (!Array.isArray(value.patterns)) return null;
  const list = value.patterns
    .map((entry) =>
      isObj(entry) && (str(entry.template) || str(entry.pattern))
        ? {
            template: clipText((str(entry.template) ?? str(entry.pattern))!, 160),
            count: num(entry.count) ?? 0,
          }
        : null
    )
    .filter((entry): entry is { template: string; count: number } => entry !== null);
  const order = step.input?.sort === 'rare' || value.sort === 'rare' ? 'rare' : 'common';
  return {
    kind: 'patterns',
    order,
    distinct: num(value.distinct_patterns),
    scanned: num(value.scanned),
    patterns: list.slice(0, 3),
  };
};

const sources = (value: Obj): StepResult | null => {
  if (!Array.isArray(value.sources)) return null;
  return {
    kind: 'sources',
    sources: value.sources
      .map((entry) => {
        if (typeof entry === 'string') return { name: entry };
        if (!isObj(entry) || !str(entry.name)) return null;
        return {
          name: str(entry.name)!,
          rows: num(entry.rows),
          first: str(entry.first_ts) ?? str(entry.first),
          last: str(entry.last_ts) ?? str(entry.last),
        };
      })
      .filter((entry): entry is { name: string } => entry !== null),
  };
};

const ingest = (value: Obj): StepResult | null => {
  const entries: Obj[] = [];
  if (Array.isArray(value.imports)) value.imports.forEach((e) => isObj(e) && entries.push(e));
  else if (isObj(value.import)) entries.push(value.import);
  else if (num(value.rows_stored) !== undefined) entries.push(value);
  if (!entries.length) return null;
  const files = entries.map((entry) => ({
    name:
      str(entry.source) ??
      (str(entry.path) ? str(entry.path)!.split(/[\\/]/).pop()! : undefined) ??
      'import',
    rows: num(entry.rows_stored) ?? 0,
    failed: num(entry.rows_failed) ?? 0,
  }));
  return {
    kind: 'ingest',
    files,
    rows: files.reduce((sum, file) => sum + file.rows, 0),
    skipped: Array.isArray(value.skipped) ? value.skipped.length : 0,
  };
};

/** One line for what a UI tool made visible. */
const uiSummary = (value: Obj): string | null => {
  if (str(value.summary)) return clipText(str(value.summary)!, 160);
  // Newer acks: visible = what the table shows after the change.
  if (isObj(value.visible)) {
    const visible = value.visible;
    if (str(visible.error))
      return `The table shows an error: ${clipText(str(visible.error)!, 120)}`;
    if (visible.still_loading === true) return 'Applied; the table was still loading.';
    if (visible.empty === true) return 'Applied; the table shows no rows.';
    const total = num(visible.rows_total);
    if (total !== undefined) {
      return `${total.toLocaleString('en-US')} matching event${total === 1 ? '' : 's'} on screen`;
    }
  }
  const state = isObj(value.state) ? value.state : value;
  const count = num(state.result_count);
  const query = str(state.query);
  if (count !== undefined) {
    const base = `${count.toLocaleString('en-US')} matching event${count === 1 ? '' : 's'} on screen`;
    return query ? `${base} for ${clipText(query, 60)}` : base;
  }
  if (str(value.status)) return `${str(value.status)!.replace(/^./, (c) => c.toUpperCase())}.`;
  return null;
};

const PLAIN_ERRORS: Array<[RegExp, string]> = [
  [/context deadline exceeded|timed? ?out/i, 'The tool ran out of time.'],
  [/denied/i, 'You denied this action.'],
  [/output too large/i, 'The result was too large. A narrower query would fit.'],
  [/unknown tool/i, 'The model asked for a tool that does not exist.'],
  [/no ui session|no ui client|ui is not connected/i, 'The log view was not connected.'],
  [/not found|no such file/i, 'Nothing was found at that location.'],
  [/permission|not allowed|forbidden/i, 'This location is not allowed.'],
  [/(parse|syntax).*query|query.*(parse|syntax)/i, 'The search query was not valid.'],
];

/** A tool error in plain words, keeping the server's text when it is already readable. */
export const plainError = (text: string): string => {
  const trimmed = text.trim();
  for (const [pattern, plain] of PLAIN_ERRORS) {
    if (pattern.test(trimmed) && trimmed.length > 60) return plain;
  }
  const sentence = trimmed.replace(/^./, (c) => c.toUpperCase());
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
};

/** A generic fallback so "Done" alone is rare: array sizes and short scalar fields. */
const facts = (value: Obj): StepResult | null => {
  const pairs: Array<[string, string]> = [];
  for (const [key, field] of Object.entries(value)) {
    if (key.startsWith('_') || key === 'note' || key === 'id') continue;
    if (Array.isArray(field)) pairs.push([key.replace(/_/g, ' '), `${field.length} items`]);
    else if (typeof field === 'number' || typeof field === 'boolean')
      pairs.push([key.replace(/_/g, ' '), String(field)]);
    else if (typeof field === 'string' && field.length <= 80)
      pairs.push([key.replace(/_/g, ' '), field]);
    if (pairs.length >= 4) break;
  }
  return pairs.length ? { kind: 'facts', pairs } : null;
};

/** The renderable result of a finished step, or null when there is nothing to draw. */
export const stepResult = (step: AgentStep): StepResult | null => {
  if (step.status === 'running') return null;
  const output = parseOutput(step.output);
  if (isObj(output) && typeof output.error === 'string') {
    return { kind: 'error', text: plainError(output.error) };
  }
  if (step.status === 'error') return { kind: 'error', text: 'Did not finish.' };
  if (typeof output === 'string')
    return output.trim() ? { kind: 'text', text: clipText(output, 400) } : null;
  if (Array.isArray(output)) {
    const rows = rowsFrom(output);
    return rows.length ? { kind: 'rows', rows, total: output.length } : null;
  }
  if (!isObj(output)) return null;
  const tool = step.tool;
  if (tool === 'log_histogram') return histogram(output) ?? facts(output);
  if (tool === 'facet_logs') return facets(output) ?? facts(output);
  if (tool === 'compare_windows') return compare(output) ?? facts(output);
  if (tool === 'log_patterns') return patterns(step, output) ?? facts(output);
  if (tool === 'list_sources') return sources(output) ?? facts(output);
  if (tool.startsWith('ingest_')) return ingest(output) ?? facts(output);
  if (tool === 'save_view' && str(output.name)) {
    return { kind: 'saved', name: str(output.name)!, rows: num(output.matching_rows) };
  }
  if (
    tool === 'query_logs' ||
    tool === 'search_logs' ||
    tool === 'log_context' ||
    tool === 'analyze_logs'
  ) {
    const rows = rowsFrom(output.logs ?? output.rows ?? output.sample_logs ?? output.samples);
    const levels = rankedFrom(output.by_level).slice(0, 4);
    return {
      kind: 'rows',
      rows,
      total: num(output.total_count),
      returned:
        num(output.returned) ?? (Array.isArray(output.logs) ? output.logs.length : undefined),
      levels: levels.length ? levels : undefined,
    };
  }
  if (tool.startsWith('ui_')) {
    const text = uiSummary(output);
    return text ? { kind: 'ui', text } : facts(output);
  }
  if (typeof output.text === 'string') {
    return output.text.trim() ? { kind: 'text', text: clipText(output.text.trim(), 400) } : null;
  }
  // Unknown or external tools: try the known shapes before the generic facts.
  return (
    (Array.isArray(output.buckets) ? histogram(output) : null) ??
    (Array.isArray(output.fields) ? facets(output) : null) ??
    (Array.isArray(output.logs)
      ? { kind: 'rows', rows: rowsFrom(output.logs), total: num(output.total_count) }
      : null) ??
    facts(output)
  );
};

/**
 * A smaller copy of an output that still carries what the trail draws.
 * Used when persisting a big output; marked with _truncated.
 */
export const compactOutput = (tool: string, output: unknown): unknown => {
  const value = parseOutput(output);
  if (!isObj(value)) {
    if (typeof value === 'string') return { _truncated: true, text: clipText(value, 1200) };
    if (Array.isArray(value))
      return { _truncated: true, logs: value.slice(0, 3), total_count: value.length };
    return value;
  }
  const out: Obj = { _truncated: true };
  for (const [key, field] of Object.entries(value)) {
    if (field === null || typeof field !== 'object') {
      out[key] = typeof field === 'string' ? clipText(field, 300) : field;
    }
  }
  const slimRow = (row: unknown) => {
    const r = toResultRow(row);
    if (!r) return row;
    const slim: Obj = { message: r.message };
    if (r.time) slim.timestamp = r.time;
    if (r.level) slim.level = r.level;
    if (r.source) slim._src = r.source;
    if (isObj(row)) {
      // Keep short identifier fields so evidence links still resolve.
      for (const [key, field] of Object.entries(row)) {
        if (key.startsWith('_') || key in slim) continue;
        if ((typeof field === 'string' && field.length <= 64) || typeof field === 'number')
          slim[key] = field;
      }
    }
    return slim;
  };
  for (const key of ['logs', 'rows', 'sample_logs']) {
    if (Array.isArray(value[key])) out[key] = (value[key] as unknown[]).slice(0, 3).map(slimRow);
  }
  if (Array.isArray(value.buckets)) {
    out.buckets = (value.buckets as unknown[])
      .slice(0, 240)
      .map((bucket) => (isObj(bucket) ? { start: bucket.start, count: bucket.count } : bucket));
  }
  if (Array.isArray(value.counts)) out.counts = (value.counts as unknown[]).slice(0, 240);
  if (Array.isArray(value.fields)) {
    out.fields = (value.fields as unknown[]).slice(0, 12).map((field) =>
      isObj(field)
        ? {
            field: field.field ?? field.name,
            top: rankedFrom(field.top ?? field.values)
              .slice(0, 5)
              .map((entry) => ({ value: clipText(entry.value, 80), count: entry.count })),
          }
        : field
    );
  }
  if (Array.isArray(value.patterns)) {
    out.patterns = (value.patterns as unknown[])
      .slice(0, 5)
      .map((p) =>
        isObj(p)
          ? { template: clipText(String(p.template ?? p.pattern ?? ''), 200), count: p.count }
          : p
      );
  }
  for (const key of [
    'sources',
    'imports',
    'by_level',
    'by_source',
    'level_changes',
    'source_changes',
  ]) {
    if (Array.isArray(value[key])) out[key] = (value[key] as unknown[]).slice(0, 20);
    else if (isObj(value[key])) out[key] = value[key];
  }
  for (const key of ['baseline', 'incident', 'import', 'peak']) {
    if (isObj(value[key])) {
      const inner: Obj = {};
      for (const [k, v] of Object.entries(value[key] as Obj)) {
        if (v === null || typeof v !== 'object' || k === 'by_level' || k === 'by_source')
          inner[k] = v;
      }
      out[key] = inner;
    }
  }
  if (tool.startsWith('ui_') && isObj(value.state)) {
    const state = value.state;
    out.state = {
      query: state.query,
      sources: state.sources,
      time: state.time,
      result_count: state.result_count,
    };
  }
  return out;
};
