import { Database, Eye, Filter, List, ListFilter, Settings, Sparkles, Upload } from 'lucide-react';
import { ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import type { SidebarTabId } from '@/components/Home/SidebarPanel';

import { cn } from '@/lib/utils';
import { useAgentStore } from '@/stores/useAgentStore';
import { useSidebarStore } from '@/stores/useSidebarStore';

type RailEntry = {
  id: string;
  icon: ReactNode;
  label: string;
  onClick?: () => void;
  active?: boolean;
};

/**
 * Persistent 56px navigation rail, rendered by AppShell on every page.
 * Sidebar-panel state comes from useSidebarStore: Home mirrors what is
 * visible into `current`, and requests made here land through `pending`
 * (applied by Home's effect, also right after it mounts from another page).
 */
export const LeftRail = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const path = location.pathname || '/';
  const isHome = path === '/' || path.startsWith('/?') || path.startsWith('/#');
  const isImport = path.startsWith('/import');
  const agentOpen = useAgentStore((state) => state.panelOpen);
  const toggleAgent = useAgentStore((state) => state.togglePanel);
  const isSettings = path.startsWith('/settings');
  const current = useSidebarStore((state) => state.current);
  const requestPanel = useSidebarStore((state) => state.request);

  const panelActive = (panel: SidebarTabId) => isHome && current.panel === panel && current.open;

  const onPanelClick = (panel: SidebarTabId) => {
    if (!isHome) {
      // From another page: land on Home with that panel open (same
      // semantics as the Agent button below).
      requestPanel(panel, true);
      navigate('/');
      return;
    }
    requestPanel(panel, !(current.panel === panel && current.open));
  };

  const primary: RailEntry[] = [
    {
      id: 'logs',
      icon: <List size={18} strokeWidth={1.7} />,
      label: 'Logs',
      onClick: () => {
        // Return to the plain log view: from other pages just navigate;
        // on Home close any open side panel first.
        if (!isHome) {
          navigate('/');
          return;
        }
        if (current.open) requestPanel(current.panel, false);
      },
      // Only the "default" Home view — not when an overlay panel is open.
      active: isHome && !current.open,
    },
    {
      id: 'filter',
      icon: <Filter size={18} strokeWidth={1.7} />,
      label: 'Filters',
      onClick: () => onPanelClick('filter'),
      active: panelActive('filter'),
    },
    {
      id: 'fields',
      icon: <ListFilter size={18} strokeWidth={1.7} />,
      label: 'Fields',
      onClick: () => onPanelClick('fields'),
      active: panelActive('fields'),
    },
    {
      id: 'sources',
      icon: <Database size={18} strokeWidth={1.7} />,
      label: 'Sources',
      onClick: () => onPanelClick('sources'),
      active: panelActive('sources'),
    },
    {
      id: 'coloring',
      icon: <Eye size={18} strokeWidth={1.7} />,
      label: 'Row coloring',
      onClick: () => onPanelClick('styling'),
      active: panelActive('styling'),
    },
    {
      id: 'agent',
      icon: <Sparkles size={18} strokeWidth={1.7} />,
      label: 'Agent',
      onClick: () => {
        // The agent lives beside the log table; from other pages, go there first.
        if (!isHome) {
          useAgentStore.getState().setPanelOpen(true);
          navigate('/');
        } else {
          toggleAgent();
        }
      },
      active: agentOpen && isHome,
    },
    {
      id: 'import',
      icon: <Upload size={18} strokeWidth={1.7} />,
      label: 'Import',
      onClick: () => navigate('/import'),
      active: isImport,
    },
    {
      id: 'settings',
      icon: <Settings size={18} strokeWidth={1.7} />,
      label: 'Settings',
      onClick: () => navigate('/settings'),
      active: isSettings,
    },
  ];

  return (
    <nav
      className="ls-workspace-rail flex flex-col items-center h-full"
      aria-label="Workspace navigation"
      style={{
        width: 'var(--ls-rail-w)',
        background: 'var(--ls-panel)',
        borderRight: '1px solid var(--ls-border)',
        padding: '10px 0 8px',
        gap: 4,
        flexShrink: 0,
      }}
    >
      {['logs', 'agent'].map((id) => (
        <RailButton key={id} entry={primary.find((entry) => entry.id === id)!} />
      ))}
      <div style={{ width: 24, margin: '9px 0', borderTop: '1px solid var(--ls-border)' }} />
      {primary
        .filter((entry) => ['filter', 'fields', 'sources', 'coloring'].includes(entry.id))
        .map((entry) => (
          <RailButton key={entry.id} entry={entry} />
        ))}
      <div style={{ flex: 1 }} />
      {primary
        .filter((entry) => ['import', 'settings'].includes(entry.id))
        .map((entry) => (
          <RailButton key={entry.id} entry={entry} />
        ))}
    </nav>
  );
};

const RailButton = ({ entry }: { entry: RailEntry }) => (
  <button
    type="button"
    onClick={entry.onClick}
    data-rail-id={entry.id}
    className={cn(
      'group relative grid place-items-center rounded-lg transition-colors',
      entry.active ? 'rail-btn-active' : 'rail-btn'
    )}
    aria-label={entry.label}
    aria-pressed={!!entry.active}
    /* Drop `title` — we already have a custom hover tooltip below, and the
       browser's native title popup duplicates it (and sticks around on top
       of the opened panel even after the icon is clicked). */
    style={{
      width: 36,
      height: 36,
      color: entry.active ? 'var(--ls-accent-text)' : 'var(--ls-text-3)',
      background: entry.active ? 'var(--ls-accent-soft)' : 'transparent',
    }}
  >
    {entry.icon}
    {entry.active && (
      <span
        aria-hidden
        style={{
          position: 'absolute',
          left: -10,
          top: 7,
          bottom: 7,
          width: 2,
          background: 'var(--ls-accent)',
          borderRadius: '0 2px 2px 0',
        }}
      />
    )}
    <span
      className="rail-tooltip"
      style={{
        position: 'absolute',
        left: 'calc(100% + 10px)',
        top: '50%',
        transform: 'translateY(-50%)',
        background: 'var(--ls-text)',
        color: 'var(--ls-bg)',
        padding: '4px 8px',
        borderRadius: 5,
        fontSize: 11.5,
        fontWeight: 500,
        whiteSpace: 'nowrap',
        pointerEvents: 'none',
        opacity: 0,
        transition: 'opacity .1s ease',
        zIndex: 50,
      }}
    >
      {entry.label}
    </span>
  </button>
);

export default LeftRail;
