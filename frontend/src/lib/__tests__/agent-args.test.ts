import { describe, expect, it } from 'vitest';

import {
  asBool,
  asPositiveNumber,
  closestNames,
  normalizeQuery,
  normalizeRelative,
  normalizeValue,
  parseTimeArg,
  resolveNames,
} from '@/lib/agent-args';

describe('asBool', () => {
  it('accepts booleans, numbers and common strings', () => {
    expect(asBool(true, 'x')).toBe(true);
    expect(asBool('false', 'x')).toBe(false);
    expect(asBool('TRUE', 'x')).toBe(true);
    expect(asBool('no', 'x')).toBe(false);
    expect(asBool(1, 'x')).toBe(true);
    expect(asBool(0, 'x')).toBe(false);
    expect(asBool(undefined, 'x', true)).toBe(true);
  });

  it('rejects anything else and requires a value without a fallback', () => {
    expect(() => asBool('maybe', 'open')).toThrow(/open must be true or false/);
    expect(() => asBool(2, 'open')).toThrow(/open must be/);
    expect(() => asBool(undefined, 'open')).toThrow(/open is required/);
  });
});

describe('asPositiveNumber', () => {
  it('accepts numbers and numeric strings', () => {
    expect(asPositiveNumber(600, 'w')).toBe(600);
    expect(asPositiveNumber('600', 'w')).toBe(600);
    expect(asPositiveNumber('420px', 'w')).toBe(420);
    expect(() => asPositiveNumber('wide', 'w')).toThrow(/w must be a positive number/);
    expect(() => asPositiveNumber(0, 'w')).toThrow(/positive/);
  });
});

describe('resolveNames', () => {
  const sources = ['payments.jsonl', 'gateway.jsonl', 'checkout.jsonl', 'Apache_2k.log'];

  it('matches exact, case-insensitive, stem, prefix and substring names with notes', () => {
    const r = resolveNames(
      ['payments', 'GATEWAY.JSONL', 'apache_2k', 'check', 'teway'],
      sources,
      'source'
    );
    expect(r.resolved).toEqual([
      'payments.jsonl',
      'gateway.jsonl',
      'Apache_2k.log',
      'checkout.jsonl',
    ]);
    expect(r.notes).toContain('read source "payments" as "payments.jsonl"');
    expect(r.unknown).toEqual([]);
    expect(r.ambiguous).toEqual([]);
  });

  it('reports unknown and ambiguous names', () => {
    const r = resolveNames(['billing', 'jsonl'], sources, 'source');
    expect(r.unknown).toEqual(['billing']);
    expect(r.ambiguous[0].name).toBe('jsonl');
    expect(r.ambiguous[0].candidates).toHaveLength(3);
  });

  it('never matches one dotted name to another by stem', () => {
    expect(
      resolveNames(['user.email'], ['user.id'], 'field', { substring: false }).unknown
    ).toEqual(['user.email']);
    expect(resolveNames(['payments.log'], ['payments.jsonl'], 'source').unknown).toEqual([
      'payments.log',
    ]);
    expect(
      resolveNames(['user'], ['user.id'], 'field', { stem: false, substring: false }).resolved
    ).toEqual(['user.id']);
  });

  it('can skip substring matching', () => {
    expect(resolveNames(['essage'], ['message'], 'column', { substring: false }).unknown).toEqual([
      'essage',
    ]);
  });
});

describe('closestNames', () => {
  it('suggests near names first', () => {
    expect(closestNames('mesage', ['level', 'message', 'status'])).toEqual(['message']);
    expect(closestNames('msg', ['level', 'message', 'status'])).toEqual([]);
    expect(closestNames('stat', ['level', 'message', 'status'])[0]).toBe('status');
  });
});

describe('normalizeRelative', () => {
  it('keeps presets as they are', () => {
    expect(normalizeRelative('last-7-days')).toEqual({ kind: 'preset', value: 'last-7-days' });
  });

  it.each([
    ['1h', 'last-60-minutes'],
    ['last hour', 'last-60-minutes'],
    ['last 15 minutes', 'last-15-minutes'],
    ['last_24_hours', 'last-24-hours'],
    ['24h', 'last-24-hours'],
    ['1d', 'last-24-hours'],
    ['past week', 'last-7-days'],
    ['30 days', 'last-30-days'],
    ['today', 'last-24-hours'],
    ['all', 'all-time'],
    ['all time', 'all-time'],
    ['ytd', 'year-to-date'],
    ['1y', 'last-1-year'],
    ['0.5h', 'last-30-minutes'],
  ])('reads %s as %s and says so', (raw, preset) => {
    const r = normalizeRelative(raw);
    expect(r).toMatchObject({ kind: 'preset', value: preset });
    expect(r && 'note' in r && r.note).toMatch(new RegExp(preset));
  });

  it('falls back to a custom range when no preset fits', () => {
    expect(normalizeRelative('2h')).toMatchObject({ kind: 'custom', count: 2, unit: 'hours' });
    expect(normalizeRelative('last 90 minutes')).toMatchObject({
      kind: 'custom',
      count: 90,
      unit: 'minutes',
    });
  });

  it('returns null for what it cannot read', () => {
    expect(normalizeRelative('last eon')).toBeNull();
    expect(normalizeRelative('yesterday at noon')).toBeNull();
  });
});

describe('parseTimeArg', () => {
  it('reads RFC3339 and Unix milliseconds without notes', () => {
    expect(parseTimeArg('2026-10-28T10:00:00Z', 'start')).toEqual({
      date: new Date('2026-10-28T10:00:00Z'),
    });
    expect(parseTimeArg(1735776000000, 'end').date.getTime()).toBe(1735776000000);
  });

  it('reads Unix seconds, zone-less times and dates, noting the assumption', () => {
    const secs = parseTimeArg('1735776000', 'start');
    expect(secs.date.getTime()).toBe(1735776000000);
    expect(secs.note).toMatch(/Unix seconds/);
    const local = parseTimeArg('2026-10-28 10:15', 'start');
    expect(local.date.toISOString()).toBe('2026-10-28T10:15:00.000Z');
    expect(local.note).toMatch(/assumed UTC/);
    expect(parseTimeArg('2026-10-28', 'start').date.toISOString()).toBe('2026-10-28T00:00:00.000Z');
    const end = parseTimeArg('2026-10-28', 'end', { end: true });
    expect(end.date.toISOString()).toBe('2026-10-28T23:59:59.999Z');
    expect(end.note).toMatch(/end of that day/);
  });

  it('rejects garbage', () => {
    expect(() => parseTimeArg('soon', 'start')).toThrow(/start is not a valid time/);
    expect(() => parseTimeArg({}, 'start')).toThrow(/valid time/);
  });
});

describe('normalizeQuery', () => {
  it('leaves a clean query alone', () => {
    expect(normalizeQuery('+level:"error" timeout')).toEqual({
      query: '+level:"error" timeout',
      notes: [],
    });
  });

  it('unwraps a quoted field query but keeps a quoted phrase', () => {
    expect(normalizeQuery('"level:ERROR"').query).toBe('level:ERROR');
    expect(normalizeQuery('\'level:"ERROR"\'').query).toBe('level:"ERROR"');
    expect(normalizeQuery('"connection refused"')).toEqual({
      query: '"connection refused"',
      notes: [],
    });
  });

  it('keeps quoted phrases that merely contain a colon', () => {
    for (const phrase of ['"db1:5432"', '"10:18:04"', '"http://host/x"']) {
      expect(normalizeQuery(phrase)).toEqual({ query: phrase, notes: [] });
    }
    // With the field list known, only real fields are unwrapped.
    expect(normalizeQuery('"host:db1"', { fields: ['level'] }).query).toBe('"host:db1"');
    expect(normalizeQuery('"Level:ERROR"', { fields: ['level'] }).query).toBe('Level:ERROR');
  });

  it('fixes single-quoted values, line breaks and curly quotes', () => {
    const r = normalizeQuery("level:'ERROR'\n  +service:'pay ments'");
    expect(r.query).toBe('level:"ERROR" +service:"pay ments"');
    expect(r.notes).toEqual([
      'removed line breaks from the query',
      'changed single-quoted values to double quotes',
    ]);
    expect(normalizeQuery('level:“ERROR”').query).toBe('level:"ERROR"');
  });
});

describe('normalizeValue', () => {
  it('strips quotes around a value', () => {
    expect(normalizeValue("'ERROR'")).toEqual({
      value: 'ERROR',
      note: "removed the quotes around value 'ERROR'",
    });
    expect(normalizeValue('ERROR')).toEqual({ value: 'ERROR' });
  });

  it('never changes text inside quoted phrases or regex literals', () => {
    for (const q of [
      'message:"it\u2019s down"',
      'message:"a  b"',
      'message:"run user:\'bob\' failed"',
      'message:"line1\nline2"',
      "path:/a  b'c/ timeout",
    ]) {
      expect(normalizeQuery(q).query).toBe(q);
    }
    // Outside text is still tidied around a protected phrase.
    expect(normalizeQuery('a   message:"x  y"   level:\'E\'').query).toBe(
      'a message:"x  y" level:"E"'
    );
  });

  it('keeps a quoted phrase that starts with a field-looking word', () => {
    expect(normalizeQuery('"user:alice logged in"').query).toBe('"user:alice logged in"');
    expect(normalizeQuery('"level:ERROR +host:db1"').query).toBe('level:ERROR +host:db1');
  });
});
