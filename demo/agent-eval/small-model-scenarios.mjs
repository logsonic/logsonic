// Small-model regression scenarios for the agent dock (see README.md, "Small-model scenarios").
// Usage: [SET=easy|hard|big] [MODEL=lfm3-logsonic] node demo/agent-eval/small-model-scenarios.mjs <backend-binary> <label> [reps]
// Needs Ollama serving MODEL on localhost:11434 and the frontend dev server at FRONTEND
// (default http://127.0.0.1:5173, started with VITE_API_BASE_URL=http://127.0.0.1:8097).
// Each repetition starts the given backend on port 8097 with fresh storage and drives the real dock.
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const S = process.env.OUT || '/tmp/logsonic-agent-small-model';
const require = createRequire(path.join(root, 'frontend/package.json'));
const { chromium } = require('playwright');
const [bin, label = 'run', repsArg] = process.argv.slice(2);
if (!bin) { console.error('usage: node small-model-scenarios.mjs <backend-binary> <label> [reps]'); process.exit(2); }
const reps = Number(repsArg || 3);
const out = path.join(S, 'runs', label + '-' + (process.env.SET || 'easy'));
await mkdir(out, { recursive: true });
const PORT = process.env.PORT || '8097';
const FRONT = process.env.FRONTEND || 'http://127.0.0.1:5173';
const logs = path.join(root, 'demo/agent-logs');

const easy = [
  {
    id: 'import-summarize',
    prompt: `Import all logs from ${logs} and summarize the errors.`,
    check: t => ({
      imported: t.steps.some(s => s.tool === 'ingest_local' && !s.is_error),
      answered: !!t.answer && !t.error,
      root_cause: /pool|database|connection/i.test(t.answer),
      count_18: /\b18\b/.test(t.answer),
    }),
  },
  {
    id: 'trace-followup',
    prompt: 'Show the evidence for trace order-018 across all three services. Do not reimport.',
    check: t => {
      const ev = JSON.stringify(t.steps);
      return {
        queried: t.steps.some(s => /query_logs|log_context|ui_/.test(s.tool) && !s.is_error),
        no_reimport: !t.steps.some(s => s.tool.startsWith('ingest_')),
        three_sources: ['checkout.jsonl', 'gateway.jsonl', 'payments.jsonl'].every(x => ev.includes(x)),
        answered: !!t.answer && !t.error,
      };
    },
  },
  {
    id: 'ui-filter',
    prompt: 'Show only ERROR logs from payments.jsonl in the table and tell me how many there are.',
    check: (t, ui) => ({
      ui_tool: t.steps.some(s => s.tool.startsWith('ui_') && !s.is_error),
      search_applied: /error/i.test(ui.search),
      count_6: /\b6\b/.test(t.answer),
      answered: !!t.answer && !t.error,
    }),
  },
  {
    id: 'open-ended',
    fresh: true,
    prompt: 'What went wrong in these logs, and when did it start?',
    check: t => ({
      used_tools: t.steps.length > 0,
      root_cause: /pool|database|connection/i.test(t.answer),
      start_time: /10:1[78]/.test(t.answer),
      answered: !!t.answer && !t.error,
    }),
  },
];


// SET=big reads the generated eval day: python3 demo/agent-eval/generate_incidents.py --out <dir>, then EVAL_DIR=<dir>.
const ev = path.join(process.env.EVAL_DIR || '/tmp/logsonic-agent-eval', 'logs');
const ok = t => !!t.answer && !t.error;
const hard = [
  { id: 'h-import', prompt: `Import all logs from ${logs}.`, check: t => ({ imported: t.steps.some(s => s.tool === 'ingest_local' && !s.is_error), answered: ok(t) }) },
  { id: 'h-count-short-source', prompt: 'How many errors are in payments?', check: t => ({ count_6: /\b6\b/.test(t.answer), answered: ok(t) }) },
  { id: 'h-compare', prompt: 'Compare 10:00-10:15 with 10:15-10:30. How many errors in each window?', check: t => ({ zero: /\b(0|zero|no errors|none)\b/i.test(t.answer), eighteen: /\b18\b/.test(t.answer), answered: ok(t) }) },
  { id: 'h-before-first-error', prompt: 'What happened just before the first error?', check: t => ({ warning: /nearing|49|10:17/.test(t.answer), answered: ok(t) }) },
  { id: 'h-save-view', prompt: 'Save a view of the payments errors called pool-exhaustion.', check: t => ({ saved: t.steps.some(s => /save_view|ui_save_workspace/.test(s.tool) && !s.is_error), answered: ok(t) }) },
  { id: 'h-trace-ids', prompt: 'Which trace IDs failed?', check: t => ({ first: /order-018/.test(t.answer), last: /order-023/.test(t.answer), answered: ok(t) }) },
  { id: 'h-ui-gateway', prompt: 'Show only the gateway logs with status 503 in the table.', check: (t, ui) => ({ ui_tool: t.steps.some(s => s.tool.startsWith('ui_') && !s.is_error), rows_6: /(^|\D)6\s+matches/.test(ui.body), answered: ok(t) }) },
];
const big = [
  { id: 'b-import', prompt: `Import ${ev}/auth.jsonl and ${ev}/payments.jsonl.`, check: t => ({ imported: t.steps.filter(s => s.tool === 'ingest_local' && !s.is_error).length >= 1 && /payments/.test(JSON.stringify(t.steps)) && /auth/.test(JSON.stringify(t.steps)), answered: ok(t) }) },
  { id: 'b-intrusion', prompt: 'Were there failed logins for svc-backup? Did any login for that account succeed, and from which IP?', check: t => ({ ip: /185\.220\.101\.47/.test(t.answer), answered: ok(t) }) },
  { id: 'b-payments', fresh: true, prompt: 'Why are payments being declined after 11:30? Look at psp_code and currency.', check: t => ({ jpy: /JPY/.test(t.answer), code: /invalid_amount/.test(t.answer), answered: ok(t) }) },
  { id: 'b-open', fresh: true, prompt: 'Find anything unusual in auth.jsonl.', check: t => ({ account: /svc-backup/.test(t.answer), answered: ok(t) }) },
];
const scenarios = { easy, hard, big }[process.env.SET || 'easy'];
const wait = ms => new Promise(r => setTimeout(r, ms));
async function startBackend(rep) {
  const child = spawn(bin, ['-host', '127.0.0.1', '-port', String(PORT), '-auto-port=false', '-storage', path.join(out, `store-${rep}`)], {
    // Defaults are a local Ollama; set LOGSONIC_AGENT_PROVIDER, LOGSONIC_AGENT_PROXY_URL,
    // LOGSONIC_AGENT_MODEL (and LOGSONIC_AGENT_PROXY_KEY) to run the same scenarios on another endpoint.
    env: {
      LOGSONIC_AGENT_PROVIDER: 'openai',
      LOGSONIC_AGENT_PROXY_URL: 'http://localhost:11434/v1/chat/completions',
      LOGSONIC_AGENT_MODEL: process.env.MODEL || 'lfm3-logsonic',
      ...process.env,
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/v1/agent/status`); if (r.ok) return child; } catch {}
    await wait(250);
  }
  throw new Error('backend did not start');
}

const askAgent = async (page, text, shot) => {
  const turns = page.locator('.ls-turn');
  const before = await turns.count();
  await page.getByRole('textbox', { name: 'Message the agent' }).fill(text);
  await page.getByRole('button', { name: 'Send message' }).click();
  const turn = turns.nth(before);
  const t0 = Date.now();
  let midShot = false, approvals = 0;
  for (;;) {
    if (await turn.locator('.ls-turn-meta, .ls-turn-error').count()) break;
    if (Date.now() - t0 > 240000) { await page.getByRole('button', { name: 'Stop' }).click().catch(() => {}); await wait(1500); break; }
    const approve = page.getByRole('button', { name: 'Approve once' });
    if (await approve.count()) { approvals++; await page.screenshot({ path: shot.replace('.png', `-approval${approvals}.png`) }); await approve.click().catch(() => {}); }
    if (!midShot && Date.now() - t0 > 4000) { midShot = true; await page.screenshot({ path: shot.replace('.png', '-mid.png') }); }
    await wait(400);
  }
  const ms = Date.now() - t0;
  await wait(600);
  await page.screenshot({ path: shot });
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('logsonic-agent') || '{}'));
  const session = saved.state?.sessions?.find(s => s.id === saved.state.activeId);
  const last = session?.turns?.[session.turns.length - 1] || {};
  const steps = (last.items || []).filter(i => i.kind === 'step').map(i => ({
    ...i.step,
    is_error: Boolean(i.step.is_error || i.step.status === 'error'),
  }));
  const search = await page.locator('input[aria-label="Search logs"]').inputValue().catch(() => '');
  const body = await page.locator('body').innerText().catch(() => '');
  return { answer: last.answer || '', error: last.error, steps, ms, approvals, timeout: ms > 240000, ui: { search, body } };
};

const results = [];
const browser = await chromium.launch({ headless: true });
for (let rep = 1; rep <= reps; rep++) {
  const backend = await startBackend(rep);
  try {
    let context, page;
    for (const sc of scenarios) {
      if (!page || sc.fresh) {
        if (context) await context.close();
        context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        page = await context.newPage();
        page.on('pageerror', e => results.push({ rep, scenario: 'pageerror', error: e.message }));
        await page.goto(`${FRONT}/#/agent`);
        await page.getByRole('textbox', { name: 'Message the agent' }).waitFor();
        if (rep === 1) await page.screenshot({ path: path.join(out, `empty-${sc.id}.png`) });
      }
      const t = await askAgent(page, sc.prompt, path.join(out, `r${rep}-${sc.id}.png`));
      const checks = sc.check(t, t.ui);
      const row = { rep, scenario: sc.id, ms: t.ms, tools: t.steps.map(s => s.tool + (s.is_error ? '!' : '')), checks, pass: Object.values(checks).every(Boolean), error: t.error, words: t.answer.split(/\s+/).filter(Boolean).length, tool_errors: t.steps.filter(s => s.is_error).length, no_ui_claim: /no ui (session|is connected|connected)|ui (is )?not connected/i.test(t.answer), approvals: t.approvals, timeout: t.timeout, answer: t.answer, steps: t.steps.map(s => ({ tool: s.tool, input: s.input, is_error: s.is_error, output: JSON.stringify(s.output ?? '').slice(0, 600) })) };
      results.push(row);
      console.log(JSON.stringify({ rep, scenario: sc.id, ms: t.ms, pass: row.pass, checks, tools: row.tools, error: t.error }));
      await writeFile(path.join(out, 'results.json'), JSON.stringify(results, null, 2));
    }
    if (context) await context.close();
  } finally {
    backend.kill('SIGTERM');
    await wait(1200);
  }
}
await browser.close();
const summary = {};
for (const r of results.filter(r => r.checks)) {
  const s = (summary[r.scenario] ||= { runs: 0, pass: 0, ms: [], checks: {}, tool_errors: 0, no_ui_claim: 0, words: [] }); s.tool_errors += r.tool_errors; s.no_ui_claim += r.no_ui_claim ? 1 : 0; s.words.push(r.words);
  s.runs++; if (r.pass) s.pass++; s.ms.push(r.ms);
  for (const [k, v] of Object.entries(r.checks)) s.checks[k] = (s.checks[k] || 0) + (v ? 1 : 0);
}
await writeFile(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2));
console.log('SUMMARY ' + JSON.stringify(summary));
