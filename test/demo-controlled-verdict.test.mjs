import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { acquireLock, createDemoCostModel, createDemoKillSwitchRefresh, createDemoTrader, createUnavailableDemoTrader, hasNonProtectiveWorkingOrders, installDemoLoopSignalHandlers, recoverStaleLock } from '../scripts/demo_loop.mjs';
import { createControlledDemoTrader } from '../src/ai/controlled-demo-trader.mjs';
import { createTradingEngine } from '../src/ai/trading-engine.mjs';
import { topUniverse } from './fixtures/trader-context-snapshot.mjs';

const providerConfig = { enabled: true, model: 'gpt-6.1-terra' };
const transport = { complete: async () => { throw new Error('transport must not be called'); } };
const logger = { info() {}, warn() {}, error() {}, debug() {} };

function config({ tradingMode = 'DEMO', controlledFile = '' } = {}) {
  return { tradingMode, engine: { demoControlledVerdictFile: controlledFile } };
}

function journal() {
  const events = [];
  return { events, journal: { async record(event) { events.push(event); } } };
}

test('DEMO CONTROLLED VERDICT: flag-off leaves the Codex trader path byte-for-byte inert', async () => {
  const calls = [];
  const sentinel = { decide: async () => ({ ok: false, status: 'SENTINEL' }) };
  const source = await createDemoTrader({
    config: config(), providerConfig, transport, journal: journal().journal, logger,
    createCodexTrader(input) { calls.push(input); return sentinel; },
    readArtifact: async () => { throw new Error('artifact read must not occur when flag is absent'); },
  });
  assert.equal(source.trader, sentinel);
  assert.equal(source.name, 'codex:gpt-6.1-terra');
  assert.equal(calls.length, 1);
});

test('DEMO CONTROLLED VERDICT: flag-on consumes the committed outcome verbatim and journals controlled origin', async () => {
  const captured = journal();
  const fixture = new URL('./fixtures/controlled-demo-verdict.json', import.meta.url);
  const source = await createDemoTrader({
    config: config({ controlledFile: fixture.pathname }), providerConfig, transport, journal: captured.journal, logger,
    createCodexTrader: () => { throw new Error('Codex factory must be inert for a controlled verdict'); },
    readArtifact: readFile,
  });
  const expected = JSON.parse(await readFile(fixture, 'utf8'))[0];
  const result = await source.trader.decide({ context: { snapshot_id: 'not-used-by-scripted-port' } });
  assert.deepEqual(result, expected);
  assert.equal(source.name, 'controlled-demo-verdict');
  assert.equal(captured.events.length, 2);
  for (const event of captured.events) {
    assert.equal(event.metadata.origin, 'controlled');
    assert.equal(event.metadata.controlled_test_decision, true);
    assert.deepEqual(event.metadata.artifact.outcome, expected);
  }
  assert.equal(captured.events[0].metadata.cost.spent, false, 'controlled evidence must consume no model budget');
  assert.equal(captured.events[1].eventType, 'AI_DECISION_ACCEPTED');
});

test('DEMO CONTROLLED VERDICT: refuses every non-DEMO composition', async () => {
  await assert.rejects(
    () => createDemoTrader({ config: config({ tradingMode: 'PAPER', controlledFile: 'fixture.json' }), providerConfig, transport, journal: journal().journal, logger, readArtifact: async () => '[]' }),
    /DEMO-only/,
  );
});

test('DEMO cost model: partial configuration is unavailable and all explicit assumptions are preserved', () => {
  const partial = createDemoCostModel({ takerFeeRate: 0.001, exitFeeRate: 0.001, slippageBps: 1, costAssumptionsExplicit: false });
  assert.match(partial.reason, /must all be explicitly configured/);
  assert.deepEqual(createDemoCostModel({
    takerFeeRate: 0.001, exitFeeRate: 0.0011, slippageBps: 1, costAssumptionsExplicit: true,
  }), {
    entryFeeRate: 0.001,
    exitFeeRate: 0.0011,
    slippageBps: 1,
    source: 'PAPER_TAKER_FEE_RATE, PAPER_EXIT_FEE_RATE, PAPER_SLIPPAGE_BPS (explicit Demo assumptions)',
  });
});

test('DEMO unavailable trader makes a zero-spend non-decision', async () => {
  const trader = createUnavailableDemoTrader('AI_QUOTA_EXHAUSTED');
  const result = await trader.decide({ context: {} });
  assert.deepEqual(result, {
    ok: false,
    status: 'AI_QUOTA_EXHAUSTED',
    telemetry: { cost: { estimated: false, spent: false, input: 0, output: 0, unit: 'tokens' } },
  });
});

test('DEMO loop lock never reclaims an existing owner, including concurrent stale-lock reclaimers', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-loop-lock-'));
  const lockFile = path.join(directory, 'loop.lock');
  await fs.writeFile(lockFile, '12345', 'utf8');
  const attempts = await Promise.allSettled([
    acquireLock(lockFile, { pid: 45678, token: 'reclaimer-a' }),
    acquireLock(lockFile, { pid: 45679, token: 'reclaimer-b' }),
  ]);
  assert.deepEqual(attempts.map((attempt) => attempt.status), ['rejected', 'rejected']);
  assert.equal(await fs.readFile(lockFile, 'utf8'), '12345');
  const freshLock = path.join(directory, 'fresh.lock');
  const release = await acquireLock(freshLock, { pid: 45678, token: 'owner-token' });
  assert.equal(await fs.readFile(freshLock, 'utf8'), JSON.stringify({ pid: 45678, token: 'owner-token' }));
  await release();
  await fs.rm(directory, { recursive: true, force: true });
});

test('DEMO loop stale-lock recovery archives only a proven dead owner and never removes a live owner', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-loop-recovery-'));
  const lockFile = path.join(directory, 'loop.lock');
  await fs.writeFile(lockFile, JSON.stringify({ pid: 12345, token: 'killed-child' }), 'utf8');
  const recovered = await recoverStaleLock(lockFile, { isProcessLive: async () => false, now: () => '2026-12-08T08:00:00.000Z', token: 'recovery-proof' });
  assert.equal(recovered.recovered, true);
  assert.equal(await fs.readFile(recovered.archive, 'utf8'), JSON.stringify({ pid: 12345, token: 'killed-child' }));
  const release = await acquireLock(lockFile, { pid: 45678, token: 'new-child' });
  await release();

  await fs.writeFile(lockFile, JSON.stringify({ pid: 99999, token: 'live-owner' }), 'utf8');
  const live = await recoverStaleLock(lockFile, { isProcessLive: async () => true });
  assert.deepEqual(live, { recovered: false, reason: 'LIVE_OWNER', owner: { pid: 99999 } });
  assert.equal(await fs.readFile(lockFile, 'utf8'), JSON.stringify({ pid: 99999, token: 'live-owner' }));
  await fs.rm(directory, { recursive: true, force: true });
});

test('DEMO loop startup permits only reduce-only protection for a reconciled open position', () => {
  const position = [{ symbol: 'BTCUSDT', size: '0.001' }];
  assert.equal(hasNonProtectiveWorkingOrders(position, [{ symbol: 'BTCUSDT', orderStatus: 'Untriggered', reduceOnly: true }]), false);
  assert.equal(hasNonProtectiveWorkingOrders(position, [{ symbol: 'BTCUSDT', orderStatus: 'New', reduceOnly: false }]), true);
  assert.equal(hasNonProtectiveWorkingOrders(position, [{ symbol: 'ETHUSDT', orderStatus: 'Untriggered', reduceOnly: true }]), true);
});

test('DEMO loop signal handler stops the engine once and unregisters cleanly', () => {
  const listeners = new Map();
  const processRef = {
    once(signal, listener) { listeners.set(signal, listener); },
    off(signal, listener) { if (listeners.get(signal) === listener) listeners.delete(signal); },
  };
  let stops = 0;
  const remove = installDemoLoopSignalHandlers({ engine: { stop() { stops += 1; } }, processRef });
  listeners.get('SIGTERM')();
  listeners.get('SIGINT')();
  assert.equal(stops, 1, 'duplicate shutdown signals cannot race the engine shutdown');
  remove();
  assert.equal(listeners.size, 0, 'the completed loop leaves no process-global listeners behind');
});

test('DEMO CONTROLLED VERDICT: a bounded unavailable window closes and the next ENTER is serviced', async () => {
  const captured = journal();
  const enter = JSON.parse(await readFile(new URL('./fixtures/controlled-demo-verdict.json', import.meta.url), 'utf8'))[0];
  const trader = createControlledDemoTrader([
    { throw: 'CONTROLLED_MODEL_UNAVAILABLE_WINDOW', unavailable_window_iterations: 2 },
    enter,
  ], captured.journal);
  let submitted = 0;
  const session = {
    mode: 'DEMO', journal: { ...captured.journal, async read() { return { events: captured.events }; } },
    getOpenPositions: async () => [], getPosition: async () => null,
    onMarketUpdate: async () => ({ closed: [], updated: 0 }),
    killSwitchState: () => ({ engaged: false }),
    submit: async () => { submitted += 1; return { executed: true }; },
  };
  const snapshot = { ...topUniverse()[0], timestamp: new Date(1_767_225_600_000).toISOString() };
  const engine = createTradingEngine({
    session, marketData: { getSnapshots: async () => [snapshot] }, trader, now: () => 1_767_225_600_000, logger,
    costModel: { entryFeeRate: 0.001, exitFeeRate: 0.001, slippageBps: 1, source: 'test-only explicit assumptions' },
  });

  assert.equal((await engine.cycle()).entry.status, 'NO_TRADE');
  assert.equal((await engine.cycle()).entry.status, 'NO_TRADE');
  assert.equal((await engine.cycle()).entry.status, 'ENTERED');
  assert.equal(submitted, 1);
  assert.equal(trader.calls(), 3, 'the bounded outage is consumed before normal servicing resumes');
});

test('DEMO CONTROLLED VERDICT: genuine mode keeps the model budget gate unchanged', async () => {
  let calls = 0;
  const session = {
    mode: 'PAPER',
    journal: { async record() {}, async read() { return { events: [{ eventType: 'AI_DECISION_CALL', timestamp: new Date(1_767_225_600_000).toISOString(), metadata: { cost: { spent: true, input: 1, output: 0 } } }] }; } },
    getOpenPositions: async () => [], onMarketUpdate: async () => ({ closed: [], updated: 0 }),
    killSwitchState: () => ({ engaged: false }),
    submit: async () => { throw new Error('budget gate must prevent submit'); },
  };
  const engine = createTradingEngine({
    session,
    marketData: { getSnapshots: async () => [{ ...topUniverse()[0], timestamp: new Date(1_767_225_600_000).toISOString() }] },
    trader: { controlledDemoEvidence: true, decide: async () => { calls += 1; return { ok: false }; } },
    budget: { maxCallsPerDay: 1 }, now: () => 1_767_225_600_000, logger,
  });

  const result = await engine.cycle();
  assert.equal(result.entry.status, 'BUDGET_REFUSED');
  assert.equal(calls, 0);
});

test('DEMO CONTROLLED VERDICT: the standard loop emergency file explicitly arms and disarms its shared kill switch', async () => {
  let present = false;
  const calls = [];
  const session = {
    killSwitchState: () => ({ engaged: calls.at(-1) === 'engage', reason: calls.at(-1) === 'engage' ? 'KILL_SWITCH_FILE' : null }),
    async engageKillSwitch(reason) { calls.push('engage'); return { engaged: true, reason }; },
    async disengageKillSwitch() { calls.push('disengage'); return { engaged: false, reason: null }; },
  };
  const refresh = createDemoKillSwitchRefresh({ session, killSwitchFile: '/controlled/KILL_SWITCH', exists: async () => present });
  await refresh();
  present = true;
  await refresh();
  await refresh();
  present = false;
  await refresh();
  assert.deepEqual(calls, ['engage', 'disengage']);
});
