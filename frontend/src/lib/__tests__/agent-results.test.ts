import { describe, expect, it } from 'vitest';

import type { AgentStep } from '@/stores/useAgentStore';

import { compactOutput, parseOutput, plainError, stepResult } from '@/lib/agent-results';

const done = (tool: string, output: unknown, input: Record<string, unknown> = {}): AgentStep => ({
  id: 'x',
  tool,
  input,
  output,
  status: 'done',
});

const row = (i: number, level = 'ERROR') => ({
  _id: `id-${i}`,
  _raw: `{"timestamp":"2026-10-28T10:1${i}:00Z","level":"${level}","message":"Pool exhausted ${i}"}`,
  _src: 'payments.jsonl',
  timestamp: `2026-10-28T10:1${i}:00Z`,
  level,
  message: `Pool exhausted ${i}`,
  trace_id: `order-0${i}`,
});

describe('stepResult', () => {
  it('draws a histogram from old bucket objects and new compact counts', () => {
    const old = stepResult(
      done('log_histogram', {
        bucket_seconds: 60,
        total_count: 9,
        buckets: [
          { start: '2026-10-28T10:17:00Z', count: 1 },
          { start: '2026-10-28T10:18:00Z', count: 6 },
          { start: '2026-10-28T10:19:00Z', count: 2 },
        ],
      })
    );
    expect(old).toMatchObject({ kind: 'histogram', counts: [1, 6, 2], total: 9 });
    expect(old?.kind === 'histogram' && old.peak).toEqual({ count: 6, at: '2026-10-28T10:18:00Z' });
    const compact = stepResult(
      done('log_histogram', {
        start: '2026-10-28T10:00:00Z',
        bucket_seconds: 60,
        counts: [0, 3, 1],
      })
    );
    expect(compact).toMatchObject({ kind: 'histogram', counts: [0, 3, 1], total: 4 });
    expect(compact?.kind === 'histogram' && compact.peak?.at).toBe('2026-10-28T10:01:00.000Z');
  });

  it('ranks facet values per field, top five, from top or values', () => {
    const result = stepResult(
      done('facet_logs', {
        total_count: 30,
        fields: [
          {
            field: 'level',
            top: [
              { value: 'ERROR', count: 18 },
              { value: 'WARN', count: 3 },
            ],
          },
          {
            name: 'service',
            values: Array.from({ length: 8 }, (_, i) => ({ value: `s${i}`, count: 8 - i })),
          },
          { field: 'empty', top: [] },
        ],
      })
    );
    expect(result?.kind).toBe('facets');
    if (result?.kind !== 'facets') return;
    expect(result.fields.map((f) => f.field)).toEqual(['level', 'service']);
    expect(result.fields[1].values).toHaveLength(5);
    expect(result.fields[0].values[0]).toEqual({ value: 'ERROR', count: 18 });
  });

  it('shows three sample rows for query, context and analyze in old and compact shapes', () => {
    const query = stepResult(
      done('query_logs', { total_count: 18, returned: 5, logs: [0, 1, 2, 3, 4].map((i) => row(i)) })
    );
    expect(query).toMatchObject({ kind: 'rows', total: 18, returned: 5 });
    if (query?.kind !== 'rows') return;
    expect(query.rows).toHaveLength(3);
    expect(query.rows[0]).toEqual({
      time: '2026-10-28T10:10:00Z',
      level: 'ERROR',
      message: 'Pool exhausted 0',
      source: 'payments.jsonl',
    });
    // Compact rows have no _raw and may have no message field.
    const compact = stepResult(
      done('log_context', { total_count: 1, logs: [{ ts: '10:00', status: 503, path: '/pay' }] })
    );
    expect(compact?.kind === 'rows' && compact.rows[0]).toEqual({
      time: '10:00',
      level: undefined,
      message: 'status=503 path=/pay',
      source: undefined,
    });
    const analyze = stepResult(
      done('analyze_logs', {
        total_count: 40,
        by_level: [
          { key: 'ERROR', count: 30 },
          { key: 'INFO', count: 10 },
        ],
        sample_logs: [row(1)],
      })
    );
    expect(analyze).toMatchObject({
      kind: 'rows',
      total: 40,
      levels: [
        { value: 'ERROR', count: 30 },
        { value: 'INFO', count: 10 },
      ],
    });
  });

  it('compares windows, lists sources, imports and patterns', () => {
    expect(
      stepResult(
        done('compare_windows', {
          baseline: { total_count: 2, per_minute: 0.1 },
          incident: { total_count: 12, per_minute: 0.8 },
          rate_ratio: 6,
          level_changes: [{ key: 'ERROR', baseline: 0, incident: 10 }],
        })
      )
    ).toEqual({
      kind: 'compare',
      baseline: { total: 2, perMinute: 0.1 },
      incident: { total: 12, perMinute: 0.8 },
      ratio: 6,
      changes: [{ key: 'ERROR', baseline: 0, incident: 10 }],
    });
    expect(
      stepResult(
        done('list_sources', {
          sources: [{ name: 'a.log', rows: 3, first_ts: 'x', last_ts: 'y' }, 'b.log'],
        })
      )
    ).toEqual({
      kind: 'sources',
      sources: [{ name: 'a.log', rows: 3, first: 'x', last: 'y' }, { name: 'b.log' }],
    });
    expect(
      stepResult(
        done('ingest_local', {
          imports: [
            { path: '/x/a.jsonl', rows_stored: 24, rows_failed: 0, source: 'a.jsonl' },
            { path: '/x/b.log', rows_stored: 10, rows_failed: 2 },
          ],
          skipped: [{ name: 'c.bin' }],
        })
      )
    ).toEqual({
      kind: 'ingest',
      files: [
        { name: 'a.jsonl', rows: 24, failed: 0 },
        { name: 'b.log', rows: 10, failed: 2 },
      ],
      rows: 34,
      skipped: 1,
    });
    const patterns = stepResult(
      done(
        'log_patterns',
        {
          distinct_patterns: 5,
          patterns: [
            { template: 'Pool nearing capacity <*>', count: 1 },
            { template: 'b', count: 2 },
          ],
        },
        { sort: 'rare' }
      )
    );
    expect(patterns).toMatchObject({ kind: 'patterns', order: 'rare', distinct: 5 });
  });

  it('summarizes UI acks, errors and unknown outputs, and parses string outputs', () => {
    expect(
      stepResult(
        done('ui_show_view', {
          status: 'applied',
          state: { result_count: 6, query: 'level:ERROR' },
        })
      )
    ).toEqual({
      kind: 'ui',
      text: '6 matching events on screen for level:ERROR',
    });
    // Newer acks put what the table shows first.
    expect(
      stepResult(
        done('ui_show_view', {
          status: 'applied',
          visible: { rows_total: 18, rows_on_page: 18, empty: false, still_loading: false },
          warnings: [],
          state: { result_count: 18 },
        })
      )
    ).toEqual({ kind: 'ui', text: '18 matching events on screen' });
    expect(
      stepResult(
        done('ui_set_query', { status: 'applied', visible: { rows_total: 0, empty: true } })
      )
    ).toEqual({ kind: 'ui', text: 'Applied; the table shows no rows.' });
    expect(stepResult(done('ui_set_time', { summary: 'Showing 10:00–10:30 UTC.' }))).toEqual({
      kind: 'ui',
      text: 'Showing 10:00–10:30 UTC.',
    });
    expect(stepResult({ ...done('query_logs', { error: 'bad query' }), status: 'error' })).toEqual({
      kind: 'error',
      text: 'Bad query.',
    });
    expect(
      stepResult(done('mystery', { found: 3, items: [1, 2], name: 'x', nested: { a: 1 } }))
    ).toEqual({
      kind: 'facts',
      pairs: [
        ['found', '3'],
        ['items', '2 items'],
        ['name', 'x'],
      ],
    });
    expect(stepResult(done('list_sources', JSON.stringify({ sources: ['a'] })))).toEqual({
      kind: 'sources',
      sources: [{ name: 'a' }],
    });
    expect(stepResult({ ...done('x', null), status: 'running' })).toBeNull();
    expect(parseOutput('not json')).toBe('not json');
  });

  it('puts long technical errors in plain words', () => {
    expect(
      plainError('Post "http://127.0.0.1:9/x": context deadline exceeded (Client.Timeout exceeded)')
    ).toBe('The tool ran out of time.');
    expect(plainError('no such source')).toBe('No such source.');
  });
});

describe('compactOutput', () => {
  it('keeps what the renderers need and marks the result', () => {
    const big = {
      total_count: 500,
      returned: 200,
      logs: Array.from({ length: 200 }, (_, i) => row(i % 10)),
      note: 'x'.repeat(1000),
    };
    const compact = compactOutput('query_logs', big) as Record<string, unknown>;
    expect(compact._truncated).toBe(true);
    expect(compact.total_count).toBe(500);
    expect((compact.logs as unknown[]).length).toBe(3);
    expect(JSON.stringify(compact)).not.toContain('_raw');
    expect(JSON.stringify(compact)).toContain('order-00');
    expect(JSON.stringify(compact).length).toBeLessThan(2000);
    // The compact copy still renders the same headline data.
    expect(stepResult(done('query_logs', compact))).toMatchObject({ kind: 'rows', total: 500 });
  });
});
