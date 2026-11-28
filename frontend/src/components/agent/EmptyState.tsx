import { Database, Settings } from 'lucide-react';

import type { ReactNode } from 'react';

import { compactNumber } from '@/lib/agent-results';

export type SourceSummary = { name: string; rows?: number; first?: string; last?: string };

/** Starter questions that name the user's own sources. */
export function starterQuestions(sources: SourceSummary[]): string[] {
  if (!sources.length) return [];
  const biggest = [...sources].sort((a, b) => (b.rows ?? 0) - (a.rows ?? 0))[0];
  const list = [
    `What errors stand out in ${biggest.name}, and when did they start?`,
    'Find the biggest spike and explain what caused it.',
  ];
  if (sources.length > 1) {
    const other = sources.find((source) => source.name !== biggest.name)!;
    list.push(`Do problems in ${other.name} line up with ${biggest.name}?`);
  } else {
    list.push('Compare the last hour with the hour before it.');
  }
  return list;
}

const BRING = [
  'Import logs from /absolute/path/to/folder and summarize the errors.',
  'Import CloudWatch group /aws/lambda/name with profile default in us-east-1.',
];

const span = (first?: string, last?: string) => {
  if (!first || !last) return '';
  const a = new Date(first);
  const b = new Date(last);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return '';
  const day = (d: Date) => d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const time = (d: Date) => d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return day(a) === day(b) ? `${day(a)}, ${time(a)}–${time(b)}` : `${day(a)} – ${day(b)}`;
};

export function SetupCard({ reason, onSettings }: { reason: string; onSettings: () => void }) {
  return (
    <div className="ls-agent-setup" role="alert">
      <strong>The agent cannot answer yet</strong>
      <p>{reason}</p>
      <p className="ls-agent-setup-help">
        Choose a model in Settings &gt; Agent. A local model through Ollama works: start Ollama,
        pull a model that supports tool calls, then select it there.
      </p>
      <button type="button" className="ls-agent-setup-button" onClick={onSettings}>
        <Settings size={13} aria-hidden="true" /> Open agent settings
      </button>
    </div>
  );
}

export function EmptyState({
  sources,
  disabled,
  setup,
  onSend,
  onPrefill,
}: {
  sources: SourceSummary[];
  disabled: boolean;
  setup: ReactNode;
  onSend: (text: string) => void;
  onPrefill: (text: string) => void;
}) {
  const starters = starterQuestions(sources);
  return (
    <div className="ls-agent-empty">
      <h2>Ask about your logs</h2>
      <p>
        The agent searches, charts and compares what is indexed, then drives the table beside it so
        you can check every claim.
      </p>
      {setup}
      {sources.length > 0 && (
        <ul className="ls-agent-sources" aria-label="Indexed sources">
          {sources.slice(0, 4).map((source) => (
            <li key={source.name}>
              <button
                type="button"
                disabled={disabled}
                title={`Ask about ${source.name}`}
                onClick={() => onPrefill(`What stands out in @${source.name} `)}
              >
                <Database size={12} aria-hidden="true" />
                <span className="ls-agent-source-name">{source.name}</span>
                {source.rows !== undefined && <span>{compactNumber(source.rows)} rows</span>}
                <small>{span(source.first, source.last)}</small>
              </button>
            </li>
          ))}
          {sources.length > 4 && (
            <li className="ls-agent-sources-more">{sources.length - 4} more sources</li>
          )}
        </ul>
      )}
      {starters.length > 0 && (
        <div className="ls-agent-prompts" aria-label="Suggested questions">
          {starters.map((prompt) => (
            <button key={prompt} type="button" disabled={disabled} onClick={() => onSend(prompt)}>
              {prompt}
            </button>
          ))}
        </div>
      )}
      <div className="ls-agent-prompts is-secondary" aria-label="Bring in logs">
        {BRING.map((prompt) => (
          <button key={prompt} type="button" disabled={disabled} onClick={() => onPrefill(prompt)}>
            {prompt}
          </button>
        ))}
      </div>
      <p className="ls-agent-tip">
        Type <kbd>/</kbd> for quick actions and <kbd>@</kbd> to name a source.
      </p>
    </div>
  );
}
