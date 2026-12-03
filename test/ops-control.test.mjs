/**
 * Demo-ops v1 ops surface tests (AC4): every control is FILE-BACKED (survives
 * a fresh control instance = a loop restart), the kill wrapper writes exactly
 * the existing KILL_SWITCH path (parity, no second switch), and the status
 * document labels genuine vs controlled decisions and never leaks secrets.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { buildOpsStatus, createOpsControl } from '../src/ops/control.mjs';
import { JOURNAL_EVENT } from '../src/state/journal.mjs';

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-control-'));
  return {
    dir,
    control: createOpsControl({
      pauseFile: path.join(dir, 'OPS_PAUSE'),
      killSwitchFile: path.join(dir, 'KILL_SWITCH'),
      heartbeatFile: path.join(dir, 'ops-heartbeat.json'),
    }),
  };
}

test('OPS CONTROL: pause/resume/kill are file-backed and survive a fresh instance (loop restart)', async () => {
  const { dir, control } = await fixture();
  assert.equal(await control.isPaused(), false);
  await control.pause('owner via telegram');
  assert.equal(await control.isPaused(), true);
  // A brand-new control object (a restarted loop) reads the SAME pause state.
  const reopened = createOpsControl({
    pauseFile: path.join(dir, 'OPS_PAUSE'),
    killSwitchFile: path.join(dir, 'KILL_SWITCH'),
    heartbeatFile: path.join(dir, 'ops-heartbeat.json'),
  });
  assert.equal(await reopened.isPaused(), true, 'pause is durable across process restarts — no in-memory control state');
  await reopened.resume();
  assert.equal(await control.isPaused(), false);
  await control.kill('emergency');
  assert.equal(await control.isKillArmed(), true);
  // Kill parity: the marker is a file at the configured KILL_SWITCH path — the
  // exact file createDemoKillSwitchRefresh watches. Same semantics, no second.
  const raw = JSON.parse(await fs.readFile(path.join(dir, 'KILL_SWITCH'), 'utf8'));
  assert.equal(raw.kind, 'KILL_SWITCH');
  assert.equal(raw.reason, 'emergency');
  await fs.rm(dir, { recursive: true, force: true });
});

test('OPS CONTROL: pause and kill files must differ; heartbeat round-trips and ignores foreign schema', async () => {
  const { dir, control } = await fixture();
  assert.throws(() => createOpsControl({ pauseFile: 'x', killSwitchFile: 'x', heartbeatFile: 'y' }), /must differ/);
  await control.heartbeat({ pid: process.pid, universe: ['BTCUSDT'], equity: 300 });
  const beat = await control.readHeartbeat();
  assert.equal(beat.pid, process.pid);
  assert.deepEqual(beat.universe, ['BTCUSDT']);
  await fs.writeFile(path.join(dir, 'ops-heartbeat.json'), '{"schema":"other","x":1}');
  const fresh = createOpsControl({
    pauseFile: path.join(dir, 'OPS_PAUSE'),
    killSwitchFile: path.join(dir, 'KILL_SWITCH'),
    heartbeatFile: path.join(dir, 'ops-heartbeat.json'),
  });
  assert.equal(await fresh.readHeartbeat(), null, 'a foreign/corrupt heartbeat reads as absent, never trusted');
  await fs.rm(dir, { recursive: true, force: true });
});

test('OPS STATUS: labels genuine vs controlled decisions, reports controls, and never carries credential-shaped data', async () => {
  const { dir, control } = await fixture();
  await control.heartbeat({ pid: process.pid, startedAt: new Date(Date.now() - 60_000).toISOString(), lastCycleAt: new Date().toISOString(), lastCycleStatus: 'OK', universe: ['BTCUSDT', 'ETHUSDT'], positions: [], equity: 300, trader: 'codex:gpt-6.1-sol' });
  const today = new Date().toISOString();
  const events = [
    { timestamp: today, eventType: JOURNAL_EVENT.AI_DECISION_CALL, symbol: 'BTCUSDT', reason: 'OK', metadata: { cost: { spent: true, input: 100, output: 20 }, origin: undefined } },
    { timestamp: today, eventType: JOURNAL_EVENT.AI_DECISION_CALL, symbol: 'BTCUSDT', reason: 'CONTROLLED_TEST_DECISION', metadata: { cost: { spent: true, input: 0, output: 0 }, origin: 'controlled', controlled_test_decision: true } },
    { timestamp: today, eventType: JOURNAL_EVENT.AI_DECISION_CALL, symbol: null, reason: 'DAILY_CALL_CAP', metadata: { cost: { spent: false, input: 0, output: 0 } } },
  ];
  const status = await buildOpsStatus({ events, control, limit: 5 });
  assert.equal(status.loop.status, 'RUNNING');
  assert.deepEqual(status.loop.universe, ['BTCUSDT', 'ETHUSDT']);
  assert.equal(status.budget.genuineCallsToday, 1);
  assert.equal(status.budget.controlledEntriesToday, 1);
  assert.equal(status.budget.spentCallsToday, 2);
  assert.equal(status.budget.dailyCostTokens, 120);
  const labels = status.decisions.map((decision) => decision.label).filter(Boolean);
  assert.deepEqual(labels.sort(), ['genuine', 'refused', 'controlled'].sort());
  // Output safety: no credential-shaped key or value survives anywhere.
  const serialized = JSON.stringify(status);
  assert.ok(!/api[_-]?key|secret|authorization/i.test(serialized), 'ops:status output is credential-free');
  await fs.rm(dir, { recursive: true, force: true });
});

test('OPS STATUS: NO_HEARTBEAT is reported when the loop never wrote state', async () => {
  const { dir, control } = await fixture();
  const status = await buildOpsStatus({ events: [], control });
  assert.deepEqual(status.loop, { status: 'NO_HEARTBEAT' });
  assert.equal(status.controls.paused, false);
  assert.equal(status.controls.killArmed, false);
  await fs.rm(dir, { recursive: true, force: true });
});
