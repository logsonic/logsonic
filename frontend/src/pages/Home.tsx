import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { Header } from '@/components/Home/Header';
import { LogSearch } from '@/components/Home/LogSearch';
import { LogViewer } from '@/components/Home/LogViewer/LogViewer';
import { LeftPanelContent, SIDEBAR_WIDTHS } from '@/components/Home/Sidebar/CollapsiblePanel';
import { SidebarPanel, type SidebarTabId } from '@/components/Home/SidebarPanel';
import { StatusBar } from '@/components/Shell/StatusBar';
import { useCollapsiblePanel } from '@/hooks/useCollapsiblePanel';
import { MIN_WORKSPACE_W, RAIL_W, TOPBAR_H, brandCellWidth } from '@/lib/layout-constants';
import Agent from '@/pages/Agent';
import { AGENT_PANEL_MAX, AGENT_PANEL_MIN, useAgentStore } from '@/stores/useAgentStore';
import { useFacetStore } from '@/stores/useFacetStore';
import { useLogResultStore } from '@/stores/useLogResultStore';
import useSearchQueryParamsStore from '@/stores/useSearchQueryParams';
import { useSidebarStore } from '@/stores/useSidebarStore';
import { useSystemInfoStore } from '@/stores/useSystemInfoStore';

import './Home.css';

const SIDEBAR_WIDTH_STORAGE_KEY = 'logsonic-sidebar-width';
const LogDistributionChart = lazy(() => import('@/components/Home/LogDistributionChart'));

const ChartLoadingShell = () => (
  <div
    style={{
      height: 76,
      background: 'var(--ls-panel)',
      borderBottom: '1px solid var(--ls-border)',
    }}
  >
    <div
      className="flex items-center px-3 font-medium"
      style={{ height: 28, fontSize: 11, color: 'var(--ls-text-2)' }}
    >
      Event distribution
    </div>
  </div>
);

const DeferredLogDistributionChart = () => {
  const hasFirstPage = useLogResultStore((state) => state.logData !== null);
  const [loadChart, setLoadChart] = useState(false);

  useEffect(() => {
    if (!hasFirstPage || loadChart) return;
    const timer = window.setTimeout(() => setLoadChart(true), 250);
    return () => window.clearTimeout(timer);
  }, [hasFirstPage, loadChart]);

  if (!loadChart) return <ChartLoadingShell />;
  return (
    <Suspense fallback={<ChartLoadingShell />}>
      <LogDistributionChart />
    </Suspense>
  );
};

/**
 * Home page (log workspace). The persistent shell chrome -- the top-left
 * brand cell and the 56px nav rail -- is drawn by AppShell on every route;
 * Home contributes the topbar (right of the brand cell), the collapsible
 * sidebar panel, the log workspace, and the agent dock.
 */
const Home = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const agentOpen = useAgentStore((s) => s.panelOpen);
  const agentWidth = useAgentStore((s) => s.panelWidth);
  const setAgentOpen = useAgentStore((s) => s.setPanelOpen);
  const toggleAgent = useAgentStore((s) => s.togglePanel);
  const setAgentWidth = useAgentStore((s) => s.setPanelWidth);
  const [resizingAgent, setResizingAgent] = useState(false);
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const agentDrag = useRef<{ x: number; width: number } | null>(null);
  const { isCollapsed, toggleCollapse: togglePanelCollapse } = useCollapsiblePanel(true);
  const { tabs } = SidebarPanel();
  const { firstLoad, setFirstLoad, triggerSearch } = useSearchQueryParamsStore();
  const brandW = brandCellWidth();

  const [activeTabId, setActiveTabId] = useState<SidebarTabId>('filter');
  const setFacetPanelOpen = useFacetStore((s) => s.setPanelOpen);

  // The Fields panel's facets ride on the deferred metadata request only while
  // the panel is visible; keep the store informed of that.
  useEffect(() => {
    setFacetPanelOpen(!isCollapsed && activeTabId === 'fields');
    useSidebarStore.getState().setCurrent(activeTabId, !isCollapsed);
  }, [isCollapsed, activeTabId, setFacetPanelOpen]);

  // Apply an open/close request from outside Home (the agent bridge).
  const pendingSidebar = useSidebarStore((s) => s.pending);
  useEffect(() => {
    if (!pendingSidebar) return;
    const { panel, open } = pendingSidebar;
    useSidebarStore.getState().clearPending();
    if (open) {
      setActiveTabId(panel);
      if (isCollapsed) togglePanelCollapse();
    } else if (!isCollapsed && activeTabId === panel) {
      togglePanelCollapse();
    }
  }, [pendingSidebar, isCollapsed, activeTabId, togglePanelCollapse]);

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    return saved ? Math.max(240, Math.min(640, parseInt(saved, 10))) : SIDEBAR_WIDTHS.EXPANDED;
  });

  const handleSidebarWidthChange = useCallback((width: number) => {
    setSidebarWidth(width);
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  }, []);

  useEffect(() => {
    if (firstLoad) {
      setFirstLoad(false);
      triggerSearch();
    }
  }, [firstLoad, setFirstLoad, triggerSearch]);

  // #/agent is kept as a link that opens the agent dock over the log view.
  useEffect(() => {
    if (location.pathname === '/agent') {
      setAgentOpen(true);
      navigate('/', { replace: true });
    }
  }, [location.pathname, navigate, setAgentOpen]);

  // Cmd/Ctrl+J toggles the agent dock from anywhere on the log view.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'j') {
        event.preventDefault();
        toggleAgent();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleAgent]);

  // Focus moves into the composer when the dock opens from the keyboard or rail,
  // or to the approval the agent is waiting on, if any. (A running turn
  // survives the dock closing: see lib/agent-run.)
  useEffect(() => {
    if (agentOpen) {
      window.requestAnimationFrame(() => {
        const approval = document.querySelector<HTMLElement>('.ls-agent-approval');
        (approval ?? document.getElementById('ls-agent-input'))?.focus();
      });
    }
  }, [agentOpen]);

  const startAgentResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    agentDrag.current = { x: event.clientX, width: dockWidth };
    setResizingAgent(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveAgentResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!agentDrag.current) return;
    const maxForWindow = window.innerWidth - marginLeft - MIN_WORKSPACE_W;
    const next = agentDrag.current.width + (agentDrag.current.x - event.clientX);
    setAgentWidth(Math.min(next, Math.max(AGENT_PANEL_MIN, maxForWindow)));
  };
  const endAgentResize = () => {
    agentDrag.current = null;
    setResizingAgent(false);
  };

  // An agent import adds sources: reload the catalog so the source filter
  // includes them, then rerun the search.
  const refreshAfterImport = useCallback(() => {
    void useSystemInfoStore
      .getState()
      .refreshSystemInfo(true)
      .catch(() => undefined)
      .then(() => triggerSearch());
  }, [triggerSearch]);

  const sidebarMin = SIDEBAR_WIDTHS.MIN ?? 240;
  const sidebarRoom = windowWidth - RAIL_W - MIN_WORKSPACE_W;
  const sidebarOverlay = sidebarRoom < sidebarMin;
  const effectiveSidebarWidth = sidebarOverlay
    ? Math.min(sidebarWidth, Math.max(sidebarMin, windowWidth - RAIL_W - 48))
    : Math.min(sidebarWidth, sidebarRoom);
  const sidebarTotalWidth = isCollapsed || sidebarOverlay ? 0 : effectiveSidebarWidth;
  const marginLeft = RAIL_W + sidebarTotalWidth;
  // The dock never squeezes the log view below MIN_WORKSPACE_W: it gives up
  // its own width first, and when even its minimum does not fit it lies over
  // the workspace instead (see .ls-agent-dock.is-overlay in Agent.css).
  const dockRoom = windowWidth - marginLeft - MIN_WORKSPACE_W;
  const narrow = dockRoom < AGENT_PANEL_MIN;
  const dockWidth = Math.min(agentWidth, Math.max(AGENT_PANEL_MIN, dockRoom));
  const marginRight = agentOpen && !narrow ? dockWidth : 0;

  return (
    <div
      className="ls-workspace h-screen overflow-hidden"
      style={{ background: 'var(--ls-bg-1)', color: 'var(--ls-text)' }}
    >
      {/* Brand cell + nav rail are drawn persistently by AppShell; Home only
          contributes the topbar (right of the brand cell) and page content. */}

      {/* Topbar — spans the row right of the brand */}
      <div
        className="ls-native-chrome"
        style={{
          position: 'fixed',
          top: 0,
          left: brandW,
          right: 0,
          height: TOPBAR_H,
          background: 'var(--ls-panel)',
          borderBottom: '1px solid var(--ls-border)',
          zIndex: 60,
        }}
      >
        <Header
          activeSection={isCollapsed ? null : activeTabId}
          agentOpen={agentOpen}
          onToggleAgent={toggleAgent}
        />
      </div>

      {/* Filter / styling panel — starts below the topbar */}
      <LeftPanelContent
        isCollapsed={isCollapsed}
        onToggleCollapse={togglePanelCollapse}
        tabs={tabs}
        sidebarWidth={effectiveSidebarWidth}
        onSidebarWidthChange={handleSidebarWidthChange}
        onResizingChange={setResizingSidebar}
        leftOffset={RAIL_W}
        topOffset={TOPBAR_H}
        activeTabId={activeTabId}
        onActiveTabChange={(id) => setActiveTabId(id as SidebarTabId)}
      />

      {/* Main content — offset for rail + sidebar on the left, topbar above */}
      <div
        className="ls-workspace-main flex flex-col"
        style={{
          marginLeft: `${marginLeft}px`,
          marginRight: `${marginRight}px`,
          marginTop: `${TOPBAR_H}px`,
          height: `calc(100vh - ${TOPBAR_H}px)`,
          transition:
            resizingAgent || resizingSidebar ? undefined : 'margin-left 0.3s, margin-right 0.2s',
        }}
      >
        <div className="flex-1 overflow-hidden flex flex-col">
          <div
            className="ls-workspace-controls"
            style={{
              background: 'var(--ls-panel)',
              borderBottom: '1px solid var(--ls-border)',
            }}
          >
            <div className="ls-search-surface">
              <LogSearch />
            </div>
          </div>

          <DeferredLogDistributionChart />

          <div
            className="flex-1 flex flex-col overflow-hidden"
            style={{
              background: 'var(--ls-panel)',
              borderTop: '1px solid var(--ls-border)',
            }}
          >
            <LogViewer />
          </div>
        </div>

        <StatusBar />
      </div>

      {agentOpen && (
        <aside
          className={`ls-agent-dock${narrow ? ' is-overlay' : ''}`}
          style={{ top: TOPBAR_H, width: narrow ? undefined : dockWidth }}
          aria-label="Agent panel"
        >
          <div
            className={`ls-agent-dock-resize${resizingAgent ? ' is-dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize agent panel"
            aria-valuemin={AGENT_PANEL_MIN}
            aria-valuemax={AGENT_PANEL_MAX}
            aria-valuenow={dockWidth}
            tabIndex={0}
            onPointerDown={startAgentResize}
            onPointerMove={moveAgentResize}
            onPointerUp={endAgentResize}
            onPointerCancel={endAgentResize}
            onLostPointerCapture={endAgentResize}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft') setAgentWidth(dockWidth + 24);
              if (event.key === 'ArrowRight') setAgentWidth(dockWidth - 24);
            }}
          />
          <Agent onClose={() => setAgentOpen(false)} onDataChanged={refreshAfterImport} />
        </aside>
      )}
    </div>
  );
};

export default Home;
