/**
 * Lenient argument parsing for agent UI commands.
 *
 * Small local models often send booleans as strings, short time spellings
 * ("1h", "last hour"), source names without their extension, or queries
 * wrapped in stray quotes. These helpers accept the common shapes and return
 * a plain-language note for every assumption, so the ack can say what was
 * interpreted instead of silently guessing. Pure functions only.
 */
import { RELATIVE_DATE_PRESETS } from '@/lib/date-utils';

const TRUE_WORDS = new Set(['true', 'yes', 'y', 'on', '1']);
const FALSE_WORDS = new Set(['false', 'no', 'n', 'off', '0']);

/**
 * Read a boolean sent as a boolean, a number (1/0) or a string
 * ("true"/"false", "yes"/"no"). Missing values return the fallback; when no
 * fallback is given the value is required.
 */
export const asBool = (v: unknown, name: string, fallback?: boolean): boolean => {
  if (v === undefined || v === null || v === '') {
    if (fallback === undefined) throw new Error(`${name} is required (true or false)`);
    return fallback;
  }
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (v === 1) return true;
    if (v === 0) return false;
  }
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (TRUE_WORDS.has(s)) return true;
    if (FALSE_WORDS.has(s)) return false;
  }
  throw new Error(`${name} must be true or false`);
};

/** A positive number sent as a number or a numeric string ("600", "600px"). */
export const asPositiveNumber = (v: unknown, name: string): number => {
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && /^\s*\d+(\.\d+)?\s*(px)?\s*$/i.test(v)
        ? parseFloat(v)
        : NaN;
  if (!(n > 0)) throw new Error(`${name} must be a positive number`);
  return n;
};

// ------------------------------------------------------------------ names

const levenshtein = (a: string, b: string): number => {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
};

/** Up to `max` valid names closest to `name` (containment first, then edit distance). */
export const closestNames = (name: string, valid: string[], max = 3): string[] => {
  const n = name.toLowerCase();
  const scored = valid
    .map((v) => {
      const l = v.toLowerCase();
      const contains = n.length >= 2 && (l.includes(n) || n.includes(l));
      const dist = levenshtein(n, l);
      return { v, score: contains ? Math.min(dist, 1) - 1 : dist };
    })
    .filter((x) => x.score <= Math.max(2, Math.floor(name.length / 2)))
    .sort((a, b) => a.score - b.score || a.v.localeCompare(b.v));
  return scored.slice(0, max).map((x) => x.v);
};

/** "a, b, c" for at most `max` names, with "and N more". */
export const listNames = (names: string[], max = 25): string => {
  if (names.length === 0) return '(none)';
  const shown = names.slice(0, max).join(', ');
  return names.length > max ? `${shown} and ${names.length - max} more` : shown;
};

export interface NameResolution {
  /** Valid names, in the order asked, without duplicates. */
  resolved: string[];
  /** One note per name that was interpreted ("payments" -> "payments.jsonl"). */
  notes: string[];
  /** Names that matched nothing. */
  unknown: string[];
  /** Names that matched several valid names. */
  ambiguous: { name: string; candidates: string[] }[];
}

const stemOf = (name: string) => {
  const dot = name.indexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
};

/**
 * Match names against a list of valid ones: exact, then case-insensitive,
 * then by stem (the part before the first dot, for files like
 * "payments.jsonl"), then by unique prefix, then by unique substring.
 * `kind` names the thing in notes ("source", "column").
 */
export const resolveNames = (
  names: string[],
  valid: string[],
  kind: string,
  opts: { substring?: boolean; stem?: boolean } = {}
): NameResolution => {
  const out: NameResolution = { resolved: [], notes: [], unknown: [], ambiguous: [] };
  const add = (name: string, match: string) => {
    if (match !== name) out.notes.push(`read ${kind} "${name}" as "${match}"`);
    if (!out.resolved.includes(match)) out.resolved.push(match);
  };
  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    if (valid.includes(name)) {
      add(name, name);
      continue;
    }
    const lower = name.toLowerCase();
    const tiers: ((v: string) => boolean)[] = [
      (v) => v.toLowerCase() === lower,
      (v) => lower.length >= 2 && v.toLowerCase().startsWith(lower),
    ];
    // "payments" -> "payments.jsonl"; never cross two dotted names
    // ("user.email" is not "user.id", "a.log" is not "a.jsonl").
    if (opts.stem !== false && !lower.includes('.')) {
      tiers.splice(1, 0, (v) => stemOf(v).toLowerCase() === lower);
    }
    if (opts.substring !== false)
      tiers.push((v) => lower.length >= 3 && v.toLowerCase().includes(lower));
    let done = false;
    for (const tier of tiers) {
      const matches = valid.filter(tier);
      if (matches.length === 1) {
        add(name, matches[0]);
        done = true;
        break;
      }
      if (matches.length > 1) {
        out.ambiguous.push({ name, candidates: matches });
        done = true;
        break;
      }
    }
    if (!done) out.unknown.push(name);
  }
  return out;
};

// ------------------------------------------------------------------- time

export const RELATIVE_PRESET_VALUES = RELATIVE_DATE_PRESETS.map((p) => p.value);

export type RelativeTime =
  | { kind: 'preset'; value: string; note?: string }
  | { kind: 'custom'; count: number; unit: string; note: string };

const UNIT_ALIASES: Record<string, string> = {
  m: 'minutes',
  min: 'minutes',
  mins: 'minutes',
  minute: 'minutes',
  minutes: 'minutes',
  h: 'hours',
  hr: 'hours',
  hrs: 'hours',
  hour: 'hours',
  hours: 'hours',
  d: 'days',
  day: 'days',
  days: 'days',
  w: 'weeks',
  wk: 'weeks',
  wks: 'weeks',
  week: 'weeks',
  weeks: 'weeks',
  mo: 'months',
  mon: 'months',
  month: 'months',
  months: 'months',
  y: 'years',
  yr: 'years',
  yrs: 'years',
  year: 'years',
  years: 'years',
};

const WORD_ALIASES: Record<string, string> = {
  all: 'all-time',
  'all time': 'all-time',
  alltime: 'all-time',
  everything: 'all-time',
  ytd: 'year-to-date',
  'year to date': 'year-to-date',
  'this year': 'year-to-date',
  quarter: 'last-quarter',
  'this quarter': 'last-quarter',
  today: 'last-24-hours',
};

/** Preset for an exact count/unit, when one exists. */
const presetFor = (count: number, unit: string): string | undefined => {
  const minutes: Record<string, number> = { minutes: 1, hours: 60, days: 1440, weeks: 10080 };
  if (unit in minutes) {
    const total = count * minutes[unit];
    return {
      5: 'last-5-minutes',
      15: 'last-15-minutes',
      30: 'last-30-minutes',
      60: 'last-60-minutes',
      1440: 'last-24-hours',
      10080: 'last-7-days',
      43200: 'last-30-days',
    }[total];
  }
  if (unit === 'months') return { 1: 'last-30-days', 3: 'last-quarter', 12: 'last-1-year' }[count];
  if (unit === 'years') return { 1: 'last-1-year', 10: 'last-10-years' }[count];
  return undefined;
};

/**
 * Normalise a relative time ("1h", "last hour", "last 15 minutes", "today",
 * "last_24_hours") to a preset, or to a custom "last N units" range when no
 * preset fits. Returns null for anything it cannot read.
 */
export const normalizeRelative = (raw: string): RelativeTime | null => {
  const original = raw.trim();
  if (RELATIVE_PRESET_VALUES.includes(original)) return { kind: 'preset', value: original };
  const s = original.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const note = (to: string) => `read relative time "${original}" as ${to}`;
  const dashed = s.replace(/ /g, '-');
  if (RELATIVE_PRESET_VALUES.includes(dashed))
    return { kind: 'preset', value: dashed, note: note(dashed) };
  const word = WORD_ALIASES[s] ?? WORD_ALIASES[s.replace(/^(the )?(last|past|previous) /, '')];
  if (word) {
    const extra = s === 'today' ? ' (the last 24 hours, not since midnight)' : '';
    return { kind: 'preset', value: word, note: note(word) + extra };
  }
  const body = s.replace(/^(the )?(last|past|previous)\s*/, '').trim();
  const m = /^(\d+(?:\.\d+)?)?\s*([a-z]+)$/.exec(body);
  if (!m) return null;
  let unit = UNIT_ALIASES[m[2]];
  if (!unit) return null;
  let count = m[1] === undefined ? 1 : Number(m[1]);
  if (!(count > 0)) return null;
  if (!Number.isInteger(count)) {
    const minutes: Record<string, number> = { minutes: 1, hours: 60, days: 1440, weeks: 10080 };
    if (!(unit in minutes)) return null;
    count = Math.round(count * minutes[unit]);
    unit = 'minutes';
  }
  const preset = presetFor(count, unit);
  if (preset) return { kind: 'preset', value: preset, note: note(preset) };
  return { kind: 'custom', count, unit, note: note(`the last ${count} ${unit}`) };
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const NO_ZONE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/**
 * Read an absolute time: RFC3339, a date and time without a zone (assumed
 * UTC), a date only (start or end of that UTC day), Unix milliseconds, or
 * Unix seconds (values below 1e11). Notes say what was assumed.
 */
export const parseTimeArg = (
  v: unknown,
  name: string,
  opts: { end?: boolean } = {}
): { date: Date; note?: string } => {
  const bad = () =>
    new Error(
      `${name} is not a valid time; use RFC3339 (2026-10-28T10:00:00Z) or Unix milliseconds`
    );
  const fromNumber = (n: number) =>
    n < 1e11
      ? { date: new Date(n * 1000), note: `read ${name} ${n} as Unix seconds` }
      : { date: new Date(n) };
  let out: { date: Date; note?: string };
  if (typeof v === 'number') out = fromNumber(v);
  else if (typeof v === 'string') {
    const s = v.trim();
    if (/^\d+(\.\d+)?$/.test(s)) out = fromNumber(Number(s));
    else if (DATE_ONLY.test(s)) {
      out = opts.end
        ? {
            date: new Date(`${s}T23:59:59.999Z`),
            note: `read ${name} ${s} as the end of that day, UTC`,
          }
        : {
            date: new Date(`${s}T00:00:00Z`),
            note: `read ${name} ${s} as the start of that day, UTC`,
          };
    } else if (NO_ZONE.test(s)) {
      out = {
        date: new Date(`${s.replace(' ', 'T')}Z`),
        note: `${name} ${s} has no time zone; assumed UTC`,
      };
    } else out = { date: new Date(s) };
  } else throw bad();
  if (Number.isNaN(out.date.getTime())) throw bad();
  return out;
};

// ------------------------------------------------------------------ query

/** The inside of a wrapped query starts with a field clause (field:value). */
const LEADING_FIELD = /^[+-]?([A-Za-z_@][A-Za-z0-9_.@]*):(\S)/;

const BOUNDARY = /[\s(]/;
/** A single-quoted field value (level:'ERROR'), curly quotes allowed. */
const SINGLE_CLAUSE = /([+-]?[A-Za-z0-9_.@]+):['\u2018]([^'\u2018\u2019]*)['\u2019]/y;
/** A /regex/ literal: non-empty body, ends at a token boundary. */
const REGEX_LITERAL = /\/(?:\\.|[^/\\\r\n\t])+\/(?=$|[\s)])/y;

/**
 * Tidy the text of a query that is outside double-quoted phrases and
 * /regex/ literals; the text inside those is the user's and stays as is.
 */
const tidyOutsideQuotes = (
  q: string
): { out: string; breaks: boolean; curly: boolean; single: boolean; open: boolean } => {
  let out = '';
  let breaks = false;
  let curly = false;
  let single = false;
  let open = false;
  let i = 0;
  while (i < q.length) {
    const ch = q[i];
    const prev = i === 0 ? ' ' : q[i - 1];
    if (ch === '"' || ch === '\u201c') {
      // Protected phrase: copy up to the closing quote, verbatim.
      let j = i + 1;
      while (j < q.length && q[j] !== '"' && q[j] !== '\u201d') j += q[j] === '\\' ? 2 : 1;
      if (j >= q.length) {
        open = true;
        if (ch !== '"') curly = true;
        out += `"${q.slice(i + 1)}`;
        break;
      }
      if (ch !== '"' || q[j] !== '"') curly = true;
      out += `"${q.slice(i + 1, j)}"`;
      i = j + 1;
      continue;
    }
    if (ch === '/' && (BOUNDARY.test(prev) || prev === ':')) {
      REGEX_LITERAL.lastIndex = i;
      const m = REGEX_LITERAL.exec(q);
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (BOUNDARY.test(prev)) {
      SINGLE_CLAUSE.lastIndex = i;
      const m = SINGLE_CLAUSE.exec(q);
      if (m) {
        if (/[\u2018\u2019]/.test(m[0])) curly = true;
        single = true;
        out += `${m[1]}:"${m[2].replace(/"/g, '\\"')}"`;
        i += m[0].length;
        continue;
      }
    }
    if (/[\r\n\t]/.test(ch)) breaks = true;
    if (/\s/.test(ch)) {
      if (!out.endsWith(' ')) out += ' ';
      i++;
      continue;
    }
    if (ch === '\u2018' || ch === '\u2019') {
      curly = true;
      out += "'";
    } else out += ch;
    i++;
  }
  return { out, breaks, curly, single, open };
};

/** Split on whitespace that is outside double quotes. */
const topLevelTokens = (s: string): string[] => {
  const tokens: string[] = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && inQuote) {
      cur += ch + (s[++i] ?? '');
      continue;
    }
    if (ch === '"') inQuote = !inQuote;
    if (!inQuote && /\s/.test(ch)) {
      if (cur) tokens.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
};

/**
 * Tidy a query a model produced: drop line breaks and doubled spaces,
 * straighten curly quotes, unwrap a query wrapped whole in quotes when the
 * inside is clearly field syntax (a quoted phrase stays a phrase), and turn
 * single-quoted values (level:'ERROR') into double-quoted ones. Text inside
 * double-quoted phrases and /regex/ literals is never changed.
 */
export const normalizeQuery = (
  raw: string,
  opts: { fields?: string[] } = {}
): { query: string; notes: string[] } => {
  const notes: string[] = [];
  const t = tidyOutsideQuotes(raw);
  if (t.breaks) notes.push('removed line breaks from the query');
  if (t.curly) notes.push('replaced curly quotes in the query with straight ones');
  let q = t.open ? t.out.trimStart() : t.out.trim();
  const wrapped = /^(["'`])([\s\S]*)\1$/.exec(q);
  if (wrapped) {
    const [, quote, inner] = wrapped;
    // "db1:5432", "10:18:04" and "http://x" are phrases, not field clauses.
    const m = LEADING_FIELD.exec(inner.trim());
    const known = opts.fields?.length
      ? opts.fields.some((f) => f.toLowerCase() === m?.[1].toLowerCase())
      : true;
    // Every term must itself be a field clause (or AND/OR/NOT): "user:alice
    // logged in" is a phrase and must not become a filter plus free terms.
    const allClauses = topLevelTokens(inner).every(
      (tok) => /^(AND|OR|NOT)$/.test(tok) || LEADING_FIELD.test(tok)
    );
    const fieldSyntax =
      !!m && m[2] !== '/' && !/^[^\s:]+:\d+$/.test(inner.trim()) && known && allClauses;
    const safe = quote !== '"' || !inner.includes('"');
    if (fieldSyntax && safe && inner.trim()) {
      const again = tidyOutsideQuotes(inner.trim());
      q = again.out.trim();
      if (again.single) t.single = true;
      notes.push('removed the quotes around the whole query');
    }
  }
  if (t.single) notes.push('changed single-quoted values to double quotes');
  return { query: q, notes };
};

/** Strip quotes a model put around a single filter value ("'ERROR'"). */
export const normalizeValue = (raw: string): { value: string; note?: string } => {
  const s = raw.trim();
  const m = /^(["'`])([\s\S]*)\1$/.exec(s);
  if (m && m[2].trim()) return { value: m[2], note: `removed the quotes around value ${s}` };
  return { value: raw };
};
