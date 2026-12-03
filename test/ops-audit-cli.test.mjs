/**
 * Goal 6 / AC5 tests: the ops:audit entry point. Budget refusal BEFORE any
 * provider call, the batch report + AI metrics shape from a stubbed run
 * (clearly labelled stubbed=true; no spend), and credential-freedom of the
 * printed summary. Every case is a real subprocess with a hermetic env.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function run(env, extraArgs = []) {
  return spawnSync(process.execPath, ['scripts/ops_audit.mjs', ...extraArgs], {
    cwd: REPO,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

async function fixtureJournal(dir, day) {
  const lines = [
    { timestamp: `${day}T10:00:00.000Z`, eventType: 'POSITION_CLOSED', symbol: 'BTCUSDT', side: 'LONG', quantity: 0.002, price: 100, pnl: -1, fee: null, reason: 'EXCHANGE_CONFIRMED_REDUCE', metadata: {} },
    { timestamp: `${day}T10:05:00.000Z`, eventType: 'POSITION_CLOSED', symbol: 'BTCUSDT', side: 'LONG', quantity: 0.002, price: 101, pnl: 0.5, fee: null, reason: 'EXCHANGE_CONFIRMED_REDUCE', metadata: {} },
    { timestamp: `${day}T10:06:00.000Z`, eventType: 'AI_DECISION_CALL', symbol: 'BTCUSDT', reason: 'OK', metadata: { cost: { spent: true, input: 1200, output: 200, unit: 'tokens' }, purpose: 'ops', call_kind: 'entry', decision_id: 'seed' } },
  ];
  const journalFile = path.join(dir, 'journal', 'journal.jsonl.demo');
  await fs.mkdir(path.join(dir, 'journal'), { recursive: true });
  await fs.writeFile(journalFile, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return journalFile;
}

test('ops:audit refuses BEFORE any provider work when the global cost cap is reached', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-audit-'));
  const day = new Date().toISOString().slice(0, 10);
  await fixtureJournal(dir, day);
  const result = run({
    TRADING_MODE: 'DEMO', BYBIT_DEMO: 'true', BYBIT_DEMO_API_KEY: 'placeholder-not-a-secret', BYBIT_DEMO_API_SECRET: 'placeholder-not-a-secret',
    AI_TRADER_ENABLED: 'true',
    PAPER_JOURNAL_FILE: path.join(dir, 'journal', 'journal.jsonl'),
    PAPER_ENGINE_MAX_COST_PER_DAY: '100',
  });
  assert.equal(result.status, 3, `expected the refusal exit code, got: ${result.stderr}`);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.status, 'DAILY_COST_CAP', 'the seed call (1400 tokens) is replayed and blocks the audit batch');
  await fs.rm(dir, { recursive: true, force: true });
});

test('ops:audit stubbed run writes the batch report and prints a labelled JSON summary (AC5)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-audit-'));
  const day = new Date().toISOString().slice(0, 10);
  await fixtureJournal(dir, day);
  const stub = path.join(dir, 'stub.json');
  await fs.writeFile(stub, JSON.stringify({
    findings: [{ severity: 'info', text: '2 closed trades, mixed PnL' }],
    proposals: [{ target: 'prompt', contentRef: 'tighten-rationale', rationale: 'shorter hypotheses correlated with better outcomes' }],
  }));
  const result = run({
    TRADING_MODE: 'DEMO', BYBIT_DEMO: 'true', BYBIT_DEMO_API_KEY: 'placeholder-not-a-secret', BYBIT_DEMO_API_SECRET: 'placeholder-not-a-secret',
    AI_TRADER_ENABLED: 'false',
    PAPER_JOURNAL_FILE: path.join(dir, 'journal', 'journal.jsonl'),
  }, ['--stub-response', stub, '--proposals-dir', path.join(dir, 'audits'), '--limit', '2']);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.stubbed, true, 'offline evidence is explicitly labelled');
  assert.equal(payload.ai_metrics, null, 'a stub spends nothing and must not claim metrics');
  assert.equal(payload.snapshot.outcomes.closed, 2);
  assert.equal(payload.snapshot.outcomes.pnl, -0.5);
  const report = JSON.parse(await fs.readFile(payload.reportPath, 'utf8'));
  assert.equal(report.findings.length, 1);
  assert.equal(report.proposalIds.length, 1);
  // The summary contains no credential-shaped content.
  assert.ok(!/placeholder-not-a-secret|api[_-]?key|secret/i.test(result.stdout));
  // A stub run does NOT consume budget: the journal gained no AI_DECISION_CALL.
  const journalLines = (await fs.readFile(path.join(dir, 'journal', 'journal.jsonl.demo'), 'utf8')).trim().split('\n');
  assert.equal(journalLines.length, 3, 'ops:audit --stub-response never appends spend telemetry');
  await fs.rm(dir, { recursive: true, force: true });
});
