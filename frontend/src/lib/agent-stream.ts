import { API_BASE_URL } from '@/lib/api-client';

/**
 * Client for POST /agent/chat. With stream:true the server answers with
 * text/event-stream events (text, step_start, step, done, error); EventSource
 * cannot POST, so the body is read and split into events here. A server that
 * answers with plain JSON (older backend) is handled as a single done event.
 */

export type AgentWireStep = {
  id?: string;
  tool: string;
  input: Record<string, unknown>;
  output?: unknown;
  is_error?: boolean;
  /** Tool wall time in milliseconds (newer servers). */
  ms?: number;
};

/** Per-turn totals a newer server attaches to done and error events. */
export type AgentRunStats = {
  rounds?: number;
  tool_calls?: number;
  input_tokens?: number;
  output_tokens?: number;
  model_ms?: number;
  tool_ms?: number;
  elapsed_ms?: number;
  context_tokens?: number;
  context_window?: number;
  profile?: string;
};

/** Figures or identifiers in the answer that no tool result of the turn contains. */
export type AgentGrounding = { checked: number; unverified: string[] };

export type AgentContextInfo = {
  sources?: number;
  rows?: number;
  ui_connected?: boolean;
  profile?: string;
  context_window?: number;
};

export type AgentStreamEvent =
  | { type: 'text'; round: number; delta: string }
  | {
      type: 'approval_required';
      id: string;
      tool: string;
      input: Record<string, unknown>;
      reason: string;
    }
  | { type: 'step_start'; id: string; tool: string; input: Record<string, unknown> }
  | { type: 'step'; step: AgentWireStep }
  | {
      type: 'done';
      answer: string;
      steps: AgentWireStep[];
      stats?: AgentRunStats;
      grounding?: AgentGrounding;
      partial?: boolean;
    }
  | { type: 'error'; error: string; steps: AgentWireStep[]; stats?: AgentRunStats }
  | ({ type: 'context' } & AgentContextInfo)
  | { type: 'round'; round: number; max_rounds?: number }
  | { type: 'thinking'; round: number; delta: string }
  | { type: 'usage'; round: number; input_tokens: number; output_tokens: number; ms: number }
  | { type: 'notice'; kind: string; message: string };

export type AgentMessage = { role: 'user' | 'assistant'; content: string };

/** External MCP servers the agent can use; counts are 0 until the first chat connects them. */
export type AgentMCPSummary = { config: string; servers: number; connected: number; tools: number };

export type AgentStatus = {
  available: boolean;
  provider?: 'anthropic' | 'openai';
  model?: string;
  proxy_url?: string;
  reason?: string;
  error?: string;
  mcp?: AgentMCPSummary;
  /** Newer servers: the resolved tool profile and the model's context window (0 unknown). */
  profile?: string;
  context_window?: number;
};

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

const asSteps = (value: unknown): AgentWireStep[] =>
  Array.isArray(value)
    ? value.filter(
        (step): step is AgentWireStep =>
          Boolean(step) && typeof step === 'object' && typeof step.tool === 'string'
      )
    : [];

/** A finite, non-negative number or undefined. */
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

const STAT_KEYS = [
  'rounds',
  'tool_calls',
  'input_tokens',
  'output_tokens',
  'model_ms',
  'tool_ms',
  'elapsed_ms',
  'context_tokens',
  'context_window',
] as const;

const asStats = (value: unknown): AgentRunStats | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const data = value as Record<string, unknown>;
  const stats: AgentRunStats = {};
  for (const key of STAT_KEYS) {
    const n = num(data[key]);
    if (n !== undefined) stats[key] = n;
  }
  if (typeof data.profile === 'string') stats.profile = data.profile;
  return Object.keys(stats).length ? stats : undefined;
};

const asGrounding = (value: unknown): AgentGrounding | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const data = value as Record<string, unknown>;
  const unverified = Array.isArray(data.unverified)
    ? data.unverified.filter((item): item is string => typeof item === 'string' && !!item.trim())
    : [];
  return { checked: num(data.checked) ?? 0, unverified: unverified.slice(0, 8) };
};

export const parseAgentEvent = (name: string, raw: string): AgentStreamEvent | null => {
  let data: Record<string, unknown>;
  try {
    data = asObject(JSON.parse(raw));
  } catch {
    return null;
  }
  switch (name) {
    case 'text':
      return { type: 'text', round: Number(data.round) || 0, delta: String(data.delta ?? '') };
    case 'approval_required':
      if (
        typeof data.id !== 'string' ||
        !data.id ||
        typeof data.tool !== 'string' ||
        !data.tool ||
        !data.input ||
        typeof data.input !== 'object' ||
        Array.isArray(data.input) ||
        typeof data.reason !== 'string'
      )
        return null;
      return {
        type: 'approval_required',
        id: data.id,
        tool: data.tool,
        input: data.input as Record<string, unknown>,
        reason: data.reason,
      };
    case 'step_start':
      return {
        type: 'step_start',
        id: String(data.id ?? ''),
        tool: String(data.tool ?? ''),
        input: asObject(data.input),
      };
    case 'step':
      if (typeof data.tool !== 'string') return null;
      return { type: 'step', step: data as unknown as AgentWireStep };
    case 'done': {
      const event: AgentStreamEvent = {
        type: 'done',
        answer: String(data.answer ?? ''),
        steps: asSteps(data.steps),
      };
      const stats = asStats(data.stats);
      const grounding = asGrounding(data.grounding);
      if (stats) event.stats = stats;
      if (grounding) event.grounding = grounding;
      if (data.partial === true) event.partial = true;
      return event;
    }
    case 'error': {
      const event: AgentStreamEvent = {
        type: 'error',
        error: String(data.error ?? 'The agent request failed.'),
        steps: asSteps(data.steps),
      };
      const stats = asStats(data.stats);
      if (stats) event.stats = stats;
      return event;
    }
    case 'context':
      return {
        type: 'context',
        sources: num(data.sources),
        rows: num(data.rows),
        ui_connected: typeof data.ui_connected === 'boolean' ? data.ui_connected : undefined,
        profile: typeof data.profile === 'string' ? data.profile : undefined,
        context_window: num(data.context_window),
      };
    case 'round':
      return {
        type: 'round',
        round: num(data.round) ?? 0,
        max_rounds: num(data.max_rounds) || undefined,
      };
    case 'thinking':
      if (typeof data.delta !== 'string') return null;
      return { type: 'thinking', round: num(data.round) ?? 0, delta: data.delta };
    case 'usage':
      return {
        type: 'usage',
        round: num(data.round) ?? 0,
        input_tokens: num(data.input_tokens) ?? 0,
        output_tokens: num(data.output_tokens) ?? 0,
        ms: num(data.ms) ?? 0,
      };
    case 'notice':
      if (typeof data.message !== 'string' || !data.message.trim()) return null;
      return {
        type: 'notice',
        kind: typeof data.kind === 'string' ? data.kind : 'info',
        message: data.message.trim().slice(0, 300),
      };
    default:
      return null;
  }
};

/** Split an SSE buffer into complete events; returns the unconsumed tail. */
export const splitSSE = (buffer: string): { events: Array<[string, string]>; rest: string } => {
  const events: Array<[string, string]> = [];
  const normalized = buffer.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  for (const block of blocks) {
    let name = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) name = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length) events.push([name, data.join('\n')]);
  }
  return { events, rest };
};

export async function fetchAgentStatus(signal?: AbortSignal): Promise<AgentStatus> {
  const response = await fetch(`${API_BASE_URL}/agent/status`, { signal });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || `Server returned ${response.status}.`);
  return data as AgentStatus;
}

export async function streamAgentChat(
  messages: AgentMessage[],
  onEvent: (event: AgentStreamEvent) => void,
  signal: AbortSignal,
  approveAll = false
): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/agent/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ messages, stream: true, ...(approveAll ? { approve_all: true } : {}) }),
    signal,
  });
  const type = response.headers.get('content-type') || '';
  if (!type.includes('text/event-stream') || !response.body) {
    const data = asObject(await response.json().catch(() => null));
    const error = data.error || data.detail;
    if (!response.ok || error) {
      onEvent({
        type: 'error',
        error: typeof error === 'string' && error ? error : `Server returned ${response.status}.`,
        steps: asSteps(data.steps),
      });
    } else {
      onEvent({ type: 'done', answer: String(data.answer ?? ''), steps: asSteps(data.steps) });
    }
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const { events, rest } = splitSSE(buffer);
    buffer = rest;
    for (const [name, raw] of events) {
      const event = parseAgentEvent(name, raw);
      if (!event) continue;
      if (event.type === 'done' || event.type === 'error') finished = true;
      onEvent(event);
    }
  }
  if (!finished) {
    onEvent({
      type: 'error',
      error: 'The connection closed before the agent finished.',
      steps: [],
    });
  }
}
