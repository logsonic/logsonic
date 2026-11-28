import type { ReactNode } from 'react';

import {
  clipText,
  clockOf,
  compactNumber,
  type Ranked,
  type ResultRow,
  type StepResult,
} from '@/lib/agent-results';

/**
 * The trail's compact result renderers: what came back from a tool, drawn so
 * an operator can check the agent's work at a glance without opening JSON.
 */

const n = (value: number) => compactNumber(value);

/** A tiny bar histogram. Bars share one accent; the peak bar is solid. */
export function Sparkline({
  counts,
  peakIndex,
  label,
  className = '',
}: {
  counts: number[];
  peakIndex: number;
  label: string;
  className?: string;
}) {
  const max = Math.max(1, ...counts);
  const width = Math.max(counts.length, 1);
  return (
    <svg
      className={`ls-spark ${className}`}
      viewBox={`0 0 ${width} 20`}
      preserveAspectRatio="none"
      role={label ? 'img' : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
    >
      <line x1="0" y1="19.75" x2={width} y2="19.75" className="ls-spark-base" />
      {counts.map((count, index) => {
        const h = count > 0 ? Math.max(1.5, (count / max) * 19) : 0;
        return h ? (
          <rect
            key={index}
            x={index + 0.12}
            y={19.5 - h}
            width={0.76}
            height={h}
            className={index === peakIndex ? 'is-peak' : undefined}
          />
        ) : null;
      })}
    </svg>
  );
}

const levelClass = (level?: string) => {
  const l = (level || '').toLowerCase();
  if (/^(err|error|fatal|crit|critical|alert|emerg|panic|severe)/.test(l)) return 'is-err';
  if (/^warn/.test(l)) return 'is-warn';
  if (/^(info|notice)/.test(l)) return 'is-info';
  if (/^(debug|trace)/.test(l)) return 'is-debug';
  return '';
};

function Rows({ rows }: { rows: ResultRow[] }) {
  return (
    <ul className="ls-res-rows">
      {rows.map((row, index) => (
        <li
          key={index}
          title={[row.time, row.level, row.source, row.message].filter(Boolean).join('  ')}
        >
          {row.time && <time>{clockOf(row.time)}</time>}
          {row.level && (
            <span className={`ls-res-level ${levelClass(row.level)}`}>{row.level}</span>
          )}
          <span className="ls-res-msg">{row.message}</span>
        </li>
      ))}
    </ul>
  );
}

function Bars({ values, label }: { values: Ranked[]; label: string }) {
  const max = Math.max(1, ...values.map((v) => v.count));
  return (
    <ol className="ls-res-bars" aria-label={label}>
      {values.map((value) => (
        <li key={value.value}>
          <span className="ls-res-bar-label" title={value.value}>
            {value.value || '(empty)'}
          </span>
          <span className="ls-res-bar-track" aria-hidden="true">
            <i style={{ width: `${Math.max(2, (value.count / max) * 100)}%` }} />
          </span>
          <span className="ls-res-bar-count">{n(value.count)}</span>
        </li>
      ))}
    </ol>
  );
}

const Caption = ({ children }: { children: ReactNode }) => (
  <p className="ls-res-caption">{children}</p>
);

const spanText = (first?: string, last?: string) => {
  if (!first || !last) return '';
  const day = (t: string) => t.slice(0, 10);
  return day(first) === day(last)
    ? `${day(first)} ${clockOf(first, false)}–${clockOf(last, false)}`
    : `${day(first)} – ${day(last)}`;
};

/** The expanded rendering of a step result. */
export function StepResultView({ result }: { result: StepResult }) {
  switch (result.kind) {
    case 'histogram': {
      const peakIndex = result.peak ? result.counts.indexOf(result.peak.count) : -1;
      if (!result.counts.length) return <Caption>No buckets returned.</Caption>;
      const first = result.starts.find(Boolean);
      const last = [...result.starts].reverse().find(Boolean);
      return (
        <div className="ls-res ls-res-hist">
          <Sparkline
            counts={result.counts}
            peakIndex={peakIndex}
            label={`${n(result.total)} events over time${result.peak ? `, peak ${result.peak.count} at ${clockOf(result.peak.at, false)}` : ''}`}
          />
          <div className="ls-res-axis" aria-hidden="true">
            <span>{first ? clockOf(first, false) : ''}</span>
            {result.peak && (
              <span className="ls-res-peak">
                peak {n(result.peak.count)}
                {result.peak.at ? ` at ${clockOf(result.peak.at, false)}` : ''}
              </span>
            )}
            <span>{last ? clockOf(last, false) : ''}</span>
          </div>
        </div>
      );
    }
    case 'facets':
      if (!result.fields.length) return <Caption>No values found.</Caption>;
      return (
        <div className="ls-res ls-res-facets">
          {result.fields.slice(0, 4).map((field) => (
            <div key={field.field}>
              <span className="ls-res-field">{field.field}</span>
              <Bars values={field.values} label={`Top values of ${field.field}`} />
            </div>
          ))}
          {result.fields.length > 4 && (
            <Caption>
              {result.fields.length - 4} more field{result.fields.length - 4 === 1 ? '' : 's'} in
              Raw
            </Caption>
          )}
        </div>
      );
    case 'rows': {
      const shown = result.rows.length;
      return (
        <div className="ls-res">
          {result.levels && <Bars values={result.levels} label="Events by level" />}
          {shown ? (
            <Rows rows={result.rows} />
          ) : (
            <Caption>
              {result.total
                ? `${n(result.total)} matching event${result.total === 1 ? '' : 's'}, no rows returned.`
                : 'No matching events.'}
            </Caption>
          )}
          {result.total !== undefined && shown > 0 && (
            <Caption>
              {shown < result.total
                ? `${shown} of ${n(result.total)} events`
                : `${n(result.total)} event${result.total === 1 ? '' : 's'}`}
            </Caption>
          )}
        </div>
      );
    }
    case 'compare': {
      const { baseline, incident, ratio } = result;
      const rate = (w: { perMinute?: number }) =>
        w.perMinute !== undefined ? `${w.perMinute}/min` : '';
      return (
        <div className="ls-res ls-res-compare">
          <div className="ls-res-cmp">
            <div>
              <span>Before</span>
              <strong>{n(baseline.total)}</strong>
              <small>{rate(baseline)}</small>
            </div>
            <div className="ls-res-cmp-arrow" aria-hidden="true">
              →
            </div>
            <div className="is-incident">
              <span>During</span>
              <strong>{n(incident.total)}</strong>
              <small>{rate(incident)}</small>
            </div>
            {ratio !== undefined && ratio !== null && (
              <div className="ls-res-ratio">{ratio}× the rate</div>
            )}
          </div>
          {result.changes.length > 0 && (
            <ul className="ls-res-changes">
              {result.changes.map((change) => (
                <li key={change.key}>
                  <span title={change.key}>{change.key}</span>
                  <span>
                    {n(change.baseline)} → {n(change.incident)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      );
    }
    case 'patterns':
      return (
        <div className="ls-res">
          <span className="ls-res-field">{result.order === 'rare' ? 'Rarest' : 'Most common'}</span>
          <ul className="ls-res-patterns">
            {result.patterns.map((pattern, index) => (
              <li key={index}>
                <span className="ls-res-bar-count">{n(pattern.count)}</span>
                <code title={pattern.template}>{pattern.template}</code>
              </li>
            ))}
          </ul>
          {result.distinct !== undefined && (
            <Caption>
              {result.distinct} distinct pattern{result.distinct === 1 ? '' : 's'}
              {result.scanned !== undefined ? ` in ${n(result.scanned)} events` : ''}
            </Caption>
          )}
        </div>
      );
    case 'sources':
      return (
        <ul className="ls-res ls-res-list">
          {result.sources.slice(0, 8).map((source) => (
            <li key={source.name}>
              <span className="ls-res-name" title={source.name}>
                {source.name}
              </span>
              {source.rows !== undefined && <span>{n(source.rows)} rows</span>}
              <small>{spanText(source.first, source.last)}</small>
            </li>
          ))}
          {result.sources.length > 8 && (
            <li className="ls-res-more">{result.sources.length - 8} more</li>
          )}
        </ul>
      );
    case 'ingest':
      return (
        <div className="ls-res">
          <ul className="ls-res-list">
            {result.files.slice(0, 6).map((file, index) => (
              <li key={`${file.name}-${index}`}>
                <span className="ls-res-name" title={file.name}>
                  {file.name}
                </span>
                <span>{n(file.rows)} rows</span>
                {file.failed > 0 && <small className="is-warn">{n(file.failed)} failed</small>}
              </li>
            ))}
          </ul>
          {(result.files.length > 6 || result.skipped > 0) && (
            <Caption>
              {result.files.length > 6 ? `${result.files.length - 6} more files. ` : ''}
              {result.skipped > 0 ? `${result.skipped} skipped.` : ''}
            </Caption>
          )}
        </div>
      );
    case 'saved':
      return (
        <Caption>
          Saved “{result.name}”
          {result.rows !== undefined ? ` with ${n(result.rows)} matching events` : ''}.
        </Caption>
      );
    case 'ui':
      return <Caption>{result.text}</Caption>;
    case 'text':
      return <p className="ls-res-text">{result.text}</p>;
    case 'error':
      return <p className="ls-res-error">{result.text}</p>;
    case 'facts':
      return (
        <dl className="ls-res-facts">
          {result.pairs.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{clipText(value, 80)}</dd>
            </div>
          ))}
        </dl>
      );
  }
}

/** A one-line adornment for the collapsed row, when the result has one that fits. */
export function InlineResult({ result }: { result: StepResult | null }) {
  if (!result) return null;
  if (result.kind === 'histogram' && result.counts.length > 1 && result.peak) {
    return (
      <Sparkline
        className="is-inline"
        counts={result.counts}
        peakIndex={result.counts.indexOf(result.peak.count)}
        label=""
      />
    );
  }
  return null;
}

/** The collapsed summary line for results that can say more than the generic summary. */
export const headline = (result: StepResult | null): string | null => {
  if (!result) return null;
  if (result.kind === 'histogram') {
    if (!result.peak) return `${n(result.total)} events`;
    const at = result.peak.at ? ` at ${clockOf(result.peak.at, false)}` : '';
    return `${n(result.total)} events, peak ${n(result.peak.count)}${at}`;
  }
  if (result.kind === 'facets' && result.fields[0]?.values.length) {
    const field = result.fields[0];
    const top = field.values
      .slice(0, 2)
      .map((value) => `${clipText(value.value, 20)} ${n(value.count)}`)
      .join(', ');
    return `${field.field}: ${top}`;
  }
  if (result.kind === 'compare') {
    return `${n(result.baseline.total)} before, ${n(result.incident.total)} during${
      result.ratio !== undefined ? `, ${result.ratio}× the rate` : ''
    }`;
  }
  if (result.kind === 'ingest') {
    return `${result.files.length} file${result.files.length === 1 ? '' : 's'}, ${n(result.rows)} events imported`;
  }
  return null;
};
