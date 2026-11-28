import { create } from 'zustand';

import { streamAgentChat, type AgentStreamEvent } from '@/lib/agent-stream';
import { buildMessages, reduceTurn, stopTurn } from '@/lib/agent-turns';
import { API_BASE_URL } from '@/lib/api-client';
import { useAgentStore, type AgentTurn } from '@/stores/useAgentStore';
import { useSystemInfoStore } from '@/stores/useSystemInfoStore';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';

/**
 * The agent's run controller lives here, outside any component, so a running
 * turn survives the dock closing (the X button, Cmd+J, opening settings,
 * "Show in table" on a narrow screen). Only Stop, deleting the running
 * investigation, or leaving the page ends it. Pending approvals live here too.
 */

export type AgentApproval = Extract<AgentStreamEvent, { type: 'approval_required' }> & {
  sessionId: string;
};

type RunState = {
  /** Session whose turn is streaming, or null when idle. */
  sessionId: string | null;
  approval: AgentApproval | null;
  approvalError: string;
  approvalSubmitting: boolean;
  /** Time of the last stream event, for the "still waiting" hint. */
  lastEventAt: number;
};

const idle: RunState = {
  sessionId: null,
  approval: null,
  approvalError: '',
  approvalSubmitting: false,
  lastEventAt: 0,
};

export const useAgentRun = create<RunState>(() => ({ ...idle }));

/** UI tools that change the table make their step the one "in table". */
const TABLE_TOOLS = new Set([
  'ui_show_view',
  'ui_set_query',
  'ui_set_time',
  'ui_set_sources',
  'ui_add_filter',
  'ui_remove_filter',
  'ui_clear_filters',
]);

let controller: AbortController | null = null;
let approvalSubmitting = false;

const clearApproval = () => {
  approvalSubmitting = false;
  useAgentRun.setState({ approval: null, approvalError: '', approvalSubmitting: false });
};

export const isRunning = () => controller !== null;

/** What the dock's activity indicators show: a turn running, or one waiting for you. */
export const useAgentActivity = (): 'idle' | 'running' | 'approval' =>
  useAgentRun((state) => (state.approval ? 'approval' : state.sessionId ? 'running' : 'idle'));

/**
 * Stream one turn. `history` ends with the pending turn. `onDataChanged`
 * runs after an import so the table reloads; it is captured now and still
 * runs if the dock has closed since.
 */
export async function startRun(
  sessionId: string,
  history: AgentTurn[],
  onDataChanged?: () => void
): Promise<void> {
  if (controller) return;
  const current = new AbortController();
  controller = current;
  useAgentRun.setState({ ...idle, sessionId, lastEventAt: Date.now() });
  const update = (fn: (turn: AgentTurn) => AgentTurn) =>
    useAgentStore.getState().updateLastTurn(sessionId, fn);
  let imported = false;
  try {
    await streamAgentChat(
      buildMessages(history),
      (event) => {
        if (controller !== current || current.signal.aborted) return;
        useAgentRun.setState({ lastEventAt: Date.now() });
        if (event.type === 'approval_required') {
          approvalSubmitting = false;
          useAgentRun.setState({
            approval: { ...event, sessionId },
            approvalError: '',
            approvalSubmitting: false,
          });
          return;
        }
        if (event.type === 'done' || event.type === 'error') clearApproval();
        if (event.type === 'step' && !event.step.is_error) {
          if (event.step.tool.startsWith('ingest_')) {
            imported = true;
            // Load the new source names now, before the agent selects the
            // imported source in the view.
            void useSystemInfoStore
              .getState()
              .refreshSystemInfo(true)
              .catch(() => undefined);
          }
          if (event.step.tool === 'save_view') {
            void useWorkspaceStore
              .getState()
              .refreshWorkspaces()
              .catch(() => undefined);
          }
          if (TABLE_TOOLS.has(event.step.tool) && event.step.id) {
            useAgentStore.getState().setViewStep(event.step.id);
          }
        }
        update((turn) => reduceTurn(turn, event));
      },
      current.signal,
      Boolean(useAgentStore.getState().approvedInvestigations[sessionId])
    );
  } catch (error) {
    if (current.signal.aborted) {
      update(stopTurn);
    } else {
      update((turn) =>
        reduceTurn(turn, {
          type: 'error',
          error: error instanceof Error ? error.message : 'The request failed.',
          steps: [],
        })
      );
    }
  } finally {
    if (controller === current) {
      controller = null;
      approvalSubmitting = false;
      useAgentRun.setState({ ...idle });
    }
    if (imported) onDataChanged?.();
  }
}

/** Stop the running turn (the user's Stop, or Esc). */
export function stopRun() {
  clearApproval();
  controller?.abort();
}

/** Send the user's decision on the pending approval. One click, one call. */
export async function decideApproval(approve: boolean, approveAll = false): Promise<void> {
  const current = useAgentRun.getState().approval;
  const owner = controller;
  if (!current || approvalSubmitting || !owner || owner.signal.aborted) return;
  const signal = owner.signal;
  const revision = useAgentStore.getState().grantRevisions[current.sessionId] ?? 0;
  approvalSubmitting = true;
  useAgentRun.setState({ approvalSubmitting: true, approvalError: '' });
  const live = () => controller === owner && !signal.aborted;
  try {
    const response = await fetch(`${API_BASE_URL}/agent/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: current.id,
        approve,
        ...(approveAll ? { approve_all: true } : {}),
      }),
      signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(
        typeof data?.error === 'string'
          ? data.error
          : `Approval request failed (${response.status}).`
      );
    }
    if (
      approveAll &&
      !signal.aborted &&
      useAgentStore.getState().sessions.some((session) => session.id === current.sessionId)
    ) {
      useAgentStore.getState().grantInvestigation(current.sessionId, revision);
    }
    if (live() && useAgentRun.getState().approval?.id === current.id) clearApproval();
  } catch (error) {
    if (live() && useAgentRun.getState().approval?.id === current.id)
      useAgentRun.setState({
        approvalError: error instanceof Error ? error.message : 'Approval request failed.',
      });
  } finally {
    if (live()) {
      approvalSubmitting = false;
      useAgentRun.setState({ approvalSubmitting: false });
    }
  }
}

/** Abort and forget everything (tests, and deleting the running investigation). */
export function resetRun() {
  controller?.abort();
  controller = null;
  approvalSubmitting = false;
  useAgentRun.setState({ ...idle });
}

// Deleting the investigation that is running ends its run.
useAgentStore.subscribe((state) => {
  const running = useAgentRun.getState().sessionId;
  if (running && controller && !state.sessions.some((session) => session.id === running)) {
    stopRun();
  }
});

// Show the activity on the header and rail Agent buttons (see Agent.css),
// whether or not the dock is open.
if (typeof document !== 'undefined') {
  useAgentRun.subscribe((state) => {
    const activity = state.approval ? 'approval' : state.sessionId ? 'running' : '';
    const root = document.documentElement;
    if (activity) root.setAttribute('data-agent-activity', activity);
    else root.removeAttribute('data-agent-activity');
  });
}
