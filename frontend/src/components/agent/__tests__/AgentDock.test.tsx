import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { runStatusParts } from '../RunStatus';

import { resetRun, useAgentRun } from '@/lib/agent-run';
import Agent from '@/pages/Agent';
import { cancelAgentStorage, useAgentStore } from '@/stores/useAgentStore';
import { useSystemInfoStore } from '@/stores/useSystemInfoStore';

const applyStepView = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@/lib/agent-view', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent-view')>()),
  applyStepView,
}));

const json = (value: unknown, status = 200) =>
  ({
    ok: status < 400,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => value,
  }) as Response;

/** A stream the test feeds event by event. */
const liveStream = (signal?: AbortSignal | null) => {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  signal?.addEventListener('abort', () =>
    controller.error(new DOMException('Aborted', 'AbortError'))
  );
  return {
    response: {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body,
    } as Response,
    push: (name: string, data: unknown) =>
      controller.enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)),
    close: () => controller.close(),
  };
};

const sse = (events: Array<[string, unknown]>) => {
  const stream = liveStream();
  events.forEach(([name, data]) => stream.push(name, data));
  stream.close();
  return stream.response;
};

type Live = ReturnType<typeof liveStream>;

/** Route fetches: status is always available; each chat call takes the next scripted reply. */
const routeFetch = (chats: Array<(signal?: AbortSignal | null) => Response | Live>) => {
  const lives: Live[] = [];
  const calls: unknown[] = [];
  vi.mocked(fetch).mockImplementation((url, options) => {
    const path = String(url);
    if (path.endsWith('/agent/status'))
      return Promise.resolve(json({ available: true, model: 'm' }));
    if (path.endsWith('/agent/approve')) return Promise.resolve(json({ status: 'approved' }));
    if (path.endsWith('/agent/chat')) {
      calls.push(JSON.parse(String(options?.body)));
      const next = chats.shift();
      if (!next) throw new Error('unexpected chat');
      const reply = next(options?.signal);
      if ('push' in reply) {
        lives.push(reply);
        return Promise.resolve(reply.response);
      }
      return Promise.resolve(reply);
    }
    throw new Error(`Unexpected fetch ${path}`);
  });
  return { lives, calls };
};

const renderDock = () =>
  render(
    <MemoryRouter>
      <Agent />
    </MemoryRouter>
  );

const ask = (text: string) => {
  fireEvent.change(screen.getByLabelText('Message the agent'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
};

const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

const finishedTurn = {
  step: {
    id: 'q1',
    tool: 'query_logs',
    input: {
      query: 'level:ERROR',
      source: 'payments.jsonl',
      start_time: '2026-10-28T10:00:00Z',
      end_time: '2026-10-28T10:30:00Z',
    },
    output: {
      total_count: 2,
      logs: [
        {
          timestamp: '2026-10-28T10:18:00Z',
          level: 'ERROR',
          trace_id: 'order-023',
          message: 'Pool exhausted',
        },
      ],
    },
    ms: 35,
  },
};

beforeEach(() => {
  resetRun();
  cancelAgentStorage();
  localStorage.clear();
  applyStepView.mockClear();
  useAgentStore.setState({
    sessions: [],
    activeId: null,
    viewStepId: null,
    approvedInvestigations: {},
    grantRevisions: {},
  });
  useSystemInfoStore.setState({ systemInfo: null });
  vi.stubGlobal('fetch', vi.fn());
});

describe('a running turn outlives the dock', () => {
  it('keeps streaming after the dock unmounts and shows the result when it reopens', async () => {
    const { lives, calls } = routeFetch([(signal) => liveStream(signal)]);
    const { unmount } = renderDock();
    await screen.findByText('m');
    ask('Find errors');
    await waitFor(() => expect(lives).toHaveLength(1));
    expect(document.documentElement.getAttribute('data-agent-activity')).toBe('running');
    unmount();
    await act(async () => {
      lives[0].push('text', { round: 0, delta: 'Still here.' });
      lives[0].push('done', { answer: 'Still here.', steps: [] });
      lives[0].close();
    });
    await waitFor(() => expect(useAgentRun.getState().sessionId).toBeNull());
    expect(document.documentElement.hasAttribute('data-agent-activity')).toBe(false);
    const turn = useAgentStore.getState().sessions[0].turns[0];
    expect(turn.answer).toBe('Still here.');
    expect(turn.error).toBeUndefined();
    renderDock();
    expect(await screen.findByText('Still here.')).toBeTruthy();
    expect(calls).toHaveLength(1);
    // The finished turn was written at once, without waiting for the debounce.
    expect(
      JSON.parse(localStorage.getItem('logsonic-agent')!).state.sessions[0].turns[0].answer
    ).toBe('Still here.');
  });

  it('keeps a pending approval across unmount and still needs a click', async () => {
    const { lives } = routeFetch([(signal) => liveStream(signal)]);
    const { unmount } = renderDock();
    await screen.findByText('m');
    ask('Import my logs');
    await waitFor(() => expect(lives).toHaveLength(1));
    await act(async () =>
      lives[0].push('approval_required', {
        id: 'cap-1',
        tool: 'ingest_local',
        input: { path: '/var/log/app' },
        reason: 'Reads files from disk',
      })
    );
    const card = await screen.findByRole('region', { name: 'Tool approval required' });
    expect(card.textContent).toContain(
      'Read log files from /var/log/app on this computer and import them.'
    );
    expect(document.activeElement).toBe(card);
    unmount();
    expect(document.documentElement.getAttribute('data-agent-activity')).toBe('approval');
    renderDock();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve once' }));
    await waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/agent/approve'))
      ).toBe(true)
    );
    await act(async () => {
      lives[0].push('done', { answer: 'Imported.', steps: [] });
      lives[0].close();
    });
    expect(await screen.findByText('Imported.')).toBeTruthy();
  });
});

describe('live status and stopping', () => {
  it('shows what the run is doing, then a neutral stopped state on Esc anywhere in the dock', async () => {
    const { lives } = routeFetch([(signal) => liveStream(signal)]);
    const { container } = renderDock();
    await screen.findByText('m');
    ask('Find errors');
    await waitFor(() => expect(lives).toHaveLength(1));
    await act(async () => {
      lives[0].push('round', { round: 1, max_rounds: 8 });
      lives[0].push('usage', { round: 0, input_tokens: 900, output_tokens: 60, ms: 3000 });
      lives[0].push('text', { round: 1, delta: 'Partial findings' });
      lives[0].push('step_start', {
        id: 's1',
        tool: 'query_logs',
        input: { query: 'level:ERROR' },
      });
    });
    expect(await screen.findByText('Running search logs')).toBeTruthy();
    expect(container.querySelector('.ls-run-meta')?.textContent).toContain('round 2 of 8');
    expect(container.querySelector('.ls-run-meta')?.textContent).toContain('20 tokens/s');
    // The thread is not a live region; the status line is.
    expect(container.querySelector('.ls-agent-thread')?.getAttribute('aria-live')).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Past investigations' }), {
      key: 'Escape',
    });
    expect(await screen.findByText('Stopped.')).toBeTruthy();
    expect(container.querySelector('.ls-turn-error')).toBeNull();
    expect(container.querySelector('.ls-turn-stopped')).toBeTruthy();
    expect(container.querySelector('.ls-turn-meta')).toBeTruthy();
    expect(screen.getByText('Partial findings')).toBeTruthy();
    expect(useAgentStore.getState().sessions[0].turns[0].stopped).toBe(true);
  });

  it('flags a long silence as still waiting for the model', () => {
    const turn = { user: 'q', items: [], pending: true, startedAt: 0 };
    expect(runStatusParts(turn, 5_000, false, 1).stalled).toBe(false);
    expect(runStatusParts(turn, 25_000, false, 1)).toMatchObject({
      stalled: true,
      elapsed: '25 s',
      activity: 'Starting',
    });
    expect(runStatusParts(turn, 25_000, true, 1).stalled).toBe(false);
  });
});

describe('a finished turn', () => {
  const finish = async (extra: Record<string, unknown> = {}, answer?: string) => {
    const text =
      answer ??
      'Trace `order-023` failed at `10:18`; `max_connections` was hit.\n\nNext: compare checkout with gateway.';
    routeFetch([
      () =>
        sse([
          ['thinking', { round: 0, delta: 'Check the errors first.' }],
          ['step_start', { id: 'q1', tool: 'query_logs', input: finishedTurn.step.input }],
          ['step', finishedTurn.step],
          ['notice', { kind: 'retry', message: 'The model call was retried once.' }],
          ['text', { round: 1, delta: text }],
          [
            'done',
            {
              answer: text,
              steps: [],
              stats: {
                elapsed_ms: 6000,
                input_tokens: 3000,
                output_tokens: 200,
                context_tokens: 3000,
                context_window: 8192,
              },
              grounding: { checked: 3, unverified: ['max_connections'] },
              partial: true,
              ...extra,
            },
          ],
        ]),
      () => sse([['done', { answer: 'Second answer.', steps: [] }]]),
    ]);
    const view = renderDock();
    await screen.findByText('m');
    ask('Why did payments fail?');
    await screen.findByText(/failed at/);
    return view;
  };

  it('renders thinking apart from the answer, the trail result, notices and trust signals', async () => {
    const { container } = await finish();
    expect(screen.getByText('Thought for 1 s')).toBeTruthy();
    expect(container.querySelector('.ls-agent-md')?.textContent).not.toContain(
      'Check the errors first.'
    );
    expect(screen.getByText('The model call was retried once.')).toBeTruthy();
    expect(screen.getByText('35 ms')).toBeTruthy();
    expect(screen.getByText('Partial answer')).toBeTruthy();
    expect(screen.getByText(/1 figure was not found in the tool results/)).toBeTruthy();
    const meta = container.querySelector('.ls-turn-meta')!;
    expect(meta.textContent).toContain('6.0 s, 1 action, 3,200 tokens');
    expect(
      within(meta as HTMLElement).getByRole('img', { name: 'Context 3,000 of 8,192 tokens' })
    ).toBeTruthy();
    // The expanded step shows sample rows, not JSON.
    fireEvent.click(screen.getByText('Search logs').closest('summary')!);
    expect(screen.getByText('Pool exhausted')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show in table' })).toBeTruthy();
  });

  it('links evidence in the answer to the table and leaves unknown code plain', async () => {
    await finish();
    fireEvent.click(screen.getByRole('button', { name: /Search the table for order-023/ }));
    await waitFor(() => expect(applyStepView).toHaveBeenCalledTimes(1));
    expect(applyStepView.mock.calls[0][0]).toMatchObject({
      query: 'trace_id:"order-023"',
      sources: ['payments.jsonl'],
      start: '2026-10-28T10:00:00Z',
    });
    fireEvent.click(screen.getByRole('button', { name: /Show the table around 10:18/ }));
    await waitFor(() => expect(applyStepView).toHaveBeenCalledTimes(2));
    expect(applyStepView.mock.calls[1][0]).toMatchObject({ start: '2026-10-28T10:13:00.000Z' });
    expect(screen.queryByRole('button', { name: /max_connections/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Show evidence in table/ }));
    await waitFor(() => expect(applyStepView).toHaveBeenCalledTimes(3));
    expect(useAgentStore.getState().viewStepId).toBe('q1');
  });

  it('closes the dock on Show in table when docked in overlay mode above 820px', async () => {
    useAgentStore.setState({ panelOpen: true });
    const overlay = document.createElement('aside');
    overlay.className = 'ls-agent-dock is-overlay';
    document.body.appendChild(overlay);
    try {
      await finish();
      fireEvent.click(screen.getByRole('button', { name: 'Show in table' }));
      await waitFor(() => expect(useAgentStore.getState().panelOpen).toBe(false));
    } finally {
      overlay.remove();
    }
  });

  it('offers follow-ups that send, and regenerate replaces the last answer', async () => {
    await finish();
    const chips = within(screen.getByLabelText('Suggested follow-ups')).getAllByRole('button');
    expect(chips.map((chip) => chip.textContent)).toEqual([
      'Compare checkout with gateway',
      'What happened just before the first error?',
      'Compare with the hour before',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    expect(await screen.findByText('Second answer.')).toBeTruthy();
    const turns = useAgentStore.getState().sessions[0].turns;
    expect(turns).toHaveLength(1);
    expect(turns[0].user).toBe('Why did payments fail?');
  });

  it('edits the last question and resends it in place', async () => {
    await finish();
    fireEvent.click(screen.getByRole('button', { name: 'Edit question' }));
    const box = screen.getByLabelText('Message the agent') as HTMLTextAreaElement;
    expect(box.value).toBe('Why did payments fail?');
    fireEvent.change(box, { target: { value: 'Why did checkout fail?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText('Second answer.')).toBeTruthy();
    const turns = useAgentStore.getState().sessions[0].turns;
    expect(turns.map((turn) => turn.user)).toEqual(['Why did checkout fail?']);
  });
});

describe('composer menus', () => {
  it('runs a slash command from the keyboard and Esc closes the menu', async () => {
    const { calls } = routeFetch([() => sse([['done', { answer: 'Spike found.', steps: [] }]])]);
    renderDock();
    await screen.findByText('m');
    const box = screen.getByLabelText('Message the agent');
    fireEvent.change(box, { target: { value: '/', selectionStart: 1 } });
    expect(screen.getByRole('listbox', { name: 'Quick actions' })).toBeTruthy();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.change(box, { target: { value: '/sp', selectionStart: 3 } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await screen.findByText('Spike found.')).toBeTruthy();
    expect((calls[0] as { messages: Array<{ content: string }> }).messages[0].content).toBe(
      'Find the biggest spike and explain what caused it.'
    );
  });

  it('completes source names after @', async () => {
    routeFetch([]);
    useSystemInfoStore.setState({
      systemInfo: {
        storage_info: {
          sources: [
            { name: 'payments.jsonl', rows: 24 },
            { name: 'gateway.jsonl', rows: 9 },
          ],
        },
      },
    });
    renderDock();
    await screen.findByText('m');
    const box = screen.getByLabelText('Message the agent') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'errors in @gat', selectionStart: 14 } });
    const options = screen.getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['@gateway.jsonl']);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(box.value).toBe('errors in @gateway.jsonl ');
  });

  it('shows indexed sources and starters that name them', async () => {
    routeFetch([]);
    useSystemInfoStore.setState({
      systemInfo: {
        storage_info: {
          sources: [
            { name: 'payments.jsonl', rows: 24000 },
            { name: 'gateway.jsonl', rows: 9 },
          ],
        },
      },
    });
    renderDock();
    await screen.findByText('m');
    expect(
      within(screen.getByLabelText('Indexed sources')).getByText('payments.jsonl')
    ).toBeTruthy();
    expect(screen.getByText('24.0k rows')).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: 'What errors stand out in payments.jsonl, and when did they start?',
      })
    ).toBeTruthy();
  });
});

describe('history', () => {
  const seed = () => {
    const now = Date.now();
    const make = (id: string, title: string) => ({
      id,
      title,
      createdAt: now,
      updatedAt: now,
      turns: [
        {
          id: `${id}-t`,
          user: title,
          items: [],
          answer: `Answer ${id}`,
          pending: false,
          startedAt: now,
          finishedAt: now,
        },
      ],
    });
    useAgentStore.setState({
      sessions: [
        make('a', 'Checkout errors'),
        make('b', 'Gateway latency'),
        make('c', 'Payments spike'),
        make('d', 'Auth failures'),
      ],
      activeId: 'a',
    });
  };

  it('filters, renames, deletes with undo and exports', async () => {
    seed();
    routeFetch([]);
    const createObjectURL = vi.fn(() => 'blob:x');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    renderDock();
    await screen.findByText('m');
    fireEvent.click(screen.getByRole('button', { name: 'Past investigations' }));
    fireEvent.change(screen.getByPlaceholderText('Filter investigations'), {
      target: { value: 'pay' },
    });
    expect(screen.getAllByRole('button', { name: /^Delete / })).toHaveLength(1);
    fireEvent.change(screen.getByPlaceholderText('Filter investigations'), {
      target: { value: '' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Rename Gateway latency' }));
    const input = screen.getByLabelText('Investigation name');
    fireEvent.change(input, { target: { value: 'Gateway 502s' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useAgentStore.getState().sessions[1]).toMatchObject({
      title: 'Gateway 502s',
      renamed: true,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete Payments spike' }));
    expect(useAgentStore.getState().sessions.map((s) => s.id)).toEqual(['a', 'b', 'd']);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(useAgentStore.getState().sessions.map((s) => s.id)).toEqual(['a', 'b', 'c', 'd']);

    fireEvent.click(screen.getByRole('button', { name: 'Export Checkout errors as Markdown' }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('button', { name: /^Checkout errors/ }).getAttribute('aria-current')
    ).toBe('true');
  });

  it('clears a status error after a later successful check', async () => {
    let fail = true;
    vi.mocked(fetch).mockImplementation(() =>
      fail
        ? Promise.reject(new Error('connection refused'))
        : Promise.resolve(json({ available: true, model: 'back' }))
    );
    renderDock();
    expect(await screen.findByText('Status unavailable')).toBeTruthy();
    expect(screen.getByText(/Cannot reach the agent: connection refused/)).toBeTruthy();
    fail = false;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(await screen.findByText('back')).toBeTruthy();
    expect(screen.queryByText(/Cannot reach the agent/)).toBeNull();
    await flush();
  });
});
