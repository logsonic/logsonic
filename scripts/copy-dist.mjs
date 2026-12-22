#!/usr/bin/env node
/**
 * Copy frontend/dist -> backend/pkg/static/dist for //go:embed (cross-platform
 * replacement for the bash-only `cp -rf` script so Windows PowerShell / cmd work).
 *
 *   npm run copy:dist                  # copy an existing frontend/dist
 *   npm run build:embed                # build frontend, then copy
 */

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'frontend', 'dist');
const DST = path.join(ROOT, 'backend', 'pkg', 'static', 'dist');

if (!existsSync(path.join(SRC, 'index.html'))) {
  console.error('frontend/dist/index.html not found — build first: npm run build --prefix frontend');
  process.exit(1);
}

rmSync(DST, { recursive: true, force: true });
mkdirSync(DST, { recursive: true });
cpSync(SRC, DST, { recursive: true });
console.log('copied frontend/dist -> backend/pkg/static/dist');
