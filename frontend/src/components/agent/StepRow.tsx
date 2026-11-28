import { Check, ChevronRight, Copy, Loader2, Table2 } from 'lucide-react';
import { useMemo, useState } from 'react';

import { InlineResult, StepResultView, headline } from './StepResultView';
import { ToolIcon } from './ToolIcon';
import { useShowView } from './useShowView';

import { viewForStep } from '@/lib/agent-evidence';
import { clipText, formatMs, parseOutput, stepResult } from '@/lib/agent-results';
import { stepError, stepSummary, toolLabel } from '@/lib/agent-turns';
import { useAgentStore, type AgentStep } from '@/stores/useAgentStore';

const inputChips = (input: Record<string, unknown>): Array<[string, string]> =>
  Object.entries(input ?? {})
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, 8)
    .map(([key, value]) => [
      key,
      clipText(
        typeof value === 'string'
          ? value.replace(/,(?=\S)/g, ', ')
          : Array.isArray(value)
            ? value.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(', ')
            : JSON.stringify(value),
        90
      ),
    ]);

const pretty = (value: unknown) => {
  const parsed = parseOutput(value);
  return typeof parsed === 'string' ? parsed : JSON.stringify(parsed ?? null, null, 2);
};

const STATUS_TEXT = { running: 'running', done: 'done', error: 'failed' } as const;

export function StepRow({ step }: { step: AgentStep }) {
  const onScreen = useAgentStore((state) => state.viewStepId === step.id);
  const { show, applying, error: applyError, note: applyNote } = useShowView();
  const [raw, setRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  const view = viewForStep(step);
  const error = step.status === 'done' ? null : stepError(step);
  const result = useMemo(() => stepResult(step), [step]);
  const summary = (step.status === 'done' && headline(result)) || stepSummary(step);
  const chips = inputChips(step.input);

  const copy = () => {
    const text = JSON.stringify(
      { tool: step.tool, input: step.input, output: parseOutput(step.output) },
      null,
      2
    );
    void navigator.clipboard?.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <li
      className={`ls-step is-${step.status}${error && step.status !== 'running' ? ' is-error' : ''}${onScreen ? ' is-on-screen' : ''}${view || onScreen ? ' has-show' : ''}`}
    >
      <span className="ls-step-node" aria-hidden="true">
        {step.status === 'running' ? (
          <Loader2 size={13} className="ls-spin" />
        ) : (
          <ToolIcon tool={step.tool} />
        )}
      </span>
      <details className="ls-step-body">
        <summary>
          <span className="ls-step-title">{toolLabel(step.tool)}</span>
          <span className="sr-only">, {STATUS_TEXT[step.status]}: </span>
          {step.ms !== undefined && step.status !== 'running' && (
            <span className="ls-step-ms">{formatMs(step.ms)}</span>
          )}
          <ChevronRight size={13} className="ls-step-chevron" aria-hidden="true" />
          <span className="ls-step-line">
            <span className="ls-step-summary">{summary}</span>
            {step.status === 'done' && <InlineResult result={result} />}
          </span>
        </summary>
        <div className="ls-step-detail">
          {chips.length > 0 && (
            <ul className="ls-step-input" aria-label="Asked for">
              {chips.map(([key, value]) => (
                <li key={key}>
                  <span>{key.replace(/_/g, ' ')}</span>
                  <code>{value}</code>
                </li>
              ))}
            </ul>
          )}
          {result && !(result.kind === 'ui' && result.text === summary) && (
            <StepResultView result={result} />
          )}
          {step.status !== 'running' && (
            <div className="ls-step-tools">
              <button type="button" aria-expanded={raw} onClick={() => setRaw((value) => !value)}>
                Raw
              </button>
              <button type="button" onClick={copy} aria-label="Copy raw input and output">
                {copied ? <Check size={11} /> : <Copy size={11} />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          )}
          {raw && (
            <div className="ls-step-raw">
              <span>Input</span>
              <pre>{JSON.stringify(step.input ?? {}, null, 2)}</pre>
              <span>Output</span>
              <pre>{pretty(step.output)}</pre>
            </div>
          )}
        </div>
      </details>
      {(view || onScreen) && (
        <button
          type="button"
          className="ls-step-show"
          onClick={() => view && void show(view, step.id)}
          disabled={applying || !view}
          aria-label={onScreen ? 'In table' : 'Show in table'}
          title={
            onScreen
              ? 'The log table shows this step. Click to apply it again.'
              : "Show in table: apply this step's query, sources and time range"
          }
        >
          {onScreen ? (
            'In table'
          ) : applying ? (
            <Loader2 size={12} className="ls-spin" aria-hidden="true" />
          ) : (
            <Table2 size={13} aria-hidden="true" />
          )}
        </button>
      )}
      {applyError && <span className="ls-step-apply-error">{applyError}</span>}
      {applyNote && !applyError && <span className="ls-step-apply-note">{applyNote}</span>}
    </li>
  );
}
