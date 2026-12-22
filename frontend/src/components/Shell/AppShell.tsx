import { Suspense } from 'react';
import { Outlet } from 'react-router-dom';

import { LeftRail } from '@/components/Shell/LeftRail';
import {
  BRAND_ICON_W,
  NATIVE_BRAND_CELL_W,
  RAIL_W,
  TOPBAR_H,
  TRAFFIC_LIGHT_ZONE_W,
  brandCellWidth,
} from '@/lib/layout-constants';
import { isNativeShell } from '@/lib/native';

// Moved verbatim from Home.tsx when the brand cell became persistent shell
// chrome shared by every route.
const BrandMark = () => (
  <svg
    aria-hidden
    width={BRAND_ICON_W}
    height={BRAND_ICON_W}
    viewBox="0 0 100 100"
    xmlns="http://www.w3.org/2000/svg"
    style={{ display: 'block' }}
  >
    <rect width="100" height="100" rx="19" ry="19" fill="#6d5dfc" />
    <path
      d="M44.59,15.72h22.44s-13.71,27.99-13.71,27.99l1,.26,21.09-.04c1.63.52.87,1.24.14,2.06-7.01,7.94-15.19,15.94-22.6,23.69-4.5,4.71-9.06,9.39-13.53,14.12-1.93,1.48-3.65-.86-2.98-2.46l9.45-26.21.02-.06h-21.29c-.54-.07-.93-.39-1-.86-.07-.44,1.42-2.96,1.74-3.56,6.24-11.71,13.03-23.22,19.24-34.94Z"
      fill="none"
      stroke="#fff"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={5}
    />
  </svg>
);

const PageFallback = () => {
  const brandW = brandCellWidth();
  return (
    <div
      className="flex items-center justify-center h-screen"
      style={{
        paddingLeft: brandW,
        background: 'var(--ls-bg-1)',
        color: 'var(--ls-text)',
      }}
    >
      <div className="text-center">
        <div className="animate-spin mb-4 h-10 w-10 border-t-2 border-b-2 border-primary rounded-full mx-auto"></div>
        <p className="text-lg">Loading...</p>
      </div>
    </div>
  );
};

/**
 * Persistent shell for every route: the top-left brand cell (56x44, or
 * 124x44 in the native macOS shell clearing the inset traffic lights) and
 * the 56px nav rail below it stay mounted across navigation, so switching
 * to Import/Settings/etc. no longer leaves the workspace chrome. Pages render
 * inside <Outlet/> and position their own topbar to the right of the brand
 * cell (fixed elements -- the shell takes no layout space).
 */
export const AppShell = () => {
  const brandW = brandCellWidth();
  const native = isNativeShell();
  return (
    <>
      {/* Brand cell -- top-left 56x44 (124x44 native, clearing the inset
          traffic lights), with right + bottom borders. Not a button/input/
          etc, so it's draggable by default under the native drag-strip hook. */}
      <div
        data-native-drag="true"
        className="ls-native-chrome"
        style={{
          position: 'fixed',
          top: 0,
          left: 0,
          width: brandW,
          height: TOPBAR_H,
          borderRight: '1px solid var(--ls-border)',
          borderBottom: '1px solid var(--ls-border)',
          background: 'var(--ls-panel)',
          display: 'flex',
          alignItems: 'center',
          // Centering across the full width would land the icon on top of
          // the traffic lights in native mode (verified live) -- push it
          // past TRAFFIC_LIGHT_ZONE_W instead, with an 8px safety margin
          // past that estimate since no API exposes the exact cluster
          // width. Browser mode has no reserved zone, so centering the
          // full (narrower) cell is correct there.
          justifyContent: native ? 'flex-end' : 'center',
          paddingRight: native ? NATIVE_BRAND_CELL_W - TRAFFIC_LIGHT_ZONE_W - 8 - BRAND_ICON_W : 0,
          zIndex: 70,
        }}
      >
        <BrandMark />
      </div>

      {/* Nav rail -- below the brand, on every page */}
      <div
        className="ls-native-chrome"
        style={{
          position: 'fixed',
          top: TOPBAR_H,
          left: 0,
          bottom: 0,
          width: RAIL_W,
          zIndex: 60,
        }}
      >
        <LeftRail />
      </div>

      <Suspense fallback={<PageFallback />}>
        <Outlet />
      </Suspense>
    </>
  );
};

export default AppShell;
