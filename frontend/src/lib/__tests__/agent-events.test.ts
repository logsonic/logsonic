import { describe, expect, it, vi } from 'vitest';

import type { AgentTurn } from '@/stores/useAgentStore';

import { parseAgentEvent } from '@/lib/agent-stream';
import { buildMessages, liveActivity, reduceTurn, stopTurn, turnText } from '@/lib/agent-turns';

const turn = (over: Partial<AgentTurn> = {}): AgentTurn => ({
  user: 'q',
  items: [],
  pending: true,
  startedAt: 0,
  ...over,
});

const ev = (name: string, data: unknown) => parseAgentEvent(name, JSON.stringify(data))!;

describe('parseAgentEvent: new events', () => {
  it('parses context, round, thinking, usage and notice', () => {
    expect(
      ev('context', {
        sources: 3,
        rows: 72,
        ui_connected: true,
        profile: 'compact',
        context_window: 32768,
      })
    ).toEqual({
      type: 'context',
      sources: 3,
      rows: 72,
      ui_connected: true,
      profile: 'compact',
      context_window: 32768,
    });
    expect(ev('round', { round: 2, max_rounds: 8 })).toEqual({
      type: 'round',
      round: 2,
      max_rounds: 8,
    });
    expect(ev('thinking', { round: 0, delta: 'hmm' })).toEqual({
      type: 'thinking',
      round: 0,
      delta: 'hmm',
    });
    expect(ev('usage', { round: 1, input_tokens: 900, output_tokens: 40, ms: 2000 })).toEqual({
      type: 'usage',
      round: 1,
      input_tokens: 900,
      output_tokens: 40,
      ms: 2000,
    });
    expect(ev('notice', { kind: 'retry', message: ' Retried the model call. ' })).toEqual({
      type: 'notice',
      kind: 'retry',
      message: 'Retried the model call.',
    });
  });

  it('drops malformed new events and keeps optional fields optional', () => {
    expect(parseAgentEvent('thinking', '{"round":1}')).toBeNull();
    expect(parseAgentEvent('notice', '{"kind":"retry"}')).toBeNull();
    expect(parseAgentEvent('step', '{"id":"x"}')).toBeNull();
    expect(parseAgentEvent('unknown_event', '{}')).toBeNull();
    expect(ev('usage', { round: 'x', input_tokens: -1 })).toMatchObject({ input_tokens: 0, ms: 0 });
  });

  it('reads stats, grounding and partial on done, and stats on error', () => {
    const done = ev('done', {
      answer: 'A',
      steps: [],
      stats: {
        rounds: 3,
        input_tokens: 5000,
        output_tokens: 300,
        elapsed_ms: 9000,
        bogus: 1,
        profile: 'full',
      },
      grounding: { checked: 5, unverified: ['42', '', 7, 'order-9'] },
      partial: true,
    });
    expect(done).toEqual({
      type: 'done',
      answer: 'A',
      steps: [],
      stats: {
        rounds: 3,
        input_tokens: 5000,
        output_tokens: 300,
        elapsed_ms: 9000,
        profile: 'full',
      },
      grounding: { checked: 5, unverified: ['42', 'order-9'] },
      partial: true,
    });
    expect(ev('done', { answer: 'B', steps: [] })).toEqual({
      type: 'done',
      answer: 'B',
      steps: [],
    });
    expect(ev('error', { error: 'limit', steps: [], stats: { rounds: 8 } })).toEqual({
      type: 'error',
      error: 'limit',
      steps: [],
      stats: { rounds: 8 },
    });
  });
});

describe('reduceTurn: new events', () => {
  it('records context, round and usage with tokens per second', () => {
    let t = reduceTurn(turn(), ev('context', { sources: 2, context_window: 8192 }));
    t = reduceTurn(t, ev('round', { round: 0, max_rounds: 6 }));
    t = reduceTurn(t, ev('usage', { round: 0, input_tokens: 1000, output_tokens: 50, ms: 2500 }));
    t = reduceTurn(t, ev('round', { round: 1 }));
    t = reduceTurn(t, ev('usage', { round: 1, input_tokens: 1200, output_tokens: 0, ms: 900 }));
    expect(t.context?.context_window).toBe(8192);
    expect(t.round).toBe(1);
    expect(t.maxRounds).toBe(6);
    expect(t.usage).toEqual({ input_tokens: 2200, output_tokens: 50, model_ms: 3400 });
    // A call that reports no output tokens keeps the last known rate.
    expect(t.lastRate).toBe(20);
  });

  it('keeps thinking out of the answer and times it', () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1000);
    let t = reduceTurn(turn(), ev('thinking', { round: 0, delta: 'Look at ' }));
    t = reduceTurn(t, ev('thinking', { round: 0, delta: 'errors.' }));
    now.mockReturnValue(7000);
    t = reduceTurn(t, ev('text', { round: 0, delta: 'Answer.' }));
    t = reduceTurn(t, ev('done', { answer: 'Answer.', steps: [] }));
    now.mockRestore();
    expect(t.items[0]).toEqual({
      kind: 'thinking',
      round: 0,
      text: 'Look at errors.',
      startedAt: 1000,
      ms: 6000,
    });
    expect(t.items[1]).toEqual({ kind: 'text', round: 0, text: 'Answer.' });
    expect(t.answer).toBe('Answer.');
  });

  it('adds notices to the trail without splitting the round’s prose', () => {
    let t = reduceTurn(turn(), ev('text', { round: 0, delta: 'Part one, ' }));
    t = reduceTurn(t, ev('notice', { kind: 'repaired', message: 'Repaired a tool call.' }));
    t = reduceTurn(t, ev('text', { round: 0, delta: 'part two.' }));
    expect(t.items).toEqual([
      { kind: 'text', round: 0, text: 'Part one, part two.' },
      { kind: 'notice', notice: 'repaired', message: 'Repaired a tool call.' },
    ]);
  });

  it('keeps step durations and done trust signals', () => {
    let t = reduceTurn(turn(), { type: 'step_start', id: 's', tool: 'query_logs', input: {} });
    t = reduceTurn(
      t,
      ev('step', { id: 's', tool: 'query_logs', input: {}, output: { total_count: 1 }, ms: 120 })
    );
    expect(t.items[0].kind === 'step' && t.items[0].step.ms).toBe(120);
    const done = reduceTurn(
      t,
      ev('done', {
        answer: 'x',
        steps: [],
        stats: { elapsed_ms: 4000, context_tokens: 3000, context_window: 8192 },
        grounding: { checked: 2, unverified: ['99'] },
        partial: true,
      })
    );
    expect(done.stats?.context_tokens).toBe(3000);
    expect(done.grounding?.unverified).toEqual(['99']);
    expect(done.partial).toBe(true);
    const failed = reduceTurn(t, ev('error', { error: 'limit', steps: [], stats: { rounds: 8 } }));
    expect(failed.stats?.rounds).toBe(8);
    expect(failed.error).toBe('limit');
  });
});

describe('stopTurn and history', () => {
  it('settles a stopped turn as neutral and keeps partial text', () => {
    let t = reduceTurn(turn(), ev('text', { round: 0, delta: 'Halfway' }));
    t = reduceTurn(t, { type: 'step_start', id: 's', tool: 'query_logs', input: {} });
    const stopped = stopTurn(t);
    expect(stopped.pending).toBe(false);
    expect(stopped.stopped).toBe(true);
    expect(stopped.error).toBeUndefined();
    expect(stopped.items[1].kind === 'step' && stopped.items[1].step.status).toBe('error');
    expect(turnText(stopped)).toBe('Halfway');
    expect(stopTurn(stopped)).toBe(stopped);
    const messages = buildMessages([stopped, turn({ user: 'next' })]);
    expect(messages[1].content).toContain('Halfway');
    expect(messages[1].content).toContain('(stopped by the user)');
    expect(messages[1].content).not.toContain('failed');
  });
});

describe('liveActivity', () => {
  it('says what the turn is doing', () => {
    expect(liveActivity(turn(), false)).toBe('Starting');
    expect(liveActivity(turn(), true)).toBe('Waiting for your approval');
    const running = reduceTurn(turn(), {
      type: 'step_start',
      id: 's',
      tool: 'log_histogram',
      input: {},
    });
    expect(liveActivity(running, false)).toBe('Running chart events over time');
    expect(liveActivity(reduceTurn(turn(), ev('thinking', { round: 0, delta: 'x' })), false)).toBe(
      'Thinking'
    );
    expect(liveActivity(reduceTurn(turn(), ev('text', { round: 0, delta: 'x' })), false)).toBe(
      'Writing the answer'
    );
  });
});
