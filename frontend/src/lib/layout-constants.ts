import { isNativeShell } from '@/lib/native';

export const RAIL_W = 56;
export const TOPBAR_H = 44;
// The log view keeps at least this much width when the agent dock is open.
export const MIN_WORKSPACE_W = 560;
// Traffic lights are inset over the top-left corner in the native shell
// (macos-b1) -- only the brand cell + topbar's left edge widen to clear
// them; the vertical icon rail below the topbar and everything under it
// stay at RAIL_W, so only the very top row gets the inset.
//
// TRAFFIC_LIGHT_ZONE_W is dead space reserved for the OS-drawn traffic
// lights themselves (~20-72px from the window edge by default for a
// .fullSizeContentView window; no API exposes the exact cluster width, so
// this is a measured-generous estimate, not a constant Apple documents).
// The brand mark must not be centered across that whole span -- verified
// live (desktop-control session, 2026-09-03) that doing so lands the
// zoom button directly on the icon. Fixed by right-aligning the icon in
// the extra width added past the reserved zone instead.
export const TRAFFIC_LIGHT_ZONE_W = 78;
export const NATIVE_BRAND_CELL_W = 124;
export const BRAND_ICON_W = 26; // must match BrandMark's width/height

export const brandCellWidth = (): number => (isNativeShell() ? NATIVE_BRAND_CELL_W : RAIL_W);
