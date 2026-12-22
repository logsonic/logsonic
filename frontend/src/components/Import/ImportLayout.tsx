import { ArrowLeft } from 'lucide-react';
import { FC, ReactNode } from 'react';

import { RAIL_W, brandCellWidth } from '@/lib/layout-constants';
import { isNativeShell } from '@/lib/native';

interface ImportLayoutProps {
  fileCount: number;
  // Label for the right-hand action: "Cancel" while files are staged,
  // "Back to home" otherwise.
  onLeave: () => void;
  leaveLabel: string;
  leaveDisabled?: boolean;
  // Commit action (the Import button) while files are staged; rendered in
  // the bottom bar, not the topbar.
  actions?: ReactNode;
  children: ReactNode;
}

/**
 * Page shell for the import surface: breadcrumb topbar (right of the
 * persistent brand cell drawn by AppShell), a body that fills the rest of
 * the window, and a footbar -- all offset past the persistent nav rail.
 */
export const ImportLayout: FC<ImportLayoutProps> = ({
  fileCount,
  onLeave,
  leaveLabel,
  leaveDisabled,
  actions,
  children,
}) => {
  const native = isNativeShell();
  const brandW = brandCellWidth();
  return (
    <div className="ls-imp-page">
      <div
        className="ls-native-chrome flex items-center justify-between flex-shrink-0"
        style={{
          height: 'var(--ls-topbar-h)',
          marginLeft: brandW,
          padding: '0 14px',
          background: 'var(--ls-panel)',
          borderBottom: '1px solid var(--ls-border)',
        }}
      >
        <div
          className="flex items-center min-w-0"
          style={{ gap: 6, fontSize: 13, fontWeight: 500 }}
        >
          <span style={{ color: 'var(--ls-text-3)' }}>LogSonic</span>
          <span style={{ color: 'var(--ls-text-4)', margin: '0 6px' }}>/</span>
          <span style={{ color: 'var(--ls-text)' }}>Import</span>
          {fileCount > 0 && (
            <span
              className="ls-imp-mono"
              style={{ marginLeft: 6, fontSize: 11.5, color: 'var(--ls-text-3)' }}
            >
              · {fileCount} file{fileCount === 1 ? '' : 's'}
            </span>
          )}
        </div>
        <div className="flex items-center" style={{ gap: 12 }}>
          <span className="ls-imp-mode-pill">{native ? 'Native path' : 'Browser upload'}</span>
          <button
            type="button"
            onClick={onLeave}
            disabled={leaveDisabled}
            className="ls-imp-btn ls-imp-btn--ghost"
            style={{ height: 28, padding: '0 10px', fontWeight: 500, fontSize: 12 }}
            aria-label={leaveLabel}
          >
            <ArrowLeft size={13} />
            <span>{leaveLabel}</span>
          </button>
        </div>
      </div>
      <div className="ls-imp-body" style={{ marginLeft: RAIL_W }}>
        {children}
      </div>
      {actions && (
        <div className="ls-imp-footbar" style={{ marginLeft: RAIL_W }}>
          {actions}
        </div>
      )}
    </div>
  );
};

export default ImportLayout;
