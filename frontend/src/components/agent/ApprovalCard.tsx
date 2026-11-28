import { ShieldAlert } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { clipText } from '@/lib/agent-results';
import { decideApproval, useAgentRun, type AgentApproval } from '@/lib/agent-run';
import { externalTool, toolLabel } from '@/lib/agent-turns';

const text = (input: Record<string, unknown>, key: string) =>
  typeof input[key] === 'string' && (input[key] as string).trim()
    ? (input[key] as string).trim()
    : '';

/** What the call will do, in words, before the raw arguments. */
export function approvalSummary(tool: string, input: Record<string, unknown>): string {
  const external = externalTool(tool);
  if (tool === 'ingest_local') {
    return `Read log files from ${text(input, 'path') || 'a local path'} on this computer and import them.`;
  }
  if (tool === 'ingest_remote')
    return `Download ${text(input, 'url') || 'a remote file'} and import it.`;
  if (tool === 'ingest_cloudwatch') {
    const group = text(input, 'log_group') || 'a CloudWatch log group';
    const region = text(input, 'region');
    const profile = text(input, 'profile');
    return `Read CloudWatch log group ${group}${region ? ` in ${region}` : ''}${
      profile ? ` with the ${profile} profile` : ''
    } and import it.`;
  }
  if (external) {
    const target =
      text(input, 'path') || text(input, 'url') || text(input, 'file') || text(input, 'command');
    return `Run ${external.name} on the external server ${external.server}${target ? ` for ${target}` : ''}.`;
  }
  return `Run ${toolLabel(tool).toLowerCase()}.`;
}

/** Short scalar arguments, shown as key and value before the raw JSON. */
const details = (input: Record<string, unknown>): Array<[string, string]> =>
  Object.entries(input)
    .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value) && value !== '')
    .slice(0, 5)
    .map(([key, value]) => [key.replace(/_/g, ' '), clipText(String(value), 160)]);

/**
 * The decision the agent is waiting on. It sits in the thread, under the
 * turn it belongs to, takes focus when it appears and is announced. The three
 * buttons mean exactly what they always meant; nothing is approved without a
 * click.
 */
export function ApprovalCard({ approval }: { approval: AgentApproval }) {
  const error = useAgentRun((state) => state.approvalError);
  const submitting = useAgentRun((state) => state.approvalSubmitting);
  const card = useRef<HTMLElement>(null);
  const summary = approvalSummary(approval.tool, approval.input);

  useEffect(() => {
    const el = card.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: 'nearest' });
  }, [approval.id]);

  return (
    <section
      ref={card}
      className="ls-agent-approval"
      role="region"
      aria-label="Tool approval required"
      tabIndex={-1}
    >
      <p className="sr-only" role="alert">
        Approval needed: {summary}
      </p>
      <header>
        <ShieldAlert size={14} aria-hidden="true" />
        <strong>{approval.reason || 'This action needs your approval'}</strong>
      </header>
      <p className="ls-approval-summary">{summary}</p>
      {details(approval.input).length > 0 && (
        <dl className="ls-approval-details">
          {details(approval.input).map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <details className="ls-approval-raw">
        <summary>
          Raw call <code>{approval.tool}</code>
        </summary>
        <pre>{JSON.stringify(approval.input, null, 2)}</pre>
      </details>
      {error && (
        <p className="ls-agent-approval-error" role="alert">
          {error}
        </p>
      )}
      <div className="ls-agent-approval-actions">
        <button type="button" disabled={submitting} onClick={() => void decideApproval(false)}>
          Deny
        </button>
        <button
          type="button"
          className="is-quiet"
          disabled={submitting}
          onClick={() => void decideApproval(true, true)}
        >
          Approve all for this investigation
        </button>
        <button
          type="button"
          className="is-primary"
          disabled={submitting}
          onClick={() => void decideApproval(true)}
        >
          Approve once
        </button>
      </div>
    </section>
  );
}
