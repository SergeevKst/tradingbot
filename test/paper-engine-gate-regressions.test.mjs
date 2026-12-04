import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';

import { createTradingEngine } from '../src/ai/trading-engine.mjs';
import { replayEngineBudget } from '../src/ai/engine-budget.mjs';
import { JOURNAL_EVENT } from '../src/state/journal.mjs';
import { runPaperEngineLoop } from '../scripts/paper_engine_loop.mjs';
import { makeSession } from './paper-fixtures.mjs';
import { topUniverse } from './fixtures/trader-context-snapshot.mjs';

const NOW = 1_767_225_600_000;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const plan = { breakeven: { enabled: true, trigger_r: 1, buffer_pct: 0 }, trailing: { enabled: false, activation_r: null, distance_pct: null }, partial_close: { enabled: true, trigger_r: 1, size_pct: 0.4 }, max_hold_minutes: 1 };
function snap(price = 102) { return { ...topUniverse()[0], symbol: 'BTCUSDT', timestamp: new Date(NOW).toISOString(), markPrice: price, lastPrice: price }; }
function state(overrides = {}) { return { opened_at: NOW - 120_000, initial_stop_loss: 99, plan, invalidation_conditions: [], reevaluation_triggers: [], fired_keys: [], breakeven_applied: false, trailing_active: false, partial_closed: false, ...overrides }; }
function position() { return { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 104, quantity: 1 }; }

function mechanicalEngine(method, results) {
  const events = [{ eventType: JOURNAL_EVENT.TRADE_PLAN_ACTION, metadata: { kind: 'PLAN_STATE', symbol: 'BTCUSDT', state: state() } }];
  const calls = [];
  const session = {
    journal: { record: async (event) => events.push(event), read: async () => ({ events }) },
    onMarketUpdate: async () => {}, getOpenPositions: async () => [position()], killSwitchState: () => ({ engaged: false }), submit: async () => ({ executed: false }),
    modifyPositionProtection: async (input) => { calls.push(['protect', input]); return method === 'protect' ? results.shift() : { ok: true }; },
    reducePosition: async (input) => { calls.push(['reduce', input]); return method === 'reduce' ? results.shift() : { ok: true }; },
    closePosition: async (input) => { calls.push(['close', input]); return method === 'close' ? results.shift() : { ok: true }; },
  };
  const engine = createTradingEngine({ session, marketData: { getSnapshots: async () => [snap()] }, trader: { decide: async () => ({ ok: false }) }, now: () => NOW });
  return { engine, calls };
}

test('GATE M2: recovery refuses a truncated journal tail and PAPER startup refuses a missing state with journal history', async () => {
  const engine = createTradingEngine({ session: {}, marketData: { getSnapshots: async () => [] }, trader: { decide: async () => ({ ok: false }) }, journal: { read: async () => ({ events: [], skippedTail: true }) } });
  await assert.rejects(engine.recover(), /truncated final record/);

  const fixture = await makeSession();
  try {
    await writeFile(fixture.paths.journalFile, `${JSON.stringify({ timestamp: new Date(NOW).toISOString(), eventType: JOURNAL_EVENT.SIGNAL_RECEIVED, metadata: {} })}\n`);
    await assert.rejects(fixture.restart(), /state file is missing while the journal is nonempty/);
  } finally { await fixture.cleanup(); }
});

test('GATE M2: duplicate AI_DECISION_CALL decision identities count once during replay', () => {
  const event = { eventType: JOURNAL_EVENT.AI_DECISION_CALL, timestamp: new Date(NOW).toISOString(), metadata: { decision_id: 'dec_once', cost: { spent: true, input: 2, output: 3 } } };
  const budget = replayEngineBudget([event, structuredClone(event)], NOW);
  // Demo-ops v1 added per-purpose lanes; the dedupe contract is asserted on the
  // historical aggregate fields, which must not inflate.
  assert.equal(budget.hourlyCalls, 1);
  assert.equal(budget.dailyCalls, 1);
  assert.equal(budget.dailyCost, 5);
});

test('ENGINE BUDGET: hourly window slides and daily counter resets at UTC midnight without restart', () => {
  const event = { eventType: JOURNAL_EVENT.AI_DECISION_CALL, timestamp: '2026-01-01T23:30:00.000Z', metadata: { decision_id: 'windowed', cost: { spent: true, input: 2, output: 3 } } };
  const fields = (at) => { const b = replayEngineBudget([event], at); return { hourlyCalls: b.hourlyCalls, dailyCalls: b.dailyCalls, dailyCost: b.dailyCost }; };
  assert.deepEqual(fields(Date.parse('2026-01-01T23:45:00.000Z')), { hourlyCalls: 1, dailyCalls: 1, dailyCost: 5 });
  assert.deepEqual(fields(Date.parse('2026-01-02T00:01:00.000Z')), { hourlyCalls: 1, dailyCalls: 0, dailyCost: 0 });
  assert.deepEqual(fields(Date.parse('2026-01-02T00:31:00.000Z')), { hourlyCalls: 0, dailyCalls: 0, dailyCost: 0 });
});

test('GATE M3: failed protection, reduction and close stay pending and retry after an explicit refusal', async () => {
  for (const [method, expected] of [['protect', 'protect'], ['reduce', 'reduce'], ['close', 'close']]) {
    const { engine, calls } = mechanicalEngine(method, [{ ok: false }, { ok: true }]);
    await engine.recover();
    await engine.cycle();
    await engine.cycle();
    assert.equal(calls.filter(([kind]) => kind === expected).length, 2, `${method} must retry after { ok: false }`);
  }
});

test('GATE M4: a kill switch engaged after cycle start blocks admission before Risk Engine submit', async () => {
  let engaged = false;
  let submitted = 0;
  const decision = { decision_id: 'race', symbol: 'BTCUSDT', hypothesis: 'race', action: 'ENTER_LONG', entry_price: 100, stop_loss: 99, take_profit: 104, confidence: 0.8, trade_plan: plan, invalidation_conditions: [], reevaluation_triggers: [] };
  const session = { journal: { record: async () => {}, read: async () => ({ events: [] }) }, onMarketUpdate: async () => {}, getOpenPositions: async () => [], killSwitchState: () => ({ engaged }), submit: async () => { submitted += 1; return { executed: true }; } };
  const engine = createTradingEngine({ session, marketData: { getSnapshots: async () => [snap(100)] }, trader: { decide: async () => ({ ok: true, decision }) }, now: () => NOW, beforeSubmit: async () => { engaged = true; }, costModel: { entryFeeRate: 0.001, exitFeeRate: 0.001, slippageBps: 1 } });
  await engine.recover();
  assert.equal((await engine.cycle()).entry.status, 'KILL_SWITCH');
  assert.equal(submitted, 0);
});

test('GATE M4: a kill switch engaged during ENTRY_DEDUPE reservation releases it and blocks submit', async () => {
  let engaged = false;
  let submitted = 0;
  let flipDuringFirstReservation = true;
  const events = [];
  const decision = { decision_id: 'await-gap', symbol: 'BTCUSDT', hypothesis: 'await-gap', action: 'ENTER_LONG', entry_price: 100, stop_loss: 99, take_profit: 104, confidence: 0.8, trade_plan: plan, invalidation_conditions: [], reevaluation_triggers: [] };
  const session = {
    journal: {
      record: async (event) => {
        events.push(event);
        if (event.metadata.kind === 'ENTRY_DEDUPE' && flipDuringFirstReservation) {
          engaged = true;
          flipDuringFirstReservation = false;
        }
      },
      read: async () => ({ events }),
    },
    onMarketUpdate: async () => {}, getOpenPositions: async () => [], killSwitchState: () => ({ engaged }),
    submit: async () => { submitted += 1; return { executed: true }; },
  };
  const costModel = { entryFeeRate: 0.001, exitFeeRate: 0.001, slippageBps: 1 };
  const engine = createTradingEngine({ session, marketData: { getSnapshots: async () => [snap(100)] }, trader: { decide: async () => ({ ok: true, decision }) }, now: () => NOW, costModel });
  await engine.recover();
  assert.equal((await engine.cycle()).entry.status, 'KILL_SWITCH');
  assert.equal(submitted, 0, 'the admission-boundary guard must prevent submit after the reservation await');
  assert.deepEqual(events.map((event) => [event.reason, event.metadata.kind]), [
    ['ENTRY_DEDUPE', 'ENTRY_DEDUPE'],
    ['KILL_SWITCH', 'ENTRY_DEDUPE_RELEASED'],
  ]);

  engaged = false;
  assert.equal((await engine.cycle()).entry.status, 'ENTERED', 'released dedupe state permits a clean next cycle');
  assert.equal(submitted, 1);
  const recovered = createTradingEngine({ session, marketData: { getSnapshots: async () => [snap(100)] }, trader: { decide: async () => ({ ok: true, decision }) }, now: () => NOW, costModel });
  assert.equal((await recovered.recover()).entries, 1, 'the journal replay agrees with the current submitted reservation');
});

function loopConfig(limits) {
  return { tradingMode: 'PAPER', bybitBaseUrl: 'https://example.invalid', risk: { initialCapitalUsd: 340 }, paper: { takerFeeRate: 0, exitFeeRate: 0, persist: false, stateFile: 'state', journalFile: 'journal', market: { category: 'linear', requestTimeoutMs: 1, defaultCandleLimit: 1 } }, engine: { topN: 1, intervalMs: 10, maxBackoffMs: 40, snapshotMaxAgeMs: 30_000, killSwitchFile: 'kill', scriptedTraderFile: '', ...limits } };
}
function loopSession(events = []) { return { journal: { record: async () => {}, read: async () => ({ events }) }, onMarketUpdate: async () => {}, getOpenPositions: async () => [], killSwitchState: () => ({ engaged: false }), submit: async () => ({ executed: false }), persist: async () => {}, flushJournal: async () => {} }; }

test('GATE M1: paper:loop composition root uses durable budgets and configured exponential backoff', async () => {
  const backoffDelays = []; let outages = 0; let backoffEngine;
  await runPaperEngineLoop({ config: loopConfig({ maxCallsPerHour: 9, maxCallsPerDay: 9, maxCostPerDay: 9 }), session: loopSession(), publicAdapter: {}, marketData: { getSnapshots: async () => [snap(100)] }, trader: { decide: async () => { outages += 1; throw new Error('outage'); } }, logger: quiet, installSignalHandlers: false, exists: async () => false, now: () => NOW, random: () => 0.5, sleep: async (ms) => { backoffDelays.push(ms); if (backoffDelays.length === 3) backoffEngine.stop(); }, createTradingEngine: (options) => { backoffEngine = createTradingEngine(options); return backoffEngine; } });
  assert.equal(outages, 3);
  assert.deepEqual(backoffDelays, [20, 40, 40]);

  const spent = [{ eventType: JOURNAL_EVENT.AI_DECISION_CALL, timestamp: new Date(NOW).toISOString(), metadata: { decision_id: 'already-spent', cost: { spent: true, input: 1, output: 0 } } }];
  let calls = 0; const delays = []; let captured;
  await runPaperEngineLoop({ config: loopConfig({ maxCallsPerHour: 1, maxCallsPerDay: 1, maxCostPerDay: 1 }), session: loopSession(spent), publicAdapter: {}, marketData: { getSnapshots: async () => [snap(100)] }, trader: { decide: async () => { calls += 1; return { ok: false }; } }, logger: quiet, installSignalHandlers: false, exists: async () => false, now: () => NOW, sleep: async (ms) => { delays.push(ms); if (delays.length === 2) captured.stop(); }, createTradingEngine: (options) => { captured = createTradingEngine(options); return captured; } });
  assert.equal(calls, 0, 'replayed hourly/daily/cost budget blocks the real loop before a provider call');
  assert.deepEqual(delays, [10, 10]);
});

test('PAPER LOOP: without a scripted fixture, the Codex-backed Trader is composed and named', async () => {
  const logs = [];
  let engine;
  await runPaperEngineLoop({
    config: loopConfig({}), session: loopSession(), publicAdapter: {}, marketData: { getSnapshots: async () => [snap(100)] },
    logger: { ...quiet, info: (message, fields) => logs.push([message, fields]) }, installSignalHandlers: false,
    exists: async () => false, loadTraderProviderConfig: () => ({ enabled: true, model: 'gpt-6.1-sol', timeoutMs: 1, maxCallsPerHour: 1 }),
    createCodexCliTransport: (options) => ({ options, complete: async () => ({ ok: false, reason: 'TEST' }) }),
    createTraderDecisionServiceFromConfig: ({ config, transport }) => ({ decide: async () => ({ ok: false, status: 'PROVIDER_ERROR', telemetry: { cost: { spent: false } } }), config, transport }),
    createTradingEngine: (options) => {
      engine = { recover: async () => {}, stop() {}, run: async () => {} };
      assert.equal(options.trader.config.model, 'gpt-6.1-sol');
      return engine;
    },
  });
  assert.ok(logs.some(([message, fields]) => message === 'paper loop started' && fields.trader === 'codex:gpt-6.1-sol'));
  assert.ok(engine);
});
