#!/usr/bin/env node
/**
 * Unified cross-platform dev orchestrator -- zero third-party dependencies.
 *
 *   npm run dev          frontend + backend
 *   npm run dev:fe       frontend only (Vite HMR)
 *   npm run dev:be       backend only (go run)
 *   npm run dev:hot      frontend + backend, backend hot reload
 *   npm run dev:be:hot   backend only, hot reload
 *
 * Ports: BACKEND_PORT (default 8080), FRONTEND_PORT (default 8081).
 *
 * Backend hot reload uses `air` when available (PATH or GOPATH/bin);
 * otherwise a built-in watcher rebuilds and restarts the server on
 * *.go / go.mod / go.sum changes -- works on Windows with no extra install.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FRONTEND_DIR = path.join(ROOT, 'frontend');
const BACKEND_DIR = path.join(ROOT, 'backend');

const argv = process.argv.slice(2);
const wantFE = argv.includes('--fe') || !argv.includes('--be');
const wantBE = argv.includes('--be') || !argv.includes('--fe');
const wantHot = argv.includes('--hot');

const BE_PORT = process.env.BACKEND_PORT || '8080';
const FE_PORT = process.env.FRONTEND_PORT || '8081';

const IS_WIN = process.platform === 'win32';
const NPM = IS_WIN ? 'npm.cmd' : 'npm';
const GO = IS_WIN ? 'go.exe' : 'go';

const paint = {
  web: (s) => `\x1b[36m${s}\x1b[0m`, // cyan
  api: (s) => `\x1b[35m${s}\x1b[0m`, // magenta
  dim: (s) => `\x1b[90m${s}\x1b[0m`,
  warn: (s) => `\x1b[33m${s}\x1b[0m`,
};

// ---------------------------------------------------------------------------
// Process lifecycle: every spawned child is registered so Ctrl+C / exit
// kills the whole tree (on Windows via `taskkill /T /F`, on POSIX via the
// detached process group so `go run` / `vite` grandchildren do not orphan).
// ---------------------------------------------------------------------------
const children = new Set();
const watchers = [];

function treeKill(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  if (IS_WIN) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    }
  }
}

function cleanup() {
  for (const ch of children) treeKill(ch);
  children.clear();
  for (const w of watchers) {
    try {
      w.close();
    } catch {
      /* ignore */
    }
  }
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    cleanup();
    process.exit(130);
  });
}
process.on('exit', cleanup);

// ---------------------------------------------------------------------------
// Job helpers
// ---------------------------------------------------------------------------
function linePrinter(tag, paintFn) {
  let rest = '';
  return (chunk, isError = false) => {
    rest += chunk.toString();
    let idx;
    while ((idx = rest.indexOf('\n')) !== -1) {
      const line = rest.slice(0, idx).replace(/\r$/, '');
      rest = rest.slice(idx + 1);
      if (!line.trim()) continue;
      const stream = isError ? process.stderr : process.stdout;
      stream.write(`${paintFn(`[${tag}]`)} ${line}\n`);
    }
  };
}

function startJob(tag, paintFn, cmd, args, opts = {}) {
  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    shell: opts.shell ?? false,
    detached: !IS_WIN,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  const print = linePrinter(tag, paintFn);
  child.stdout?.on('data', (d) => print(d));
  child.stderr?.on('data', (d) => print(d, true));
  child.on('exit', (code) => {
    children.delete(child);
    if (code) {
      process.stdout.write(`${paintFn(`[${tag}]`)} ${paint.warn(`exited with code ${code}\n`)}`);
    }
  });
  return child;
}

// ---------------------------------------------------------------------------
// Frontend (Vite dev server + HMR)
// ---------------------------------------------------------------------------
function startFrontend() {
  if (!fs.existsSync(path.join(FRONTEND_DIR, 'node_modules'))) {
    process.stderr.write(
      `${paint.web('[web]')} ${paint.warn('frontend/node_modules missing -- run: npm ci --prefix frontend\n')}`,
    );
    process.exit(1);
  }
  process.stdout.write(`${paint.web('[web]')} Vite dev + HMR -> http://localhost:${FE_PORT}\n`);
  // --strictPort: fail loudly instead of silently drifting to 8082 when busy.
  startJob('web', paint.web, NPM, ['run', 'dev', '--', '--strictPort'], {
    cwd: FRONTEND_DIR,
    env: { PORT: FE_PORT },
    shell: IS_WIN,
  });
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------
function goRunJob() {
  return startJob('api', paint.api, GO, ['run', '.', '-port', BE_PORT, '-auto-port=false'], {
    cwd: BACKEND_DIR,
  });
}

function findAir() {
  const exe = IS_WIN ? 'air.exe' : 'air';
  const goBin = process.env.GOPATH
    ? path.join(process.env.GOPATH, 'bin')
    : path.join(process.env.USERPROFILE || process.env.HOME || '', 'go', 'bin');
  const local = path.join(goBin, exe);
  if (fs.existsSync(local)) return local;
  const probe = spawnSync(exe, ['-v'], { shell: IS_WIN, stdio: 'ignore' });
  if (probe.status === 0) return exe;
  return null;
}

function startHotReloadBackend() {
  const air = findAir();
  if (air) {
    process.stdout.write(`${paint.api('[api]')} air hot reload -> http://localhost:${BE_PORT}\n`);
    startJob('api', paint.api, air, ['-c', '.air.toml'], {
      cwd: BACKEND_DIR,
      env: { PORT: BE_PORT, LOGSONIC_AUTO_PORT: '0', LOGSONIC_APP: '0' },
    });
    return;
  }
  process.stdout.write(
    `${paint.api('[api]')} ${paint.dim(
      'air not found -- using built-in watcher (tip: go install github.com/air-verse/air@latest)\n',
    )}`,
  );
  startWatcherBackend();
}

const IGNORED_WATCH_DIRS = /(^|[\\/])(tmp|vendor|\.git|pkg[\\/]static[\\/]dist)([\\/]|$)/;

function startWatcherBackend() {
  const bin = path.join(BACKEND_DIR, 'tmp', IS_WIN ? 'main-dev.exe' : 'main-dev');
  let serverChild = null;
  let timer = null;
  let building = false;
  let lastBuildEnd = 0;

  const buildAndStart = () => {
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    const built = spawnSync(GO, ['build', '-o', bin, '.'], { cwd: BACKEND_DIR, encoding: 'utf8' });
    lastBuildEnd = Date.now();
    if (built.status !== 0) {
      const out = `${built.stdout || ''}${built.stderr || ''}`.trim();
      process.stdout.write(
        `${paint.api('[api]')} ${paint.warn('build failed:')}\n${out}\n${paint.api('[api]')} ${paint.dim(
          'waiting for next change...\n',
        )}`,
      );
      return;
    }
    process.stdout.write(`${paint.api('[api]')} ${paint.dim('build ok -> starting...\n')}`);
    serverChild = startJob('api', paint.api, bin, ['-port', BE_PORT, '-auto-port=false'], {
      cwd: BACKEND_DIR,
    });
  };

  const restart = () => {
    building = true;
    if (serverChild) {
      treeKill(serverChild);
      children.delete(serverChild);
      serverChild = null;
    }
    buildAndStart();
    building = false;
  };

  const schedule = () => {
    if (building || Date.now() - lastBuildEnd < 300) return;
    clearTimeout(timer);
    timer = setTimeout(restart, 400);
  };

  buildAndStart();

  const onChange = (_event, filename) => {
    // filename can be null on some rename events (Windows) -- rebuild then too.
    if (filename) {
      const name = String(filename);
      if (IGNORED_WATCH_DIRS.test(name)) return;
      if (!/\.(go|mod|sum)$/.test(name)) return;
    }
    schedule();
  };

  try {
    const w = fs.watch(BACKEND_DIR, { recursive: true }, onChange);
    watchers.push(w);
  } catch (err) {
    process.stderr.write(
      `${paint.api('[api]')} ${paint.warn(
        `fs.watch unavailable (${err.message}) -- hot reload disabled, server keeps running\n`,
      )}`,
    );
  }
}

function startBackend() {
  if (wantHot) {
    startHotReloadBackend();
    return;
  }
  process.stdout.write(`${paint.api('[api]')} go run -> http://localhost:${BE_PORT}\n`);
  goRunJob();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
console.log(paint.dim('logsonic dev orchestrator'));
console.log(
  `  UI  ${paint.web(`http://localhost:${FE_PORT}`)}   API  ${paint.api(`http://localhost:${BE_PORT}`)}   hot  ${
    wantHot ? paint.warn('on') : paint.dim('off')
  }`,
);
console.log(paint.dim('  Ctrl+C stops everything\n'));

if (wantFE) startFrontend();
if (wantBE) startBackend();
