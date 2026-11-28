import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import type { AgentContextInfo, AgentGrounding, AgentRunStats } from '@/lib/agent-stream';

import { createAgentStorage } from '@/lib/agent-persist';

/** One tool invocation inside an agent turn. */
export type AgentStep = {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  output?: unknown;
  status: 'running' | 'done' | 'error';
  /** Tool wall time in milliseconds, when the server reports it. */
  ms?: number;
};

/**
 * Ordered pieces of an agent reply: streamed prose and tool steps interleave.
 * Thinking (model reasoning, never part of the answer) and notices (one-line
 * transparency notes from the server) are optional newer kinds.
 */
export type AgentItem =
  | { kind: 'text'; round: number; text: string }
  | { kind: 'step'; step: AgentStep }
  | { kind: 'thinking'; round: number; text: string; startedAt: number; ms?: number }
  | { kind: 'notice'; notice: string; message: string };

export type AgentUsage = { input_tokens: number; output_tokens: number; model_ms: number };

export type AgentTurn = {
  /** Stable id for React keys; older persisted turns have none. */
  id?: string;
  user: string;
  items: AgentItem[];
  /** Final answer text, set when the turn completes. */
  answer?: string;
  error?: string;
  /** The user stopped the run; partial text and steps are kept. */
  stopped?: boolean;
  /** True while the request is streaming. Never persisted as true. */
  pending?: boolean;
  startedAt: number;
  finishedAt?: number;
  /** Current model call (0-based) and the server's limit, from round events. */
  round?: number;
  maxRounds?: number;
  /** Totals from usage events; lastRate is output tokens/second of the latest call. */
  usage?: AgentUsage;
  lastRate?: number;
  context?: AgentContextInfo;
  stats?: AgentRunStats;
  grounding?: AgentGrounding;
  partial?: boolean;
};

export type AgentSession = {
  id: string;
  title: string;
  /** True once the user renamed it, so the title is no longer derived. */
  renamed?: boolean;
  createdAt: number;
  updatedAt: number;
  turns: AgentTurn[];
};

const agentStorage = createAgentStorage();
/** Write pending dock state to localStorage now (turn end, page hide). */
export const flushAgentStorage = () => agentStorage.flush();
/** Drop a pending write (tests). */
export const cancelAgentStorage = () => agentStorage.cancel();

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushAgentStorage);
}

export const AGENT_PANEL_MIN = 340;
export const AGENT_PANEL_MAX = 760;
const AGENT_PANEL_DEFAULT = 420;
const MAX_SESSIONS = 30;

export const newId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const titleFrom = (prompt: string) => {
  const line = prompt.trim().split('\n')[0];
  return line.length > 64 ? `${line.slice(0, 61).trimEnd()}…` : line;
};

interface AgentState {
  panelOpen: boolean;
  panelWidth: number;
  sessions: AgentSession[];
  activeId: string | null;
  /** id of the step whose query currently drives the log table. */
  viewStepId: string | null;
  /** Investigation grants live only in this page's memory, never persisted. */
  approvedInvestigations: Record<string, true>;
  grantRevisions: Record<string, number>;

  setPanelOpen: (open: boolean) => void;
  togglePanel: () => void;
  setPanelWidth: (width: number) => void;
  newSession: () => void;
  selectSession: (id: string) => void;
  deleteSession: (id: string) => void;
  /** Put a deleted session back (undo). */
  restoreSession: (session: AgentSession, index: number) => void;
  renameSession: (id: string, title: string) => void;
  /** Append a user turn to the active session (creating one if needed). */
  startTurn: (prompt: string) => string;
  /** Replace the last turn of a session. */
  updateLastTurn: (sessionId: string, update: (turn: AgentTurn) => AgentTurn) => void;
  setViewStep: (id: string | null) => void;
  grantInvestigation: (id: string, expectedRevision?: number) => void;
  revokeInvestigation: (id: string) => void;
}

export const useAgentStore = create<AgentState>()(
  persist(
    (set, get) => ({
      panelOpen: false,
      panelWidth: AGENT_PANEL_DEFAULT,
      sessions: [],
      activeId: null,
      viewStepId: null,
      approvedInvestigations: {},
      grantRevisions: {},

      setPanelOpen: (panelOpen) => set({ panelOpen }),
      togglePanel: () => set({ panelOpen: !get().panelOpen }),
      setPanelWidth: (width) =>
        set({
          panelWidth: Math.round(Math.max(AGENT_PANEL_MIN, Math.min(AGENT_PANEL_MAX, width))),
        }),

      newSession: () => set({ activeId: null, viewStepId: null }),
      selectSession: (id) => set({ activeId: id, viewStepId: null }),
      deleteSession: (id) =>
        set((state) => {
          const approvedInvestigations = { ...state.approvedInvestigations };
          delete approvedInvestigations[id];
          return {
            sessions: state.sessions.filter((session) => session.id !== id),
            activeId: state.activeId === id ? null : state.activeId,
            approvedInvestigations,
            grantRevisions: {
              ...state.grantRevisions,
              [id]: (state.grantRevisions[id] ?? 0) + 1,
            },
          };
        }),

      restoreSession: (session, index) =>
        set((state) => {
          if (state.sessions.some((existing) => existing.id === session.id)) return state;
          const sessions = state.sessions.slice();
          sessions.splice(Math.max(0, Math.min(index, sessions.length)), 0, session);
          return { sessions: sessions.slice(0, MAX_SESSIONS) };
        }),
      renameSession: (id, title) => {
        const clean = title.trim().replace(/\s+/g, ' ').slice(0, 80);
        if (!clean) return;
        set((state) => ({
          sessions: state.sessions.map((session) =>
            session.id === id ? { ...session, title: clean, renamed: true } : session
          ),
        }));
      },

      startTurn: (prompt) => {
        const now = Date.now();
        const turn: AgentTurn = {
          id: newId(),
          user: prompt,
          items: [],
          pending: true,
          startedAt: now,
        };
        const { activeId, sessions } = get();
        const existing = activeId ? sessions.find((session) => session.id === activeId) : undefined;
        if (existing) {
          set({
            sessions: sessions.map((session) =>
              session.id === existing.id
                ? { ...session, updatedAt: now, turns: [...session.turns, turn] }
                : session
            ),
          });
          flushAgentStorage();
          return existing.id;
        }
        const session: AgentSession = {
          id: newId(),
          title: titleFrom(prompt),
          createdAt: now,
          updatedAt: now,
          turns: [turn],
        };
        set({ sessions: [session, ...sessions].slice(0, MAX_SESSIONS), activeId: session.id });
        flushAgentStorage();
        return session.id;
      },

      updateLastTurn: (sessionId, update) => {
        let settled = false;
        set((state) => ({
          sessions: state.sessions.map((session) => {
            if (session.id !== sessionId || session.turns.length === 0) return session;
            const turns = session.turns.slice();
            const before = turns[turns.length - 1];
            const after = update(before);
            settled = settled || before.pending !== after.pending;
            turns[turns.length - 1] = after;
            return { ...session, turns, updatedAt: Date.now() };
          }),
        }));
        // A turn that starts or ends is written at once (scripts read it right away).
        if (settled) flushAgentStorage();
      },

      setViewStep: (viewStepId) => set({ viewStepId }),
      grantInvestigation: (id, expectedRevision) =>
        set((state) =>
          expectedRevision !== undefined && (state.grantRevisions[id] ?? 0) !== expectedRevision
            ? state
            : { approvedInvestigations: { ...state.approvedInvestigations, [id]: true } }
        ),
      revokeInvestigation: (id) =>
        set((state) => {
          const approvedInvestigations = { ...state.approvedInvestigations };
          delete approvedInvestigations[id];
          return {
            approvedInvestigations,
            grantRevisions: {
              ...state.grantRevisions,
              [id]: (state.grantRevisions[id] ?? 0) + 1,
            },
          };
        }),
    }),
    {
      name: 'logsonic-agent',
      version: 1,
      storage: agentStorage.storage,
      // Even a manually injected or stale persisted grant cannot authorize a reload.
      merge: (persisted, current) => ({
        ...current,
        ...(persisted as Partial<AgentState>),
        approvedInvestigations: current.approvedInvestigations,
        grantRevisions: current.grantRevisions,
      }),
      // Cheap on purpose: this runs on every store change (every streamed
      // token). Marking unfinished turns and capping outputs happens in the
      // debounced write (lib/agent-persist).
      partialize: (state) => ({
        panelOpen: state.panelOpen,
        panelWidth: state.panelWidth,
        activeId: state.activeId,
        sessions: state.sessions,
      }),
    }
  )
);

export const useActiveSession = () =>
  useAgentStore((state) => state.sessions.find((session) => session.id === state.activeId) ?? null);
