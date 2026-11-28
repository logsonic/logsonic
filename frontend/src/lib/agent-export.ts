import type { AgentSession, AgentTurn } from '@/stores/useAgentStore';

import { compactNumber, formatMs } from '@/lib/agent-results';
import { stepSummary, toolLabel, turnText } from '@/lib/agent-turns';

/** Elapsed time of a finished turn in milliseconds, preferring the server's figure. */
export const turnElapsedMs = (turn: AgentTurn): number | null => {
  if (turn.stats?.elapsed_ms) return turn.stats.elapsed_ms;
  return turn.finishedAt ? Math.max(0, turn.finishedAt - turn.startedAt) : null;
};

/** Tokens used by a turn (input + output), or null when the server never said. */
export const turnTokens = (turn: AgentTurn): number | null => {
  const input = turn.stats?.input_tokens ?? turn.usage?.input_tokens ?? 0;
  const output = turn.stats?.output_tokens ?? turn.usage?.output_tokens ?? 0;
  return input + output > 0 ? input + output : null;
};

const fence = (text: string) => {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(longest + 1);
};

const quote = (text: string) =>
  text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');

const inputLine = (input: Record<string, unknown>): string => {
  const parts = Object.entries(input ?? {})
    .filter(([, value]) => value !== undefined && value !== '' && value !== null)
    .slice(0, 6)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`);
  const line = parts.join(', ');
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

const turnMarkdown = (turn: AgentTurn, index: number): string => {
  const out: string[] = [`## ${index + 1}. Question`, '', quote(turn.user), ''];
  const steps = turn.items.flatMap((item) => (item.kind === 'step' ? [item.step] : []));
  if (steps.length) {
    out.push('### Steps', '');
    steps.forEach((step, i) => {
      const input = inputLine(step.input);
      const time = step.ms !== undefined ? ` (${formatMs(step.ms)})` : '';
      const status = step.status === 'error' ? ' [failed]' : '';
      out.push(`${i + 1}. **${toolLabel(step.tool)}**${status}: ${stepSummary(step)}${time}`);
      if (input) {
        const tick = fence(input).length > 3 ? '``' : '`';
        out.push(`   ${tick}${input}${tick}`);
      }
    });
    out.push('');
  }
  const notices = turn.items.flatMap((item) => (item.kind === 'notice' ? [item.message] : []));
  if (notices.length) out.push('### Notes', '', ...notices.map((n) => `- ${n}`), '');
  const answer = turnText(turn);
  out.push('### Answer', '');
  if (answer) out.push(answer, '');
  if (turn.partial) out.push('_Partial answer._', '');
  if (turn.stopped) out.push('_Stopped by the user._', '');
  if (turn.error) out.push(`_Error: ${turn.error}_`, '');
  if (turn.grounding?.unverified.length) {
    out.push(
      `_Not found in the tool results: ${turn.grounding.unverified.map((s) => `\`${s}\``).join(', ')}_`,
      ''
    );
  }
  const stats: string[] = [];
  const elapsed = turnElapsedMs(turn);
  if (elapsed !== null) stats.push(formatMs(elapsed));
  if (steps.length) stats.push(`${steps.length} action${steps.length === 1 ? '' : 's'}`);
  const tokens = turnTokens(turn);
  if (tokens) stats.push(`${compactNumber(tokens)} tokens`);
  const rounds = turn.stats?.rounds;
  if (rounds) stats.push(`${rounds} model call${rounds === 1 ? '' : 's'}`);
  if (stats.length) out.push(`_${stats.join(', ')}_`, '');
  return out.join('\n');
};

/** An investigation as Markdown: questions, the trail with step summaries, answers and stats. */
export const sessionMarkdown = (session: AgentSession, now = Date.now()): string => {
  const header = [
    `# ${session.title}`,
    '',
    `Exported from LogSonic on ${new Date(now).toISOString()}. Started ${new Date(session.createdAt).toISOString()}.`,
    '',
  ];
  return `${[...header, ...session.turns.map(turnMarkdown)].join('\n').trimEnd()}\n`;
};

export const exportFileName = (session: AgentSession): string => {
  const slug = session.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return `${slug || 'investigation'}.md`;
};

/** Save an investigation as a .md file in the browser. */
export const downloadSession = (session: AgentSession) => {
  const blob = new Blob([sessionMarkdown(session)], { type: 'text/markdown' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = exportFileName(session);
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};
