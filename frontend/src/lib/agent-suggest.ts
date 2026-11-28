import type { AgentStep, AgentTurn } from '@/stores/useAgentStore';

import { parseOutput } from '@/lib/agent-results';

/**
 * Follow-up chips after a finished answer: the answer's own "Next:" line when
 * it is phrased as something to ask, then a few deterministic follow-ups that
 * fit what the turn actually did. At most three.
 */

const ASK_VERBS =
  /^(compare|show|find|check|look|search|investigate|open|list|break|chart|trace|explain|summari[sz]e|filter|zoom|drill|read|save|import|count|group|what|why|when|where|which|who|how|is|are|did|does|can)\b/i;

/** The answer's "Next:" line as a chip, when it reads as a question or a request. */
export const nextLineSuggestion = (answer: string): string | null => {
  const lines = answer
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 4); i--) {
    const match =
      /^(?:[-*>]\s*)?(?:\*\*|__)?next(?:\s+step)?s?(?:\*\*|__)?\s*[:-]\s*(?:\*\*|__)?\s*(.+)$/i.exec(
        lines[i]
      );
    if (!match) continue;
    let text = match[1]
      .replace(/[*_`]/g, '')
      .replace(/^(you could|you can|we could|i can|i could|try to|try)\s+/i, '')
      .trim();
    if (!text || text.length > 110) return null;
    if (!ASK_VERBS.test(text)) return null;
    text = text.replace(/^./, (c) => c.toUpperCase());
    return /[.?!]$/.test(text) ? text.replace(/\.$/, '') : text;
  }
  return null;
};

const steps = (turn: AgentTurn): AgentStep[] =>
  turn.items.flatMap((item) =>
    item.kind === 'step' && item.step.status === 'done' ? [item.step] : []
  );

const sawErrors = (list: AgentStep[]): boolean =>
  list.some((step) => {
    const query = typeof step.input?.query === 'string' ? step.input.query : '';
    if (/\b(error|err|fatal|critical|exception|5\d\d)\b/i.test(query)) return true;
    const out = parseOutput(step.output);
    return (
      typeof out === 'object' &&
      out !== null &&
      /"(level|severity)":"(ERROR|FATAL|CRITICAL)"/i.test(JSON.stringify(out).slice(0, 20000))
    );
  });

const hasWindow = (step: AgentStep) =>
  typeof step.input?.start_time === 'string' || typeof step.input?.end_time === 'string';

/** Up to three follow-ups for a finished turn. */
export const deriveSuggestions = (turn: AgentTurn, max = 3): string[] => {
  if (turn.pending || !turn.answer) return [];
  const out: string[] = [];
  const add = (text: string | null) => {
    if (text && !out.some((existing) => existing.toLowerCase() === text.toLowerCase()))
      out.push(text);
  };
  add(nextLineSuggestion(turn.answer));
  const list = steps(turn);
  const used = new Set(list.map((step) => step.tool));
  const searched = list.some((step) =>
    [
      'query_logs',
      'analyze_logs',
      'facet_logs',
      'log_histogram',
      'log_patterns',
      'ui_show_view',
    ].includes(step.tool)
  );
  const imported = list.find((step) => step.tool.startsWith('ingest_'));

  if (imported && !searched) add('What errors stand out, and when did they start?');
  if (sawErrors(list) && !used.has('log_context'))
    add('What happened just before the first error?');
  if (used.has('log_histogram') && !used.has('compare_windows')) add('What changed at the spike?');
  if (list.some(hasWindow) && !used.has('compare_windows')) add('Compare with the hour before');
  if (used.has('facet_logs') && !used.has('query_logs'))
    add('Show sample events for the top value');
  if (searched && !used.has('save_view')) add('Save this as a view');
  return out.slice(0, max);
};
