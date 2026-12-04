/**
 * Comprehensive Agentic Layout & Full-Surface Browser E2E Suite for LogSonic.
 *
 * Exercises against a real embedded `logsonic` binary:
 *   1. Agentic Layout & Responsive Geometry:
 *      - 44px topbar + 56x44 brand cell
 *      - 56px grouped LeftRail (Logs, Agent | Filters, Fields, Sources, Row coloring | Import, Settings)
 *      - Left sidebar open/close & drag resize clamping (240px–640px)
 *      - Right Agent Dock toggle (Cmd/Ctrl+J, topbar button, rail button) & resize (340px–760px)
 *      - 560px log-table width floor (.is-overlay switch at 820px and clean dismissal)
 *      - @container workspace adaptations across 1440x900, 1024x800, and 800x700
 *   2. Import, Search, JSON Tree & Facets:
 *      - Multi-file import (nested JSONL + Nginx + Syslog + Java multiline stacktrace) + live progress
 *      - Search bar boolean/field queries (+field:"val", -field:"val"), / & Cmd+K focus, ArrowUp/ArrowDown recall
 *      - Histogram bucket rendering & drag-to-zoom time-range narrowing
 *      - Fields panel click-to-include (+field:"val") & Alt-click-to-exclude (-field:"val")
 *      - Expanded JSON log row & collapsible JSON tree (node toggle, Expand all, Collapse all)
 *      - Custom columns, Fit column widths, Lock layout, and Row coloring rules
 *      - Saved Workspaces save, reload from disk, and delete
 *   3. Sources, Watched Folders, Storage & Strict Offline CSP Audit:
 *      - Sources catalog UI (rename display name, path-backed re-import, delete + live facet/status sync)
 *      - Settings -> Watched folders (watch, follow, pause/resume, stop watching) & Storage retention/day delete
 *      - Zero pageerror, zero unexpected console.error, zero non-loopback network requests, zero CSP violations
 *
 * Usage:
 *   E2E_BASE_URL=http://127.0.0.1:18320 E2E_API_URL=http://127.0.0.1:18320/api/v1 node e2e-agentic-ui.mjs
 */
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_LOGS_DIR = path.resolve(__dirname, '../sample-logs');
const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:8080';
const API_URL = process.env.E2E_API_URL || `${BASE_URL}/api/v1`;
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR || '';
const headless = !process.argv.includes('--headed');
const origin = new URL(BASE_URL).origin;
const ALLOWED_SCHEMES = new Set(['blob:', 'data:', 'about:']);

if (SCREENSHOT_DIR) {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
}

let passed = 0;
let failed = 0;
const failures = [];

function ok(label) {
  console.log(`  ✓ ${label}`);
  passed += 1;
}

function fail(label, err) {
  const msg = err?.message ?? String(err);
  console.error(`  ✗ ${label}: ${msg}`);
  failed += 1;
  failures.push(`${label}: ${msg}`);
}

function assert(cond, label, detail = '') {
  if (cond) ok(label);
  else fail(label, new Error(detail || 'assertion failed'));
}

async function section(title, fn) {
  console.log(`\n[${title}]`);
  try {
    await fn();
  } catch (err) {
    fail(title, err);
  }
}

async function api(method, endpoint, body) {
  const res = await fetch(`${API_URL}${endpoint}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    throw new Error(`${method} ${endpoint} -> ${res.status}: ${await res.text()}`);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function saveShot(page, filename) {
  if (!SCREENSHOT_DIR) return;
  const fullPath = path.join(SCREENSHOT_DIR, filename);
  await page.screenshot({ path: fullPath, fullPage: false });
  console.log(`  📸 Saved screenshot: ${fullPath}`);
}

// Create temp scratch directory for synthetic JSONL, path-reimport, and watched folder files
const scratchDir = mkdtempSync(path.join(tmpdir(), 'logsonic-agentic-e2e-'));
const nestedJsonlPath = path.join(scratchDir, 'nested-app.jsonl');
const largeProgressJsonlPath = path.join(scratchDir, 'bulk-progress.jsonl');
const reimportLogPath = path.join(scratchDir, 'edge-access.log');
const watchDir = path.join(scratchDir, 'watched-logs');
mkdirSync(watchDir, { recursive: true });

// Build nested JSONL across 4 distinct days (2026-11-30..2026-12-03) so histogram renders multiple distinct bars
{
  const days = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'];
  const services = ['payments', 'checkout', 'inventory', 'gateway'];
  const levels = ['ERROR', 'INFO', 'WARN', 'INFO'];
  const rows = [];
  for (let i = 0; i < 80; i += 1) {
    const day = days[Math.floor(i / 20)];
    const sec = String(i % 60).padStart(2, '0');
    const min = String(i % 20).padStart(2, '0');
    const level = i < 12 ? 'ERROR' : levels[i % levels.length]; // deterministic 29 ERRORs
    const service = i < 8 ? 'payments' : services[i % services.length];
    rows.push(
      JSON.stringify({
        timestamp: `${day}T02:${min}:${sec}Z`,
        level,
        service,
        trace_id: `trc-${String(i).padStart(4, '0')}`,
        message: level === 'ERROR' ? `Payment capture failed seq=${i}` : `Processed order seq=${i}`,
        request: {
          method: 'POST',
          path: '/v2/charges',
          headers: {
            user_agent: 'LogSonic-E2E/1.0',
            region: i % 2 === 0 ? 'us-east-1' : 'eu-west-1',
          },
          items: [
            { sku: `SKU-${100 + i}`, qty: (i % 3) + 1 },
            { sku: 'SKU-FEE', qty: 1 },
          ],
        },
      })
    );
  }
  writeFileSync(nestedJsonlPath, `${rows.join('\n')}\n`, 'utf8');
}

// Build a multi-chunk JSONL file (~25,000 lines > 10,000 chunk size) so UploadProgress renders multiple chunk ticks
{
  const lines = [];
  for (let i = 0; i < 22000; i += 1) {
    const sec = String(i % 60).padStart(2, '0');
    lines.push(
      `{"timestamp":"2026-04-01T11:00:${sec}Z","level":"INFO","service":"bulk-worker","message":"batch item ${i}"}`
    );
  }
  writeFileSync(largeProgressJsonlPath, `${lines.join('\n')}\n`, 'utf8');
}

// Build path-backed log file for Sources Re-import testing
{
  const lines = [];
  for (let i = 0; i < 20; i += 1) {
    const sec = String(i).padStart(2, '0');
    lines.push(`2026-12-03T12:00:${sec}Z INFO edge-proxy request=${i} status=200`);
  }
  writeFileSync(reimportLogPath, `${lines.join('\n')}\n`, 'utf8');
}

// Global audit collectors across all browser contexts/pages
const allRequests = [];
const externalOffenders = [];
const pageErrors = [];
const consoleErrors = [];
const cspViolations = [];

async function instrumentContext(context) {
  await context.exposeFunction('__e2eReportCsp', (detail) => {
    cspViolations.push(detail);
  });
  await context.addInitScript(() => {
    // Guard against about:blank frames before http://127.0.0.1 navigation
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      try {
        if (!localStorage.getItem('logsonic-theme')) {
          localStorage.setItem(
            'logsonic-theme',
            JSON.stringify({ state: { theme: 'light' }, version: 0 })
          );
        }
      } catch {
        // Ignore restricted origin frames
      }
    }
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__e2eReportCsp({
        violatedDirective: e.violatedDirective,
        blockedURI: e.blockedURI,
        documentURI: e.documentURI,
      });
    });
  });

  context.on('page', (p) => {
    p.on('request', (req) => {
      const url = req.url();
      allRequests.push(url);
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        externalOffenders.push(url);
        return;
      }
      if (ALLOWED_SCHEMES.has(parsed.protocol)) return;
      if (parsed.origin !== origin) {
        externalOffenders.push(url);
      }
    });
    p.on('pageerror', (err) => {
      pageErrors.push(err.stack || err.message || String(err));
    });
    p.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
  });
}

async function main() {
  console.log('=== LogSonic Comprehensive Agentic UI E2E ===');
  console.log(`  Base URL: ${BASE_URL}`);
  console.log(`  API URL:  ${API_URL}`);

  await api('DELETE', '/logs');

  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
  });
  await instrumentContext(context);
  const page = await context.newPage();

  try {
    // =========================================================================
    // 1. AGENTIC LAYOUT & RESPONSIVE GEOMETRY
    // =========================================================================
    await section('1A. Agentic Shell Geometry (44px Topbar & 56px Grouped LeftRail)', async () => {
      await page.goto(`${BASE_URL}/#/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.getByRole('textbox', { name: 'Search logs' }).waitFor({ state: 'visible', timeout: 15000 });

      // Brand cell: 56x44 at (0,0)
      const brandBox = await page.locator('[data-native-drag="true"]').first().boundingBox();
      assert(
        brandBox && Math.round(brandBox.width) === 56 && Math.round(brandBox.height) === 44 && brandBox.x === 0 && brandBox.y === 0,
        'Brand cell is 56x44px at top-left (0,0)',
        JSON.stringify(brandBox)
      );

      // Topbar: 44px height spanning (56..1440)
      const headerParentBox = await page.locator('.ls-app-header').locator('..').boundingBox();
      assert(
        headerParentBox &&
          Math.round(headerParentBox.height) === 44 &&
          Math.round(headerParentBox.x) === 56 &&
          Math.round(headerParentBox.width) === 1384,
        'Topbar is 44px tall and spans x=56..1440',
        JSON.stringify(headerParentBox)
      );

      // LeftRail: 56px wide, starts at y=44, height=856
      const rail = page.locator('nav.ls-workspace-rail[aria-label="Workspace navigation"]');
      const railBox = await rail.boundingBox();
      assert(
        railBox &&
          Math.round(railBox.width) === 56 &&
          Math.round(railBox.y) === 44 &&
          Math.round(railBox.height) === 856,
        'LeftRail is 56px wide below the 44px topbar (y=44, h=856)',
        JSON.stringify(railBox)
      );

      // Verify exact order of all 8 rail buttons and visual grouping
      const railLabels = await rail.locator('button').evaluateAll((btns) =>
        btns.map((b) => ({
          label: b.getAttribute('aria-label'),
          pressed: b.getAttribute('aria-pressed'),
          top: Math.round(b.getBoundingClientRect().top),
          bottom: Math.round(b.getBoundingClientRect().bottom),
        }))
      );
      const names = railLabels.map((r) => r.label);
      const expectedOrder = [
        'Logs',
        'Agent',
        'Filters',
        'Fields',
        'Sources',
        'Row coloring',
        'Import',
        'Settings',
      ];
      assert(
        JSON.stringify(names) === JSON.stringify(expectedOrder),
        `LeftRail has all 8 grouped buttons in order (${names.join(', ')})`,
        JSON.stringify(names)
      );
      assert(railLabels[0].pressed === 'true', 'Logs rail button is active by default');

      // Divider gap between Agent (idx 1) and Filters (idx 2), and flex spacer before Import (idx 6)
      const gapTopGroup = railLabels[2].top - railLabels[1].bottom;
      const gapBottomSpacer = railLabels[6].top - railLabels[5].bottom;
      assert(gapTopGroup >= 14, `Divider separates [Logs, Agent] from [Filters..Row coloring] (gap=${gapTopGroup}px)`);
      assert(gapBottomSpacer >= 200, `Flex spacer anchors [Import, Settings] at bottom of rail (spacer=${gapBottomSpacer}px)`);
    });

    await section('1B. Left Sidebar Open/Close & Resize Clamping (240px–640px)', async () => {
      const rail = page.locator('nav.ls-workspace-rail');
      const main = page.locator('.ls-workspace-main');

      const mainLeftCollapsed = await main.evaluate((el) => parseFloat(getComputedStyle(el).marginLeft));
      assert(mainLeftCollapsed === 56, 'Main workspace marginLeft is 56px when sidebar is collapsed', String(mainLeftCollapsed));

      // Open Filters sidebar
      await rail.getByRole('button', { name: 'Filters', exact: true }).click();
      const resizeHandle = page.locator('[title="Drag to resize sidebar"]');
      await resizeHandle.waitFor({ state: 'visible', timeout: 5000 });
      const sidebarPanel = resizeHandle.locator('..');

      const initialBox = await sidebarPanel.boundingBox();
      assert(
        initialBox && Math.round(initialBox.x) === 56 && Math.round(initialBox.width) === 400,
        'Sidebar opens at left=56px with default 400px width',
        JSON.stringify(initialBox)
      );
      assert(
        (await page.locator('.ls-header-location').textContent())?.trim() === 'Filter',
        'Topbar breadcrumb updates to "Filter"'
      );

      // Drag far left -> clamp at 240px minimum
      const hBox1 = await resizeHandle.boundingBox();
      await page.mouse.move(hBox1.x + hBox1.width / 2, hBox1.y + 200);
      await page.mouse.down();
      await page.mouse.move(56 + 100, hBox1.y + 200, { steps: 5 });
      await page.mouse.up();
      await page.waitForFunction(
        () => localStorage.getItem('logsonic-sidebar-width') === '240',
        null,
        { timeout: 5000 }
      );
      const minBox = await sidebarPanel.boundingBox();
      assert(Math.round(minBox.width) === 240, `Sidebar clamps at minimum 240px (got ${Math.round(minBox.width)}px)`);

      // Drag far right -> clamp at 640px maximum
      const hBox2 = await resizeHandle.boundingBox();
      await page.mouse.move(hBox2.x + hBox2.width / 2, hBox2.y + 200);
      await page.mouse.down();
      await page.mouse.move(56 + 900, hBox2.y + 200, { steps: 8 });
      await page.mouse.up();
      await page.waitForFunction(
        () => localStorage.getItem('logsonic-sidebar-width') === '640',
        null,
        { timeout: 5000 }
      );
      const maxBox = await sidebarPanel.boundingBox();
      assert(Math.round(maxBox.width) === 640, `Sidebar clamps at maximum 640px (got ${Math.round(maxBox.width)}px)`);

      // Set ~300px width for subsequent tests
      const hBox3 = await resizeHandle.boundingBox();
      await page.mouse.move(hBox3.x + hBox3.width / 2, hBox3.y + 200);
      await page.mouse.down();
      await page.mouse.move(56 + 300, hBox3.y + 200, { steps: 5 });
      await page.mouse.up();
      await page.waitForFunction(
        () => {
          const w = Number(localStorage.getItem('logsonic-sidebar-width'));
          return w >= 295 && w <= 305;
        },
        null,
        { timeout: 5000 }
      );

      // Collapse via Collapse button inside sidebar header
      await page.getByRole('button', { name: 'Collapse', exact: true }).click();
      await resizeHandle.waitFor({ state: 'detached', timeout: 5000 });
      await page.waitForFunction(
        () => Math.round(parseFloat(getComputedStyle(document.querySelector('.ls-workspace-main')).marginLeft)) === 56,
        null,
        { timeout: 5000 }
      );
      assert(
        (await page.locator('.ls-header-location').textContent())?.trim() === 'Log explorer',
        'Collapsing sidebar restores "Log explorer" breadcrumb'
      );
    });

    await section('1C. Agent Dock Toggle (Topbar, Rail, Cmd/Ctrl+J) & Resize (340px–760px)', async () => {
      const topbarAgentBtn = page.locator('.ls-header-agent');
      const railAgentBtn = page.locator('nav.ls-workspace-rail button[aria-label="Agent"]');
      const dock = page.locator('aside.ls-agent-dock[aria-label="Agent panel"]');

      // 1. Toggle open via topbar button
      await topbarAgentBtn.click();
      await dock.waitFor({ state: 'visible', timeout: 5000 });
      assert(
        (await topbarAgentBtn.getAttribute('aria-pressed')) === 'true' &&
          (await railAgentBtn.getAttribute('aria-pressed')) === 'true',
        'Topbar and LeftRail Agent buttons both reflect aria-pressed="true"'
      );

      // Close via topbar button
      await topbarAgentBtn.click();
      await dock.waitFor({ state: 'detached', timeout: 5000 });
      ok('Topbar Agent button toggles dock open and closed');

      // 2. Toggle open via LeftRail Agent button, close via dock Close button
      await railAgentBtn.click();
      await dock.waitFor({ state: 'visible', timeout: 5000 });
      await page.getByRole('button', { name: 'Close agent' }).click();
      await dock.waitFor({ state: 'detached', timeout: 5000 });
      ok('LeftRail Agent button opens dock and Close button dismisses it');

      // 3. Toggle via Meta+J and Control+J while preserving search draft
      const searchInput = page.getByRole('textbox', { name: 'Search logs' });
      await searchInput.fill('draft-preserved');
      await page.keyboard.press('Meta+j');
      await dock.waitFor({ state: 'visible', timeout: 5000 });
      assert((await searchInput.inputValue()) === 'draft-preserved', 'Cmd+J opens dock and preserves search draft');
      await page.keyboard.press('Control+j');
      await dock.waitFor({ state: 'detached', timeout: 5000 });
      await page.keyboard.press('Control+j');
      await dock.waitFor({ state: 'visible', timeout: 5000 });
      ok('Ctrl+J toggles Agent dock closed and open');
      await searchInput.fill('');

      // 4. Resize Agent Dock (340px–760px) via pointer drag & keyboard arrows
      const sep = page.getByRole('separator', { name: 'Resize agent panel' });
      assert(
        (await sep.getAttribute('aria-valuemin')) === '340' &&
          (await sep.getAttribute('aria-valuemax')) === '760',
        'Agent dock resize separator exposes aria-valuemin=340 and aria-valuemax=760'
      );

      // Drag far right to shrink -> clamp at 340px
      const sBox1 = await sep.boundingBox();
      await page.mouse.move(sBox1.x + sBox1.width / 2, sBox1.y + 200);
      await page.mouse.down();
      await page.mouse.move(1350, sBox1.y + 200, { steps: 6 });
      await page.mouse.up();
      const dockMin = await dock.boundingBox();
      assert(Math.round(dockMin.width) === 340, `Agent dock clamps at minimum 340px (got ${Math.round(dockMin.width)}px)`);

      // Drag far left to widen -> clamp at 760px (at 1440w, 1440 - 56 - 560 = 824 > 760)
      const sBox2 = await sep.boundingBox();
      await page.mouse.move(sBox2.x + sBox2.width / 2, sBox2.y + 200);
      await page.mouse.down();
      await page.mouse.move(400, sBox2.y + 200, { steps: 8 });
      await page.mouse.up();
      const dockMax = await dock.boundingBox();
      assert(Math.round(dockMax.width) === 760, `Agent dock clamps at maximum 760px (got ${Math.round(dockMax.width)}px)`);

      // Keyboard ArrowRight shrinks by 24px (760 -> 736)
      await sep.focus();
      await page.keyboard.press('ArrowRight');
      const dockAfterKey = await dock.boundingBox();
      assert(Math.round(dockAfterKey.width) === 736, `Keyboard ArrowRight resizes Agent dock to 736px (got ${Math.round(dockAfterKey.width)}px)`);

      // Reset dock width to 400px for clean screenshots later
      const sBox3 = await sep.boundingBox();
      await page.mouse.move(sBox3.x + sBox3.width / 2, sBox3.y + 200);
      await page.mouse.down();
      await page.mouse.move(1440 - 400, sBox3.y + 200, { steps: 6 });
      await page.mouse.up();
    });

    await section('1D. 560px Workspace Floor, .is-overlay at 820px & @container workspace Adaptations', async () => {
      const dock = page.locator('aside.ls-agent-dock[aria-label="Agent panel"]');
      const main = page.locator('.ls-workspace-main');

      // Ensure dock is open (width ~400px) and sidebar is closed (marginLeft=56)
      if (!(await dock.isVisible())) {
        await page.keyboard.press('Meta+j');
        await dock.waitFor({ state: 'visible', timeout: 5000 });
      }

      // 1024x800 with dock open: dockRoom = 1024 - 56 - 560 = 408 >= 340 -> docked (not overlay), workspace >= 560px
      await page.setViewportSize({ width: 1024, height: 800 });
      await page.waitForTimeout(250);
      const isOverlayAt1024 = await dock.evaluate((el) => el.classList.contains('is-overlay'));
      const mainBox1024 = await main.boundingBox();
      assert(!isOverlayAt1024, 'At 1024x800 (sidebar closed), Agent dock stays docked beside table');
      assert(
        Math.round(mainBox1024.width) >= 560,
        `At 1024x800 with dock open, workspace respects 560px floor (got ${Math.round(mainBox1024.width)}px)`
      );
      // At 1024x800 with dock ~400px, workspace inline-size is ~568px (<= 780px container query!)
      const rowWrapDocked1024 = await page
        .locator('.ls-search-row')
        .evaluate((el) => getComputedStyle(el).flexWrap);
      assert(
        rowWrapDocked1024 === 'wrap',
        `@container workspace (<=780px) triggers flex-wrap:wrap at 1024x800 when dock narrows workspace (got ${rowWrapDocked1024})`
      );

      // Narrow window to 820x800: dockRoom = 820 - 56 - 560 = 204 < 340 -> switches to .is-overlay!
      await page.setViewportSize({ width: 820, height: 800 });
      await page.waitForFunction(
        () => {
          const d = document.querySelector('.ls-agent-dock');
          const m = document.querySelector('.ls-workspace-main');
          return (
            d?.classList.contains('is-overlay') === true &&
            m !== null &&
            Math.round(m.getBoundingClientRect().width) === 820 - 56
          );
        },
        null,
        { timeout: 5000 }
      );
      const mainBox820 = await main.boundingBox();
      const resizeDisplay820 = await page
        .locator('.ls-agent-dock-resize')
        .evaluate((el) => getComputedStyle(el).display);
      assert(
        Math.round(mainBox820.width) === 820 - 56 && resizeDisplay820 === 'none',
        `At 820px width, dock switches to .is-overlay (resize hidden) and log workspace keeps full ${Math.round(mainBox820.width)}px >= 560px`
      );

      // Clean dismissal from overlay mode
      await page.getByRole('button', { name: 'Close agent' }).click();
      await dock.waitFor({ state: 'detached', timeout: 5000 });
      ok('Overlay Agent dock dismisses cleanly via Close button');

      // Check 800x700 viewport (@container workspace <= 780px since 800-56=744px, plus @media max-height:720px)
      await page.setViewportSize({ width: 800, height: 700 });
      await page.waitForTimeout(250);
      const layout800 = await page.evaluate(() => {
        const searchRow = document.querySelector('.ls-search-row');
        const inputWrap = document.querySelector('.ls-search-input');
        const rangeWrap = document.querySelector('.ls-search-range');
        const tz = document.querySelector('.ls-range-tz');
        const iBox = inputWrap?.getBoundingClientRect();
        const rBox = rangeWrap?.getBoundingClientRect();
        return {
          flexWrap: searchRow ? getComputedStyle(searchRow).flexWrap : null,
          stacked: Boolean(iBox && rBox && rBox.top >= iBox.bottom - 2),
          tzDisplay: tz ? getComputedStyle(tz).display : null,
          docOverflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert(
        layout800.flexWrap === 'wrap' && layout800.stacked && layout800.tzDisplay === 'none' && !layout800.docOverflow,
        'At 800x700 (workspace=744px), search bar stacks cleanly, hides .ls-range-tz, and has zero horizontal overflow',
        JSON.stringify(layout800)
      );

      // Restore 1440x900 and verify single-row unwrapped layout
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(250);
      const layout1440 = await page.evaluate(() => {
        const searchRow = document.querySelector('.ls-search-row');
        const inputWrap = document.querySelector('.ls-search-input');
        const rangeWrap = document.querySelector('.ls-search-range');
        const tz = document.querySelector('.ls-range-tz');
        const iBox = inputWrap?.getBoundingClientRect();
        const rBox = rangeWrap?.getBoundingClientRect();
        return {
          flexWrap: searchRow ? getComputedStyle(searchRow).flexWrap : null,
          sameRow: Boolean(iBox && rBox && Math.abs(rBox.top - iBox.top) < 6),
          tzVisible: tz ? getComputedStyle(tz).display !== 'none' : false,
        };
      });
      assert(
        layout1440.flexWrap === 'nowrap' && layout1440.sameRow && layout1440.tzVisible,
        'At 1440x900 (workspace=1384px), search input and range sit on one row with timezone visible',
        JSON.stringify(layout1440)
      );
    });

    // =========================================================================
    // 2. IMPORT, SEARCH, JSON TREE, FACETS, COLUMNS, COLORING & WORKSPACES
    // =========================================================================
    await section('2A. Multi-File Import (JSONL + Nginx + Syslog + Multiline) & Live Progress', async () => {
      await page.locator('nav.ls-workspace-rail button[aria-label="Import"]').click();
      await page.waitForURL(/#\/import/, { timeout: 10000 });
      await page.getByText('Drop log files here').waitFor({ state: 'visible', timeout: 10000 });

      // Stage the 4 core format files first so screenshot has zero prior-toast overlap
      await page.locator('input[type="file"]').setInputFiles([
        nestedJsonlPath,
        path.join(SAMPLE_LOGS_DIR, 'nginx-access.log'),
        path.join(SAMPLE_LOGS_DIR, 'linux-syslog.log'),
        path.join(SAMPLE_LOGS_DIR, 'java-stacktrace.log'),
      ]);

      await page.waitForFunction(
        () => document.querySelectorAll('.ls-imp-filerow').length === 4 && !document.body.innerText.includes('Detecting'),
        null,
        { timeout: 30000 }
      );

      const fileRowsText = await page.locator('.ls-imp-filerow').allInnerTexts();
      assert(
        fileRowsText.length === 4 && fileRowsText.every((t) => /·\s*\d+%/.test(t)),
        'All 4 files (JSONL, Nginx, Syslog, Multiline Java) auto-detected with match percentages',
        fileRowsText.join(' | ')
      );

      // Verify multiline folding badge on java-stacktrace.log
      const javaRow = page.locator('.ls-imp-filerow', { hasText: 'java-stacktrace.log' });
      const hasFoldingBadge = (await javaRow.locator('[aria-label^="Multiline folding:"]').count()) > 0;
      assert(hasFoldingBadge, 'java-stacktrace.log displays auto-detected Multiline folding indicator');

      // Select java-stacktrace.log so preview shows multiline folded records, then select nested-app.jsonl for screenshot
      await javaRow.click();
      await page.waitForTimeout(300);
      const javaPreviewRows = await page.locator('.ls-imp-prow').count();
      assert(
        javaPreviewRows > 0 && javaPreviewRows < 50,
        `Multiline folding joins 50 physical Java stacktrace lines into ${javaPreviewRows} folded preview records`
      );

      await page.locator('.ls-imp-filerow', { hasText: 'nested-app.jsonl' }).click();
      await page.waitForTimeout(300);
      await saveShot(page, 'ui-e2e-import-multiline.png');

      await page.getByRole('button', { name: /^Import 4 files$/ }).click();
      await page.getByText('Import complete', { exact: true }).waitFor({ state: 'visible', timeout: 60000 });
      const summaryText = await page.locator('body').innerText();
      assert(/4 files · [\d,]+ lines/i.test(summaryText) && !/failed/i.test(summaryText), 'All 4 log formats imported with zero failures');

      // Also verify live UploadProgress card with the multi-chunk file (~22,000 lines)
      await page.getByRole('button', { name: /View in LogSonic/i }).click();
      await page.getByRole('textbox', { name: 'Search logs' }).waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('nav.ls-workspace-rail button[aria-label="Import"]').click();
      await page.getByText('Drop log files here').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('input[type="file"]').setInputFiles([largeProgressJsonlPath]);
      await page.locator('.ls-imp-filerow').first().waitFor({ state: 'visible', timeout: 15000 });
      await page.waitForFunction(() => !document.body.innerText.includes('Detecting'), null, { timeout: 30000 });

      let sawProgressModal = false;
      const progressWatcher = page
        .locator('.ls-imp-modal[role="status"]', { hasText: /Importing 1 file/i })
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => {
          sawProgressModal = true;
        })
        .catch(() => {});

      await page.getByRole('button', { name: /^Import 1 file$/ }).click();
      await progressWatcher;
      await page.getByText('Import complete', { exact: true }).waitFor({ state: 'visible', timeout: 60000 });
      assert(sawProgressModal, 'Live UploadProgress modal ("Importing 1 file") rendered during multi-chunk upload');

      // Delete the bulk test source so counts below reflect the 4 core formats cleanly
      await api('DELETE', `/sources/${encodeURIComponent('file.bulk-progress.jsonl')}`);
      await page.reload({ waitUntil: 'domcontentloaded' });
    });

    await section('2B. Search Boolean/Field Queries, Shortcuts (/, Cmd+K) & History Recall (↑/↓)', async () => {
      // Navigate to Home with wide relative range so all historical + 2026 sample logs match
      await page.goto(`${BASE_URL}/#/?isRelative=true&relativeValue=all-time`, {
        waitUntil: 'domcontentloaded',
        timeout: 20000,
      });
      const search = page.getByRole('textbox', { name: 'Search logs' });
      await search.waitFor({ state: 'visible', timeout: 15000 });

      const readMatches = async () => {
        const text = await page.locator('body').innerText();
        const m = text.match(/([\d,]+)\s+matches/);
        if (m) return Number(m[1].replace(/,/g, ''));
        if (/No matches|No logs match/.test(text)) return 0;
        return null;
      };

      await page.waitForFunction(() => /[\d,]+\s+matches/.test(document.body.innerText), null, { timeout: 15000 });
      const totalAll = await readMatches();
      assert(totalAll !== null && totalAll > 500, `All-time search displays ${totalAll} indexed matches`);

      // Test `/` and `Cmd+K` keyboard shortcuts focusing search input
      await search.blur();
      await page.locator('.ls-header-brand').click();
      await page.keyboard.press('/');
      assert(
        await search.evaluate((el) => document.activeElement === el),
        'Pressing "/" focuses the Search logs input'
      );
      await search.blur();
      await page.locator('.ls-header-brand').click();
      await page.keyboard.press('Meta+k');
      assert(
        await search.evaluate((el) => document.activeElement === el),
        'Pressing Cmd+K focuses the Search logs input'
      );

      // Boolean & field queries scoped to file.nested-app.jsonl (80 rows total)
      await search.fill('+_src:"file.nested-app.jsonl"');
      await search.press('Enter');
      await page.waitForFunction(() => /\b80\s+matches\b/.test(document.body.innerText), null, { timeout: 10000 });
      ok('Field query +_src:"file.nested-app.jsonl" returns exact 80 matches');

      await search.fill('+_src:"file.nested-app.jsonl" +level:"ERROR"');
      await search.press('Enter');
      await page.waitForFunction(
        () => {
          const m = document.body.innerText.match(/([\d,]+)\s+matches/);
          return m && Number(m[1].replace(/,/g, '')) > 0 && Number(m[1].replace(/,/g, '')) < 80;
        },
        null,
        { timeout: 10000 }
      );
      const errorMatches = await readMatches();
      assert(errorMatches === 29, `Boolean +level:"ERROR" narrows nested-app.jsonl to ${errorMatches} matches`);

      await search.fill('+_src:"file.nested-app.jsonl" +level:"ERROR" -service:"payments"');
      await search.press('Enter');
      await page.waitForFunction(
        (prev) => {
          const m = document.body.innerText.match(/([\d,]+)\s+matches/);
          return m && Number(m[1].replace(/,/g, '')) < prev;
        },
        errorMatches,
        { timeout: 10000 }
      );
      const excludedMatches = await readMatches();
      assert(
        excludedMatches !== null && excludedMatches < errorMatches,
        `Boolean exclusion -service:"payments" lowers matches from ${errorMatches} to ${excludedMatches}`
      );

      // Shell-style ArrowUp / ArrowDown history recall
      await search.fill('');
      await search.press('ArrowUp');
      assert(
        (await search.inputValue()) === '+_src:"file.nested-app.jsonl" +level:"ERROR" -service:"payments"',
        'First ArrowUp recalls most recent query'
      );
      await search.press('ArrowUp');
      assert(
        (await search.inputValue()) === '+_src:"file.nested-app.jsonl" +level:"ERROR"',
        'Second ArrowUp recalls previous query'
      );
      await search.press('ArrowDown');
      assert(
        (await search.inputValue()) === '+_src:"file.nested-app.jsonl" +level:"ERROR" -service:"payments"',
        'ArrowDown steps forward in query history'
      );
      await search.press('ArrowDown');
      assert((await search.inputValue()) === '', 'ArrowDown past newest entry restores empty draft');
    });

    await section('2C. Histogram Bucket Rendering & Drag-to-Zoom Time-Range Narrowing', async () => {
      // Switch time range to "Last 7 days" so the 4 days in nested-app.jsonl render as 4 distinct histogram buckets
      await page.locator('.ls-search-range button').first().click();
      const initPicker = page.locator('[role="dialog"][data-state="open"]');
      await initPicker.waitFor({ state: 'visible', timeout: 5000 });
      await initPicker.getByRole('tab', { name: /Relative/i }).click().catch(() => {});
      await initPicker.getByText('Last 7 days', { exact: true }).click();
      await initPicker.getByRole('button', { name: 'Close' }).click();
      await initPicker.waitFor({ state: 'detached', timeout: 5000 });

      const search = page.getByRole('textbox', { name: 'Search logs' });
      await search.fill('+_src:"file.nested-app.jsonl"');
      await search.press('Enter');
      await page.waitForFunction(() => /\b80\s+matches\b/.test(document.body.innerText), null, { timeout: 10000 });

      // Wait for deferred LogDistributionChart Recharts bars to render >= 4 distinct day buckets
      await page.waitForFunction(
        () => {
          const rects = Array.from(document.querySelectorAll('.recharts-bar-rectangle'))
            .map((el) => el.getBoundingClientRect())
            .filter((b) => b.width > 0 && b.height > 0);
          return rects.length >= 4;
        },
        null,
        { timeout: 15000 }
      );
      const barBoxes = await page
        .locator('.recharts-bar-rectangle')
        .evaluateAll((els) =>
          els
            .map((el) => el.getBoundingClientRect())
            .filter((b) => b.width > 0 && b.height > 0)
            .sort((a, b) => a.left - b.left)
        );
      assert(barBoxes.length >= 4, `Histogram renders ${barBoxes.length} non-empty time buckets across Last 7 days`);

      // Drag across the first two buckets to zoom into a narrower sub-window
      const firstBar = barBoxes[0];
      const secondBar = barBoxes[1];
      const yMid = firstBar.top + firstBar.height / 2;
      await page.mouse.move(firstBar.left + 2, yMid);
      await page.mouse.down();
      await page.mouse.move(secondBar.right - 2, yMid, { steps: 8 });
      await page.mouse.up();

      // Verify time range button switches to absolute formatted span ("Nov 30 ... – Dec ...") and matches < 80
      await page.waitForFunction(
        () => {
          const m = document.body.innerText.match(/([\d,]+)\s+matches/);
          return m && Number(m[1].replace(/,/g, '')) > 0 && Number(m[1].replace(/,/g, '')) < 80;
        },
        null,
        { timeout: 10000 }
      );
      const zoomedText = await page.locator('.ls-search-range').innerText();
      assert(
        /–/.test(zoomedText),
        `Histogram drag-to-zoom narrowed time range to absolute window (${zoomedText.replace(/\s+/g, ' ').trim()})`
      );

      // Reset time range back to "Last 7 days" via DateRangePicker UI so screenshots show multi-bucket histogram
      await page.locator('.ls-search-range button').first().click();
      const pickerDialog = page.locator('[role="dialog"][data-state="open"]');
      await pickerDialog.waitFor({ state: 'visible', timeout: 5000 });
      await pickerDialog.getByRole('tab', { name: /Relative/i }).click().catch(() => {});
      await pickerDialog.getByText('Last 7 days', { exact: true }).click();
      await pickerDialog.getByRole('button', { name: 'Close' }).click();
      await pickerDialog.waitFor({ state: 'detached', timeout: 5000 });
      await page.waitForFunction(() => /\b80\s+matches\b/.test(document.body.innerText), null, { timeout: 10000 });
      ok('DateRangePicker restores "Last 7 days" range (80 matches)');
    });

    await section('2D. Fields Panel Click-to-Include & Alt-Click-to-Exclude', async () => {
      const search = page.getByRole('textbox', { name: 'Search logs' });
      await page.locator('nav.ls-workspace-rail button[aria-label="Fields"]').click();
      await page.getByRole('button', { name: 'Refresh fields' }).waitFor({ state: 'visible', timeout: 10000 });

      const levelFacet = page.locator('button[aria-expanded]', { hasText: /^level/ }).first();
      await levelFacet.waitFor({ state: 'visible', timeout: 15000 });
      if ((await levelFacet.getAttribute('aria-expanded')) !== 'true') {
        await levelFacet.click();
      }

      const errorValBtn = page.locator('button', { hasText: /^ERROR/ }).first();
      await errorValBtn.waitFor({ state: 'visible', timeout: 10000 });
      await errorValBtn.click();
      await page.waitForFunction(
        () => (document.querySelector('input[aria-label="Search logs"]')?.value || '').includes('+level:"ERROR"'),
        null,
        { timeout: 10000 }
      );
      ok('Clicking ERROR in Fields panel appends +level:"ERROR"');

      const serviceFacet = page.locator('button[aria-expanded]', { hasText: /^service/ }).first();
      if ((await serviceFacet.getAttribute('aria-expanded')) !== 'true') {
        await serviceFacet.click();
      }
      const paymentsValBtn = page.locator('button', { hasText: /^payments/ }).first();
      await paymentsValBtn.waitFor({ state: 'visible', timeout: 10000 });
      await paymentsValBtn.click({ modifiers: ['Alt'] });
      await page.waitForFunction(
        () => (document.querySelector('input[aria-label="Search logs"]')?.value || '').includes('-service:"payments"'),
        null,
        { timeout: 10000 }
      );
      ok('Alt-clicking payments in Fields panel appends -service:"payments"');

      // Click ERROR again to toggle off +level:"ERROR" while keeping -service:"payments"
      await page.locator('button', { hasText: /^ERROR/ }).first().click();
      await page.waitForFunction(
        () => {
          const v = document.querySelector('input[aria-label="Search logs"]')?.value || '';
          return !v.includes('+level:"ERROR"') && v.includes('-service:"payments"');
        },
        null,
        { timeout: 10000 }
      );
      ok('Clicking active facet value again removes +level:"ERROR" while keeping exclusion');

      // Reset to clean nested-app.jsonl scope
      await search.fill('+_src:"file.nested-app.jsonl"');
      await search.press('Enter');
      await page.waitForFunction(() => /\b80\s+matches\b/.test(document.body.innerText), null, { timeout: 10000 });
    });

    await section('2E. Custom Columns, Fit Widths, Lock Layout, Row Coloring & Screenshot #1', async () => {
      // Custom columns: choose timestamp, level, service, trace_id, message
      await page.getByRole('button', { name: 'Choose columns' }).click();
      const colPopover = page.locator('[role="dialog"][data-state="open"]');
      await colPopover.waitFor({ state: 'visible', timeout: 5000 });
      await colPopover.getByRole('button', { name: 'Clear All' }).click();
      for (const col of ['level', 'service', 'trace_id', 'message']) {
        const cb = colPopover.locator(`#col-${col}`);
        if ((await cb.count()) > 0 && (await cb.getAttribute('data-state')) !== 'checked') {
          await cb.click();
        }
      }
      await colPopover.getByRole('button', { name: 'Close' }).last().click();
      await colPopover.waitFor({ state: 'detached', timeout: 5000 });

      for (const col of ['timestamp', 'level', 'service', 'trace_id', 'message']) {
        assert(
          (await page.locator(`th[data-column-id="${col}"]`).count()) === 1,
          `Custom column "${col}" is rendered in log table header`
        );
      }

      // Fit column widths
      await page.getByRole('button', { name: 'Fit column widths' }).click();
      ok('Fit column widths executed cleanly');

      // Lock layout & unlock layout
      await page.getByRole('button', { name: 'Lock layout' }).click();
      assert((await page.locator('.log-table.locked-table').count()) === 1, 'Lock layout adds .locked-table');
      assert(await page.getByRole('button', { name: 'Choose columns' }).isDisabled(), 'Choose columns disabled while locked');
      await page.getByRole('button', { name: 'Unlock layout' }).click();
      assert((await page.locator('.log-table.locked-table').count()) === 0, 'Unlock layout removes .locked-table');

      // Row coloring rule: level == ERROR -> Red
      await page.locator('nav.ls-workspace-rail button[aria-label="Row coloring"]').click();
      await page.getByRole('button', { name: 'Add rule' }).click();
      await page.locator('#rule-field').click();
      await page.getByRole('option', { name: 'level', exact: true }).click();
      await page.locator('#rule-value').fill('ERROR');
      await page.getByRole('button', { name: 'Save', exact: true }).click();

      await page.waitForFunction(
        () => document.querySelectorAll('tr.log-row.bg-red-100').length > 0,
        null,
        { timeout: 5000 }
      );
      const coloredCount = await page.locator('tr.log-row.bg-red-100').count();
      assert(coloredCount > 0, `Row coloring rule highlights ${coloredCount} visible ERROR rows with bg-red-100`);

      // Open Fields panel + Agent dock together at 1440x900 for Screenshot #1 (full Agentic Layout showcase!)
      await page.locator('nav.ls-workspace-rail button[aria-label="Fields"]').click();
      await page.waitForTimeout(400);
      await page.locator('.ls-header-agent').click();
      await page.locator('aside.ls-agent-dock').waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForTimeout(500);
      await saveShot(page, 'ui-e2e-agentic-workspace.png');

      // Close Agent dock & sidebar before JSON tree inspection so table has full width
      await page.getByRole('button', { name: 'Close agent' }).click();
      await page.locator('nav.ls-workspace-rail button[aria-label="Logs"]').click();
    });

    await section('2F. Expanded Log Row & Collapsible JSON Tree + Screenshot #2', async () => {
      // Expand first row in nested-app.jsonl
      const firstExpander = page.locator('.expander-button').first();
      await firstExpander.waitFor({ state: 'visible', timeout: 5000 });
      await firstExpander.click();

      // Switch from Extracted fields -> Raw log -> JSON tree
      await page.getByRole('button', { name: 'Raw log', exact: true }).click();
      assert((await page.locator('pre').count()) > 0, 'Raw log tab renders formatted JSON <pre>');

      await page.getByRole('button', { name: 'JSON tree', exact: true }).click();
      const tree = page.getByRole('region', { name: 'Log JSON tree' });
      await tree.waitFor({ state: 'visible', timeout: 5000 });

      // Root $ is expanded by default; nested $["request"] starts collapsed
      const reqToggle = tree.locator('button[aria-label=\'Toggle $["request"]\']');
      await reqToggle.waitFor({ state: 'visible', timeout: 5000 });
      assert(
        (await reqToggle.getAttribute('aria-expanded')) === 'false' &&
          (await reqToggle.textContent())?.includes('properties'),
        'Nested JSON object $["request"] starts collapsed showing property count summary'
      );

      // Expand $["request"] individually
      await reqToggle.click();
      assert(
        (await reqToggle.getAttribute('aria-expanded')) === 'true',
        'Clicking $["request"] expands nested object'
      );
      const itemsToggle = tree.locator('button[aria-label=\'Toggle $["request"]["items"]\']');
      await itemsToggle.waitFor({ state: 'visible', timeout: 5000 });
      assert(
        (await itemsToggle.getAttribute('aria-expanded')) === 'false',
        'Deeply nested array $["request"]["items"] starts collapsed'
      );

      // Expand all -> expands $["request"]["items"] and child objects
      await tree.getByRole('button', { name: 'Expand all', exact: true }).click();
      assert(
        (await itemsToggle.getAttribute('aria-expanded')) === 'true' &&
          (await tree.innerText()).includes('"sku"'),
        '"Expand all" opens every nested object/array in the JSON tree'
      );

      await saveShot(page, 'ui-e2e-json-tree-inspector.png');

      // Collapse all -> collapses root $
      const rootToggle = tree.locator('button[aria-label="Toggle $"]');
      await tree.getByRole('button', { name: 'Collapse all', exact: true }).click();
      assert(
        (await rootToggle.getAttribute('aria-expanded')) === 'false',
        '"Collapse all" collapses root JSON node'
      );

      // Collapse the expanded table row
      await firstExpander.click();
    });

    await section('2G. Saved Workspaces (Save, Reload Persistence, Restore & Delete)', async () => {
      const search = page.getByRole('textbox', { name: 'Search logs' });
      await search.fill('+_src:"file.nested-app.jsonl" +level:"ERROR"');
      await search.press('Enter');
      await page.waitForFunction(() => /\b29\s+matches\b/.test(document.body.innerText), null, { timeout: 10000 });

      await page.getByRole('button', { name: 'Workspace menu', exact: true }).click();
      await page.getByPlaceholder('Workspace name').fill('Payments Incident Triage');
      await page.getByPlaceholder('Description').fill('Nested JSONL ERROR view with custom columns');
      await page.getByRole('button', { name: 'Save as', exact: true }).click();
      await page.getByText('Payments Incident Triage', { exact: true }).last().waitFor({ state: 'visible', timeout: 10000 });
      await page.keyboard.press('Escape');

      // Clear search and columns, reload browser from scratch, then load the saved workspace
      await search.fill('');
      await search.press('Enter');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('textbox', { name: 'Search logs' }).waitFor({ state: 'visible', timeout: 15000 });

      await page.getByRole('button', { name: 'Workspace menu', exact: true }).click();
      await page.getByText('Payments Incident Triage', { exact: true }).last().click();

      await page.waitForFunction(
        () =>
          (document.querySelector('input[aria-label="Search logs"]')?.value || '') ===
          '+_src:"file.nested-app.jsonl" +level:"ERROR"',
        null,
        { timeout: 10000 }
      );
      assert(
        (await page.locator('th[data-column-id="trace_id"]').count()) === 1,
        'Reloading saved workspace restores query AND custom trace_id column'
      );

      // Delete workspace with confirmation
      await page.getByRole('button', { name: 'Workspace menu', exact: true }).click();
      page.once('dialog', (d) => d.accept());
      await page.getByTitle('Delete').last().click();
      await page.getByText('No saved workspaces', { exact: true }).waitFor({ state: 'visible', timeout: 10000 });
      await page.keyboard.press('Escape');
      ok('Saved workspace persisted across reload, restored state, and deleted cleanly');
    });

    // =========================================================================
    // 3. SOURCES CATALOG, WATCHED FOLDERS, STORAGE & STRICT OFFLINE CSP AUDIT
    // =========================================================================
    await section('3A. Sources Catalog UI (Rename, Path Re-Import, Delete & Screenshot #3)', async () => {
      // Ingest reimportLogPath via server-side path ingest so origin.path & import_options exist
      const start = await api('POST', '/ingest/start', {
        name: 'EDGE_ACCESS',
        pattern: '%{TIMESTAMP_ISO8601:timestamp} %{WORD:level} %{NOTSPACE:service} %{GREEDYDATA:message}',
        source: 'edge-access.log',
        meta: { _src: 'file.edge-access.log' },
      });
      const jobResp = await api('POST', '/ingest/file', {
        session_id: start.session_id,
        path: reimportLogPath,
      });
      // Wait for job completion
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const jobs = await api('GET', '/ingest/jobs');
        const j = (jobs.jobs || []).find((x) => x.job_id === jobResp.job_id);
        if (j && j.state === 'done') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await api('POST', '/ingest/end', { session_id: start.session_id });

      // Open Sources panel from LeftRail
      const search = page.getByRole('textbox', { name: 'Search logs' });
      await search.fill('');
      await search.press('Enter');
      await page.locator('nav.ls-workspace-rail button[aria-label="Sources"]').click();
      await page.locator('[data-testid="source-row"]').first().waitFor({ state: 'visible', timeout: 10000 });

      // 1. Verify browser-uploaded source disables Re-import
      const browserUploadedRow = page.locator('[data-testid="source-row"]', { hasText: 'file.nginx-access.log' });
      await browserUploadedRow.locator('button[aria-expanded]').click();
      assert(
        await browserUploadedRow.getByRole('button', { name: 'Re-import' }).isDisabled(),
        'Browser-uploaded source disables Re-import (no local disk path)'
      );

      // 2. Expand path-imported source (file.edge-access.log, 20 rows) -> Rename to "Prod Edge Logs"
      const edgeRow = page.locator('[data-testid="source-row"]', { hasText: 'file.edge-access.log' });
      await edgeRow.locator('button[aria-expanded]').click();
      assert(
        (await edgeRow.innerText()).includes('20 rows'),
        'Path-imported source initially shows 20 rows'
      );

      await edgeRow.getByRole('button', { name: 'Rename' }).click();
      const renameDialog = page.getByRole('dialog');
      await renameDialog.waitFor({ state: 'visible', timeout: 5000 });
      await renameDialog.getByLabel('Display name').fill('Prod Edge Logs');
      await renameDialog.getByRole('button', { name: 'Save name' }).click();
      await renameDialog.waitFor({ state: 'detached', timeout: 5000 });

      const renamedRow = page.locator('[data-testid="source-row"]', { hasText: 'Prod Edge Logs' });
      await renamedRow.waitFor({ state: 'visible', timeout: 5000 });
      assert(
        (await renamedRow.innerText()).includes('Stored as file.edge-access.log'),
        'Renamed source displays "Prod Edge Logs" and "Stored as file.edge-access.log"'
      );

      // 3. Append 5 lines on disk and trigger Re-import through UI confirm dialog
      const extraLines = Array.from(
        { length: 5 },
        (_, i) => `2026-12-03T12:01:0${i}Z WARN edge-proxy appended=${i} status=429`
      ).join('\n');
      appendFileSync(reimportLogPath, `${extraLines}\n`, 'utf8');

      await renamedRow.getByRole('button', { name: 'Re-import' }).click();
      const reimportDialog = page.getByRole('alertdialog');
      await reimportDialog.waitFor({ state: 'visible', timeout: 5000 });
      assert(
        (await reimportDialog.innerText()).includes('Re-import Prod Edge Logs?'),
        'Re-import confirmation names the display name "Prod Edge Logs"'
      );
      await reimportDialog.getByRole('button', { name: 'Re-import' }).click();

      await page.waitForFunction(
        () => {
          const rows = Array.from(document.querySelectorAll('[data-testid="source-row"]'));
          const target = rows.find((r) => r.textContent?.includes('Prod Edge Logs'));
          return target && target.textContent?.includes('25 rows');
        },
        null,
        { timeout: 15000 }
      );
      ok('Re-import replaces source rows and updates count from 20 -> 25 rows');

      // Wait for log table rows & distribution chart to finish reloading after re-import before capturing screenshot
      await page.locator('tr.log-row').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.waitForTimeout(400);
      await saveShot(page, 'ui-e2e-sources-catalog.png');

      // 4. Delete "Prod Edge Logs" via UI confirm dialog
      await renamedRow.getByRole('button', { name: 'Delete' }).click();
      const delDialog = page.getByRole('alertdialog');
      await delDialog.waitFor({ state: 'visible', timeout: 5000 });
      assert(
        (await delDialog.innerText()).includes('25 rows'),
        'Delete source confirmation reflects updated 25 rows'
      );
      await delDialog.getByRole('button', { name: 'Delete source' }).click();
      await renamedRow.waitFor({ state: 'detached', timeout: 10000 });
      ok('Deleted source disappears from Sources panel without page reload');
    });

    await section('3B. Settings -> Watched Folders & Storage Retention UI', async () => {
      // Navigate via LeftRail Settings button
      await page.locator('nav.ls-workspace-rail button[aria-label="Settings"]').click();
      await page.waitForURL(/#\/settings/, { timeout: 10000 });

      // Watched folders
      await page.locator('.ls-set-nav a', { hasText: 'Watched folders' }).click();
      await page.getByLabel('Folder to watch').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByLabel('Folder to watch').fill(watchDir);
      await page.getByRole('button', { name: 'Watch folder' }).click();

      const watchCard = page.locator('[data-testid="watch-card"]', { hasText: watchDir });
      await watchCard.waitFor({ state: 'visible', timeout: 10000 });

      copyFileSync(path.join(SAMPLE_LOGS_DIR, 'apache.log'), path.join(watchDir, 'apache.log'));
      await watchCard
        .locator('[data-testid="watch-file"]', { hasText: 'following' })
        .waitFor({ state: 'visible', timeout: 30000 });
      ok('Watched folder detects dropped apache.log and transitions to "following"');

      // Pause & Resume watch
      await watchCard.getByRole('button', { name: 'Pause' }).click();
      await page.waitForFunction(
        (dir) => {
          const cards = Array.from(document.querySelectorAll('[data-testid="watch-card"]'));
          const c = cards.find((el) => el.textContent?.includes(dir));
          return c && c.textContent?.includes('paused');
        },
        watchDir,
        { timeout: 10000 }
      );
      await watchCard.getByRole('button', { name: 'Resume' }).click();
      await page.waitForFunction(
        (dir) => {
          const cards = Array.from(document.querySelectorAll('[data-testid="watch-card"]'));
          const c = cards.find((el) => el.textContent?.includes(dir));
          return c && !c.textContent?.includes('paused');
        },
        watchDir,
        { timeout: 10000 }
      );
      ok('Watched folder pauses and resumes cleanly');

      // Stop watching via confirm dialog
      await watchCard.getByRole('button', { name: 'Delete' }).click();
      const stopDialog = page.getByRole('alertdialog');
      await stopDialog.waitFor({ state: 'visible', timeout: 5000 });
      await stopDialog.getByRole('button', { name: 'Stop watching' }).click();
      await watchCard.waitFor({ state: 'detached', timeout: 10000 });
      ok('Stopped watching folder via confirmation dialog');

      // Storage settings: seed old day, save/clear retention, delete day
      const oldDay = '2019-05-20';
      const sStart = await api('POST', '/ingest/start', {
        name: 'OLD_SHARD',
        pattern: '%{TIMESTAMP_ISO8601:timestamp} %{WORD:level} %{GREEDYDATA:message}',
        source: 'old-shard.log',
        meta: { _src: 'file.old-shard.log' },
      });
      await api('POST', '/ingest/logs', {
        session_id: sStart.session_id,
        logs: Array.from({ length: 6 }, (_, i) => `${oldDay}T08:00:0${i}Z INFO archival row ${i}`),
      });
      await api('POST', '/ingest/end', { session_id: sStart.session_id });

      await page.locator('.ls-set-nav a', { hasText: 'Storage' }).click();
      await page.locator('[data-testid="storage-day"]').first().waitFor({ state: 'visible', timeout: 10000 });

      const retentionInput = page.getByLabel('Retention days');
      await retentionInput.fill('3650');
      await page.getByRole('button', { name: 'Save' }).click();
      await page.locator('[data-testid="storage-retention"]', { hasText: 'Set here' }).waitFor({ timeout: 10000 });
      await page.getByRole('button', { name: /Clear/ }).click();
      await page.locator('[data-testid="storage-retention"]', { hasText: 'Nothing set' }).waitFor({ timeout: 10000 });
      ok('Storage retention override saves to config.json and clears back to default');

      await page.getByRole('button', { name: `Delete ${oldDay}` }).click();
      const dayDialog = page.getByRole('alertdialog');
      await dayDialog.waitFor({ state: 'visible', timeout: 5000 });
      await dayDialog.getByRole('button', { name: 'Delete day' }).click();
      await page.locator('[data-testid="storage-day"]', { hasText: oldDay }).waitFor({ state: 'detached', timeout: 10000 });
      ok(`Deleted storage day shard ${oldDay} via confirmation dialog`);
    });

    await section('3C. Strict Zero-Egress CSP, Zero PageError & Zero Console.Error Audit', async () => {
      assert(allRequests.length >= 30, `Recorded ${allRequests.length} local browser requests across full E2E run`);
      assert(
        externalOffenders.length === 0,
        'Zero external/non-loopback network requests (strict offline guarantee)',
        externalOffenders.join(', ')
      );
      assert(
        cspViolations.length === 0,
        'Zero Content-Security-Policy (securitypolicyviolation) events',
        JSON.stringify(cspViolations)
      );
      assert(
        pageErrors.length === 0,
        'Zero uncaught browser pageerror exceptions',
        pageErrors.join(' | ')
      );
      assert(
        consoleErrors.length === 0,
        `Zero unexpected console.error messages (got ${consoleErrors.length})`,
        consoleErrors.slice(0, 5).join(' | ')
      );
    });
  } finally {
    await context.close();
    await browser.close();
    rmSync(scratchDir, { recursive: true, force: true });
  }

  console.log(`\n${'─'.repeat(48)}`);
  console.log(`Agentic UI E2E Results: ${passed} passed, ${failed} failed`);
  if (failures.length > 0) {
    console.error('\nFailures:');
    for (const f of failures) console.error(`  - ${f}`);
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  rmSync(scratchDir, { recursive: true, force: true });
  process.exit(1);
});
