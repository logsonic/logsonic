import { describe, expect, it } from 'vitest';

import type { AgentTurn } from '@/stores/useAgentStore';

import { buildEvidenceIndex, evidenceStep, matchEvidence } from '@/lib/agent-evidence';
import { deriveSuggestions, nextLineSuggestion } from '@/lib/agent-suggest';

const window = { start_time: '2026-10-28T10:00:00Z', end_time: '2026-10-28T10:30:00Z' };

const finished = (items: AgentTurn['items'], answer = 'Done.'): AgentTurn => ({
  user: 'q',
  items,
  answer,
  pending: false,
  startedAt: 0,
  finishedAt: 1,
});

const investigation = finished([
  {
    kind: 'step',
    step: {
      id: 'q1',
      tool: 'query_logs',
      status: 'done',
      input: { query: 'level:ERROR', source: 'payments.jsonl', ...window },
      output: {
        total_count: 2,
        logs: [
          {
            timestamp: '2026-10-28T10:18:00Z',
            level: 'ERROR',
            trace_id: 'order-023',
            status: 503,
            message:
              'Upstream 10.0.4.17:8443 refused the connection after the pool reached its limit of 50 active',
            _src: 'payments.jsonl',
          },
        ],
      },
    },
  },
]);

describe('evidence links', () => {
  const index = buildEvidenceIndex(investigation);

  it('links identifiers the tools saw, as a field search inside the turn window', () => {
    expect(matchEvidence('order-023', index)).toEqual({
      kind: 'search',
      label: 'order-023',
      view: {
        query: 'trace_id:"order-023"',
        sources: ['payments.jsonl'],
        start: window.start_time,
        end: window.end_time,
      },
    });
    expect(matchEvidence('status:503', index)?.view.query).toBe('status:503');
    expect(matchEvidence('level:ERROR', index)?.view.query).toBe('level:"ERROR"');
  });

  it('links IPs found inside messages as a phrase search and source names as a source switch', () => {
    expect(matchEvidence('10.0.4.17:8443', index)?.view.query).toBe('"10.0.4.17:8443"');
    expect(matchEvidence('payments.jsonl', index)?.view).toMatchObject({
      query: '',
      sources: ['payments.jsonl'],
    });
  });

  it('jumps to a small window around times, reading HH:MM as UTC on the window date', () => {
    expect(matchEvidence('10:18', index)).toEqual({
      kind: 'time',
      label: '10:18',
      view: {
        query: '',
        sources: ['payments.jsonl'],
        start: '2026-10-28T10:13:00.000Z',
        end: '2026-10-28T10:23:00.000Z',
      },
    });
    expect(matchEvidence('2026-10-28T10:18:00Z', index)?.kind).toBe('time');
    // Far outside the window: left plain.
    expect(matchEvidence('23:59', index)).toBeNull();
  });

  it('leaves anything the tools never saw plain', () => {
    expect(matchEvidence('order-999', index)).toBeNull();
    expect(matchEvidence('max_connections', index)).toBeNull();
    expect(matchEvidence('50', index)).toBeNull();
    expect(matchEvidence('trace_id:order-999', index)).toBeNull();
  });

  it('maps facet values to their field and leaves summary keys as phrases', () => {
    const facetTurn = finished([
      {
        kind: 'step',
        step: {
          id: 'f1',
          tool: 'facet_logs',
          status: 'done',
          input: { query: '', sort: 'rare', ...window },
          output: { fields: [{ field: 'service', top: [{ value: 'payments', count: 8 }] }] },
        },
      },
      {
        kind: 'step',
        step: {
          id: 'c1',
          tool: 'compare_windows',
          status: 'done',
          input: {},
          output: { level_changes: [{ key: 'ERROR', baseline: 0, incident: 6 }] },
        },
      },
    ]);
    const facetIndex = buildEvidenceIndex(facetTurn);
    expect(matchEvidence('payments', facetIndex)?.view.query).toBe('service:"payments"');
    expect(matchEvidence('ERROR', facetIndex)?.view.query).toBe('"ERROR"');
    expect(matchEvidence('rare', facetIndex)?.view.query).toBe('"rare"');
    expect(matchEvidence('key:ERROR', facetIndex)).toBeNull();
  });

  it('picks the last step with a time window as the turn evidence', () => {
    expect(evidenceStep(investigation)?.id).toBe('q1');
    expect(evidenceStep(finished([]))).toBeNull();
  });
});

describe('follow-up suggestions', () => {
  it('turns an askable Next line into a chip', () => {
    expect(
      nextLineSuggestion('Summary.\n\nNext: compare the error rate with the hour before.')
    ).toBe('Compare the error rate with the hour before');
    expect(nextLineSuggestion('**Next:** What changed in checkout at 10:17?')).toBe(
      'What changed in checkout at 10:17?'
    );
    expect(nextLineSuggestion('Next: say whether to open a workspace.')).toBeNull();
    expect(nextLineSuggestion('No next line here.')).toBeNull();
  });

  it('derives only follow-ups that fit the steps used', () => {
    expect(deriveSuggestions(investigation)).toEqual([
      'What happened just before the first error?',
      'Compare with the hour before',
      'Save this as a view',
    ]);
    const withNext = { ...investigation, answer: 'Found it.\nNext: check the gateway logs.' };
    expect(deriveSuggestions(withNext)[0]).toBe('Check the gateway logs');
    expect(deriveSuggestions(withNext)).toHaveLength(3);
    expect(deriveSuggestions(finished([], 'Hello.'))).toEqual([]);
    expect(deriveSuggestions({ ...investigation, pending: true })).toEqual([]);
  });
});
