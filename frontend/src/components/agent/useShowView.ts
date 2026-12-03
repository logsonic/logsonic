import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { applyStepView, type StepView } from '@/lib/agent-view';
import { useAgentStore } from '@/stores/useAgentStore';

/**
 * Apply a view to the log table. On narrow screens the dock covers the
 * table, so it steps aside; the running turn keeps going (lib/agent-run).
 */
export function useShowView() {
  const navigate = useNavigate();
  const location = useLocation();
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const show = async (view: StepView, stepId?: string) => {
    setApplying(true);
    setError('');
    setNote('');
    try {
      // Newer agent-view reports what became visible; older returns nothing.
      const outcome = (await applyStepView(view, { route: location.pathname, navigate })) as
        | { error?: string; empty?: boolean; rows_total?: number | null }
        | undefined;
      if (outcome?.error) setError(outcome.error);
      else if (outcome?.empty) setNote('The table shows no rows for this view.');
      if (stepId) useAgentStore.getState().setViewStep(stepId);
      const isOverlay =
        Boolean(document.querySelector('.ls-agent-dock.is-overlay')) ||
        Boolean(window.matchMedia?.('(max-width: 820px)').matches);
      if (isOverlay) {
        useAgentStore.getState().setPanelOpen(false);
      }
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not apply this view.');
      return false;
    } finally {
      setApplying(false);
    }
  };

  return { show, applying, error, note };
}
