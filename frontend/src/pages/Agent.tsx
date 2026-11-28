import { History, Plus, Settings, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router-dom';

import { ApprovalCard } from '@/components/agent/ApprovalCard';
import { Composer } from '@/components/agent/Composer';
import { EmptyState, SetupCard, type SourceSummary } from '@/components/agent/EmptyState';
import { HistoryList } from '@/components/agent/HistoryList';
import { TurnView, type TurnActions } from '@/components/agent/TurnView';
import { downloadSession } from '@/lib/agent-export';
import { isRunning, startRun, stopRun, useAgentRun } from '@/lib/agent-run';
import { fetchAgentStatus, type AgentStatus } from '@/lib/agent-stream';
import { plural } from '@/lib/agent-turns';
import { newId, useActiveSession, useAgentStore } from '@/stores/useAgentStore';
import { useSourcesStore } from '@/stores/useSourcesStore';
import { useSystemInfoStore } from '@/stores/useSystemInfoStore';
import './Agent.css';

function proxyEndpointNote(proxyUrl?: string): string {
  if (proxyUrl) {
    try {
      const parsed = new URL(proxyUrl);
      const host = parsed.hostname.toLowerCase();
      if (
        host &&
        host !== 'localhost' &&
        host !== '127.0.0.1' &&
        host !== '::1' &&
        host !== '[::1]'
      ) {
        return `Log excerpts the agent reads are sent to the configured model endpoint (${parsed.host}).`;
      }
    } catch {
      // Keep default copy when proxyUrl is not a valid URL.
    }
  }
  return 'Log excerpts the agent reads are sent to the model behind your local endpoint.';
}

const STARTERS: Record<string, string> = {
  errors: 'What errors stand out, and when did they start?',
  spike: 'Find the biggest spike and explain what caused it.',
  compare: 'Compare the last hour with the hour before it.',
};

/** Indexed sources with row counts and, when the sources panel loaded them, time spans. */
function useSources(): SourceSummary[] {
  const storage = useSystemInfoStore((state) => state.systemInfo?.storage_info);
  const catalog = useSourcesStore((state) => state.sources);
  return useMemo(() => {
    const spans = new Map(catalog.map((entry) => [entry.name, entry]));
    const list: SourceSummary[] = storage?.sources?.length
      ? storage.sources.map((entry) => ({ name: entry.name, rows: entry.rows }))
      : (storage?.source_names ?? []).map((name) => ({ name }));
    return list.map((source) => {
      const entry = spans.get(source.name);
      return {
        ...source,
        rows: source.rows ?? entry?.rows,
        first: entry?.first_ts,
        last: entry?.last_ts,
      };
    });
  }, [storage, catalog]);
}

/** Agent status, cleared after a later success and re-checked while it is down. */
function useAgentStatus(pending: boolean) {
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [statusError, setStatusError] = useState('');
  const [tick, setTick] = useState(0);
  const down = Boolean(statusError) || status?.available === false;

  // Load the status on open and again after each turn: the first turn is
  // what connects external MCP servers, so their tool count appears then.
  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    fetchAgentStatus(controller.signal)
      .then((next) => {
        setStatus(next);
        setStatusError('');
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setStatusError(error instanceof Error ? error.message : 'Status request failed.');
        }
      });
    return () => controller.abort();
  }, [pending, tick]);

  // While the agent is down, check again every 15 s and when the window regains focus.
  useEffect(() => {
    if (!down || pending) return;
    const again = () => setTick((value) => value + 1);
    const timer = window.setInterval(again, 15_000);
    window.addEventListener('focus', again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', again);
    };
  }, [down, pending]);

  return { status, statusError };
}

export default function Agent({
  onClose,
  onDataChanged,
}: {
  onClose?: () => void;
  onDataChanged?: () => void;
}) {
  const session = useActiveSession();
  const sessions = useAgentStore((state) => state.sessions);
  const activeId = useAgentStore((state) => state.activeId);
  const startTurn = useAgentStore((state) => state.startTurn);
  const updateLastTurn = useAgentStore((state) => state.updateLastTurn);
  const newSession = useAgentStore((state) => state.newSession);
  const approvedInvestigations = useAgentStore((state) => state.approvedInvestigations);
  const revokeInvestigation = useAgentStore((state) => state.revokeInvestigation);
  const runningSession = useAgentRun((state) => state.sessionId);
  const approval = useAgentRun((state) => state.approval);
  const navigate = useNavigate();
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [announce, setAnnounce] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  const sources = useSources();
  const sourceNames = useMemo(() => sources.map((source) => source.name), [sources]);

  const turns = useMemo(() => session?.turns ?? [], [session]);
  const pending = turns.some((turn) => turn.pending);
  const runningRequest = runningSession !== null;
  const { status, statusError } = useAgentStatus(pending || runningRequest);
  const unavailable = status?.available === false;
  const locked = pending || runningRequest || unavailable;

  // Announce a finished answer once (the thread itself is not a live region).
  const lastTurn = turns[turns.length - 1];
  const lastPending = Boolean(lastTurn?.pending);
  const wasPending = useRef(lastPending);
  useEffect(() => {
    if (wasPending.current && !lastPending && lastTurn) {
      setAnnounce(
        lastTurn.answer
          ? 'Answer ready.'
          : lastTurn.stopped
            ? 'Stopped.'
            : `The agent could not finish: ${lastTurn.error ?? ''}`
      );
    }
    wasPending.current = lastPending;
  }, [lastPending, lastTurn]);

  // Follow new content unless the reader scrolled up. Runs only when content changes.
  const lastItem = lastTurn?.items[lastTurn.items.length - 1];
  const contentKey = [
    activeId,
    turns.length,
    lastTurn?.items.length,
    lastItem?.kind === 'text' || lastItem?.kind === 'thinking' ? lastItem.text.length : 0,
    lastItem?.kind === 'step' ? lastItem.step.status : '',
    lastPending,
    approval?.id ?? '',
    showHistory,
  ].join('|');
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [contentKey]);

  useEffect(() => {
    if (!useAgentRun.getState().approval) input.current?.focus();
  }, [activeId]);

  // Edit mode belongs to the session it was started in.
  useEffect(() => {
    setEditing(false);
  }, [activeId]);

  const focusInput = () => window.requestAnimationFrame(() => input.current?.focus());

  const begin = useCallback(
    (sessionId: string) => {
      stick.current = true;
      const current = useAgentStore.getState().sessions.find((s) => s.id === sessionId);
      void startRun(sessionId, current?.turns ?? [], onDataChanged);
    },
    [onDataChanged]
  );

  /** Replace the last turn of the active session with a fresh one and run it. */
  const rerun = useCallback(
    (prompt: string) => {
      const current = useAgentStore.getState();
      const active = current.sessions.find((s) => s.id === current.activeId);
      if (!active || !active.turns.length || isRunning() || active.turns.some((t) => t.pending))
        return;
      updateLastTurn(active.id, () => ({
        id: newId(),
        user: prompt,
        items: [],
        pending: true,
        startedAt: Date.now(),
      }));
      begin(active.id);
    },
    [begin, updateLastTurn]
  );

  const send = useCallback(
    (text: string) => {
      const prompt = text.trim();
      if (!prompt || isRunning() || unavailable) return;
      const active = useAgentStore
        .getState()
        .sessions.find((s) => s.id === useAgentStore.getState().activeId);
      if (active?.turns.some((turn) => turn.pending)) return;
      setDraft('');
      setShowHistory(false);
      if (editing) {
        setEditing(false);
        rerun(prompt);
        return;
      }
      begin(startTurn(prompt));
    },
    [begin, editing, rerun, startTurn, unavailable]
  );

  // Turn actions are read through a ref so memoized turns do not re-render on each keystroke.
  const actionsRef = useRef<TurnActions>({ onRetry: () => {}, onEdit: () => {}, onSend: () => {} });
  actionsRef.current = {
    onRetry: () => {
      const current = useAgentStore.getState();
      const active = current.sessions.find((s) => s.id === current.activeId);
      const lastUser = active?.turns[active.turns.length - 1]?.user;
      if (lastUser) rerun(lastUser);
    },
    onEdit: (text) => {
      setDraft(text);
      setEditing(true);
      focusInput();
    },
    onSend: (text) => send(text),
  };
  const actions = useMemo<TurnActions>(
    () => ({
      onRetry: () => actionsRef.current.onRetry(),
      onEdit: (text) => actionsRef.current.onEdit(text),
      onSend: (text) => actionsRef.current.onSend(text),
    }),
    []
  );

  const stop = () => stopRun();

  const requireApprovals = () => {
    if (!activeId) return;
    revokeInvestigation(activeId);
    if (isRunning()) stop();
  };

  const onCommand = (id: string) => {
    if (id === 'new') {
      if (!pending && !runningRequest) {
        newSession();
        setShowHistory(false);
      }
    } else if (id === 'import') {
      setDraft('Import logs from ');
      focusInput();
    } else if (id === 'export') {
      if (session) downloadSession(session);
    } else if (STARTERS[id]) {
      send(STARTERS[id]);
    }
  };

  // Esc stops the run from anywhere in the dock.
  const onDockKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (editing) {
      setEditing(false);
      setDraft('');
      event.preventDefault();
      return;
    }
    if (isRunning() && (pending || runningRequest)) {
      event.preventDefault();
      stop();
    }
  };

  const statusText = statusError
    ? 'Status unavailable'
    : !status
      ? 'Connecting'
      : unavailable
        ? 'Unavailable'
        : status.model || 'Ready';
  const mcp = status?.mcp;
  const mcpText = mcp && mcp.tools > 0 ? ` · ${plural(mcp.tools, 'external tool')}` : '';
  const statusTitle = [
    status?.provider && status.model ? `${status.model} (${status.provider})` : '',
    status?.context_window ? `Context window ${status.context_window.toLocaleString()} tokens` : '',
    mcp
      ? `External MCP servers: ${mcp.connected} of ${mcp.servers} connected, from ${mcp.config}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
  const downReason = statusError
    ? `Cannot reach the agent: ${statusError}`
    : status?.reason || status?.error || 'The agent is not configured on this server.';
  const openSettings = () => navigate('/settings/agent');
  const showSetupInEmpty =
    !showHistory && turns.length === 0 && (unavailable || Boolean(statusError));
  const approvalHere = approval && approval.sessionId === activeId && !showHistory;

  return (
    <section className="ls-agent" aria-label="Agent" onKeyDown={onDockKeyDown}>
      <header className="ls-agent-head">
        <div className="ls-agent-head-title">
          <strong>{showHistory ? 'Investigations' : session?.title || 'New investigation'}</strong>
          <span
            className={`ls-agent-status${unavailable || statusError ? ' is-down' : status ? ' is-up' : ''}`}
            role="status"
            title={statusTitle || undefined}
          >
            {statusText}
            {mcpText}
          </span>
        </div>
        <div className="ls-agent-head-actions">
          <button
            type="button"
            aria-label="Past investigations"
            aria-pressed={showHistory}
            title="Past investigations"
            onClick={() => setShowHistory((value) => !value)}
          >
            <History size={15} />
          </button>
          <button
            type="button"
            aria-label="New investigation"
            title="New investigation"
            disabled={pending || runningRequest}
            onClick={() => {
              newSession();
              setShowHistory(false);
              setEditing(false);
            }}
          >
            <Plus size={16} />
          </button>
          <button
            type="button"
            aria-label="Agent settings"
            title="Model and MCP servers"
            onClick={openSettings}
          >
            <Settings size={15} />
          </button>
          {onClose && (
            <button type="button" aria-label="Close agent" title="Close (⌘J)" onClick={onClose}>
              <X size={16} />
            </button>
          )}
        </div>
      </header>

      <div
        className="ls-agent-scroll"
        ref={scroller}
        onScroll={(event) => {
          const el = event.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {showHistory ? (
          <HistoryList
            sessions={sessions}
            activeId={activeId}
            onPick={() => setShowHistory(false)}
            locked={runningRequest}
          />
        ) : turns.length === 0 ? (
          <EmptyState
            sources={sources}
            disabled={unavailable || runningRequest}
            setup={
              showSetupInEmpty ? <SetupCard reason={downReason} onSettings={openSettings} /> : null
            }
            onSend={send}
            onPrefill={(text) => {
              setDraft(text);
              focusInput();
            }}
          />
        ) : (
          <div className="ls-agent-thread">
            {turns.map((turn, index) => (
              <TurnView
                key={turn.id ?? `${turn.startedAt}-${index}`}
                turn={turn}
                isLast={index === turns.length - 1}
                locked={locked}
                actions={actions}
              />
            ))}
            {approvalHere && <ApprovalCard approval={approval} />}
          </div>
        )}
        <p className="sr-only" role="status" aria-live="polite">
          {announce}
        </p>
      </div>

      <div className="ls-agent-foot">
        {approval && !approvalHere && <ApprovalCard approval={approval} />}
        {activeId && approvedInvestigations[activeId] && (
          <div className="ls-agent-grant" role="status">
            <span>All tools approved for this investigation</span>
            <button type="button" onClick={requireApprovals}>
              Require approvals
            </button>
          </div>
        )}
        {(statusError || unavailable) && !showSetupInEmpty && (
          <div className="ls-agent-unavailable" role="alert">
            {downReason}{' '}
            <button type="button" className="ls-agent-settings-link" onClick={openSettings}>
              Open agent settings
            </button>
          </div>
        )}
        {editing && (
          <div className="ls-agent-editing">
            <span>Editing your last question. Sending replaces its answer.</span>
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setDraft('');
              }}
            >
              Cancel
            </button>
          </div>
        )}
        <Composer
          draft={draft}
          setDraft={setDraft}
          onSend={() => send(draft)}
          onStop={stop}
          onCommand={onCommand}
          pending={pending || (runningRequest && runningSession === activeId)}
          disabled={unavailable}
          placeholder={
            approval
              ? 'Waiting for your decision'
              : turns.length
                ? 'Ask a follow-up'
                : 'Ask a question or name a log source'
          }
          sources={sourceNames}
          inputRef={input}
        />
        <p className="ls-agent-note">{proxyEndpointNote(status?.proxy_url)}</p>
      </div>
    </section>
  );
}
