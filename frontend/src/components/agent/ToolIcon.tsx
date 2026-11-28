import {
  BarChart3,
  Bookmark,
  Database,
  Download,
  LayoutPanelTop,
  MonitorSmartphone,
  Plug,
  ScanSearch,
  Search,
} from 'lucide-react';

import { externalTool } from '@/lib/agent-turns';

export function ToolIcon({ tool, size = 13 }: { tool: string; size?: number }) {
  if (externalTool(tool)) return <Plug size={size} />;
  if (tool.startsWith('ingest_')) return <Download size={size} />;
  if (tool.startsWith('ui_')) return <MonitorSmartphone size={size} />;
  if (tool === 'save_view') return <Bookmark size={size} />;
  if (tool === 'list_sources') return <Database size={size} />;
  if (tool === 'log_histogram' || tool === 'compare_windows') return <BarChart3 size={size} />;
  if (tool === 'facet_logs' || tool === 'analyze_logs') return <LayoutPanelTop size={size} />;
  if (tool === 'log_context' || tool === 'log_patterns') return <ScanSearch size={size} />;
  return <Search size={size} />;
}
