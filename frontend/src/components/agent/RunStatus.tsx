import { useEffect, useState } from 'react';

import type { AgentTurn } from '@/stores/useAgentStore';

import { useAgentRun } from '@/lib/agent-run';
import { liveActivity } from '@/lib/agent-turns';

export const STALL_HINT_MS = 20_000;

/** The parts of the live status line, separated so they can be tested. */
export function runStatusParts(
  turn: AgentTurn,
  now: number,
  waitingForApproval: boolean,
  lastEventAt: number
): { activity: string; elapsed: string; round: string; rate: string; stalled: boolean } {
  const seconds = Math.max(0, Math.floor((now - turn.startedAt) / 1000));
  const running = turn.items.some((item) => item.kind === 'step' && item.step.status === 'running');
  return {
    activity: liveActivity(turn, waitingForApproval),
    elapsed: seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`,
    round:
      turn.round !== undefined
        ? `round ${turn.round + 1}${turn.maxRounds ? ` of ${turn.maxRounds}` : ''}`
        : '',
    rate:
      turn.lastRate && turn.lastRate > 0
        ? `${turn.lastRate.toFixed(turn.lastRate < 10 ? 1 : 0)} tokens/s`
        : '',
    stalled:
      !waitingForApproval &&
      !running &&
      lastEventAt > 0 &&
      now - Math.max(lastEventAt, turn.startedAt) > STALL_HINT_MS,
  };
}

/** One quiet line that always says what the running turn is doing. */
export function RunStatus({ turn }: { turn: AgentTurn }) {
  const waiting = useAgentRun((state) => Boolean(state.approval));
  const lastEventAt = useAgentRun((state) => state.lastEventAt);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const parts = runStatusParts(turn, Math.max(now, turn.startedAt), waiting, lastEventAt);
  const meta = [parts.elapsed, parts.round, parts.rate].filter(Boolean).join(', ');
  return (
    <div className={`ls-run${waiting ? ' is-waiting' : ''}`}>
      <span className="ls-run-pulse" aria-hidden="true" />
      {/* Only the activity is announced; the ticking numbers are not. */}
      <span role="status" className="ls-run-activity">
        {parts.activity}
      </span>
      <span className="ls-run-meta" aria-hidden="true">
        {meta}
      </span>
      <kbd className="ls-run-esc" aria-hidden="true">
        Esc to stop
      </kbd>
      {parts.stalled && (
        <p className="ls-run-hint">
          Still waiting for the model. A local model can take a while to start its first reply.
        </p>
      )}
    </div>
  );
}
