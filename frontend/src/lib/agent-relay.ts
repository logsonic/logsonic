import { waitForSearchMetadata } from '@/hooks/useSearchLogs';
import {
  AgentCommand,
  AgentCommandContext,
  applyAgentCommand,
  buildAck,
  buildErrorAck,
  SearchOutcome,
  waitForSearch,
} from '@/lib/agent-commands';

/**
 * Total time a command may take in the browser, from the moment it arrives
 * (queue wait and the tab election included) to its ack. The server gives
 * up after 10 s, so stay well under that.
 */
export const COMMAND_BUDGET_MS = 8000;
/** Longest wait for a search to start and to finish. */
const SEARCH_START_MS = 400;
const SEARCH_FINISH_MS = 4000;

/**
 * Wait for the search a command started, within the command's deadline:
 * first the rows, then (time allowing) the chart's distribution so the
 * event distribution matches the view the agent set.
 */
export const waitForCommandSearch = async (
  deadline: number,
  now: () => number = Date.now
): Promise<SearchOutcome> => {
  const left = () => Math.max(0, deadline - now());
  const start = Math.min(SEARCH_START_MS, left());
  if (start === 0) return 'timeout';
  const outcome = await waitForSearch(
    start,
    Math.min(SEARCH_FINISH_MS, Math.max(0, left() - start))
  );
  const rest = left();
  if (outcome === 'finished' && rest > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      waitForSearchMetadata(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, rest);
      }),
    ]);
    clearTimeout(timer);
  }
  return outcome;
};

/**
 * Apply one command and build its ack. Kept outside the component so the
 * relay can be tested without an EventSource.
 */
export const handleAgentCommand = async (
  cmd: AgentCommand,
  ctx: AgentCommandContext,
  deadline: number,
  route: () => string
) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A hung request inside a command must not block the queue or leave the
    // agent without an ack: give up at the deadline.
    const result = await Promise.race([
      applyAgentCommand(cmd, ctx),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error('the command did not finish in time; call ui_get_state to see what applied')
            ),
          Math.max(0, deadline - Date.now())
        );
      }),
    ]);
    const outcome = result.searched ? await waitForCommandSearch(deadline) : undefined;
    return buildAck(cmd, result, route(), outcome);
  } catch (error) {
    return buildErrorAck(cmd, error, route());
  } finally {
    clearTimeout(timer);
  }
};
