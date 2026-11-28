import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { AgentCommand } from '@/lib/agent-commands';
import { COMMAND_BUDGET_MS, handleAgentCommand } from '@/lib/agent-relay';
import { createBrowserCoordinator, TabCoordinator } from '@/lib/agent-tab-coordinator';
import { ackUICommand, liveEventsURL } from '@/lib/api-client';
import { UI_BRIDGE_SOURCE_FILTER } from '@/lib/api-types';

/**
 * Lets an MCP agent drive the UI. Listens for `ui_command` broadcasts on
 * /live/events (subscribed with the bridge filter, so no tail rows arrive),
 * applies each through applyAgentCommand, and acks with the resulting UI
 * state. Mounted once inside the router so it works on every page. When
 * several tabs are open, they elect one to apply each command.
 */
export const AgentBridge = () => {
  const navigate = useNavigate();
  const location = useLocation();
  // The EventSource lives for the app's lifetime; read the latest route and
  // navigate through refs instead of reconnecting on every navigation.
  const routeRef = useRef(location.pathname);
  const navigateRef = useRef(navigate);
  routeRef.current = location.pathname;
  navigateRef.current = navigate;

  useEffect(() => {
    const es = new EventSource(`${liveEventsURL()}?source_id=${UI_BRIDGE_SOURCE_FILTER}`);
    let coordinator: TabCoordinator | null = null;
    try {
      coordinator = createBrowserCoordinator();
    } catch {
      coordinator = null;
    }
    // Commands run one at a time in arrival order, so "set columns then add
    // a filter" from a fast agent can't interleave.
    let queue = Promise.resolve();

    const handle = async (cmd: AgentCommand, deadline: number) => {
      const ctx = {
        route: routeRef.current,
        navigate: (route: string) => {
          navigateRef.current(route);
          routeRef.current = route;
        },
      };
      const ack = await handleAgentCommand(cmd, ctx, deadline, () => routeRef.current);
      await ackUICommand(ack).catch(() => undefined);
    };

    es.addEventListener('ui_command', (event) => {
      const receivedAt = Date.now();
      let cmd: AgentCommand;
      try {
        cmd = JSON.parse((event as MessageEvent).data) as AgentCommand;
      } catch {
        return;
      }
      if (!cmd || typeof cmd.id !== 'string') return;
      // Claim at arrival so the other tabs learn at once that this tab took
      // it; the handling itself waits its turn in the queue.
      const claim = coordinator
        ? coordinator.claim(cmd.id).catch(() => ({ handle: true, release: () => undefined }))
        : Promise.resolve({ handle: true, release: () => undefined });
      // A 404 ack means another tab answered first or the command timed
      // out; nothing to do either way.
      queue = queue
        .then(async () => {
          const { handle: mine, release } = await claim;
          if (!mine) return;
          const deadline = receivedAt + COMMAND_BUDGET_MS;
          // The server has already answered a command that waited past its
          // budget (and may have told the agent to retry); don't apply it late.
          if (Date.now() > deadline) {
            release();
            return;
          }
          try {
            await handle(cmd, deadline);
          } finally {
            release();
          }
        })
        .catch(() => undefined);
    });

    return () => {
      es.close();
      coordinator?.stop();
    };
  }, []);

  return null;
};

export default AgentBridge;
