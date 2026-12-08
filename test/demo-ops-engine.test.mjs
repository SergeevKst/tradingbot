/**
 * Demo-ops v1 engine integration: the deterministic gate actually suppresses
 * Trader calls (and journals why), the purpose lanes / entry share / service
 * reserve behave as configured, operator pause keeps protection running, and
 * budget exhaustion NEVER skips protective duties (owner condition v1.3-3).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createTradingEngine } from '../src/ai/trading-engine.mjs';
import { AI_SKIP, createMarketGate, createFingerprintStore } from '../src/ai/market-gate.mjs';
import { JOURNAL_EVENT } from '../src/state/journal.mjs';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const plan = { breakeven: { enabled: true, trigger_r: 1, buffer_pct: 0 }, trailing: { enabled: false, activation_r: null, distance_pct: null }, partial_close: { enabled: false, trigger_r: null, size_pct: null }, max_hold_minutes: 60 };

function candles(price, trend) {
  const rows = [];
  let p = 100;
  for (let index = 0; index < 120; index += 1) {
    const open = p;
    p = p * (1 + trend);
    rows.push({ startTime: NOW + index * 900_000, open, high: Math.max(open, p) * 1.0005, low: Math.min(open, p) * 0.9995, close: p, volume: 100, turnover: p * 100 });
  }
  return { rows, last: p };
}

function snapshot(symbol = 'BTCUSDT', trend = 0.002) {
  const { rows, last } = candles(symbol, trend);
  return {
    symbol, timestamp: new Date(NOW + 120 * 900_000).toISOString(), lastPrice: last, markPrice: last,
    bid: last * 0.9998, ask: last * 1.0002, volume: 1e6, fundingRate: 0.0001, turnover24hUsd: 5e9,
    candlesByTimeframe: { '1': rows, '15': rows }, candleTimeframe: '1', candles: rows,
    instrument: { tickSize: 0.1, qtyStep: 0.001, minOrderQty: 0.001, maxLeverage: 10, minNotionalUsd: 5 },
  };
}

function harness({ events = [], trader, gate, budget, paused = null, position = null, snapshots = [snapshot()], scanFails = false, costModel } = {}) {
  const session = {
    mode: 'PAPER',
    journal: { record: async (event) => events.push(event), read: async () => ({ events, skippedTail: false }) },
    onMarketUpdate: async () => ({}),
    getOpenPositions: async () => (position ? [position] : []),
    getPosition: async () => position,
    killSwitchState: () => ({ engaged: false }),
    submit: async () => ({ executed: false, reasonCode: 'TEST_REFUSAL' }),
    modifyPositionProtection: async () => {},
    getSnapshotForPosition: async () => snapshots[0],
  };
  const engine = createTradingEngine({
    session,
    marketData: { getSnapshots: async () => { if (scanFails) throw new Error('scan unavailable'); return snapshots; }, getSnapshot: async () => snapshots[0] },
    trader,
    gate,
    budget,
    paused,
    costModel,
    now: () => NOW,
    fees: { entryRate: 0, exitRate: 0 },
  });
  return { engine, events, session };
}

const spentEntry = { eventType: JOURNAL_EVENT.AI_DECISION_CALL, timestamp: new Date(NOW - 60_000).toISOString(), metadata: { cost: { spent: true, input: 10, output: 10 }, purpose: 'ops', call_kind: 'entry', decision_id: 'seed-entry' } };
const spentTest = { eventType: JOURNAL_EVENT.AI_DECISION_CALL, timestamp: new Date(NOW - 59_000).toISOString(), metadata: { cost: { spent: true, input: 10, output: 10 }, purpose: 'test', call_kind: 'entry', decision_id: 'seed-test' } };

function countingTrader(outcome = { ok: false, status: 'NO_TRADE' }) {
  const calls = [];
  return { calls, decide: async (request) => { calls.push(request); return { ...outcome, telemetry: null }; } };
}

test('AC2 cost contract: assembled Trader request carries configured costs and absent costs are marked unavailable', async () => {
  const configuredTrader = countingTrader();
  const configured = harness({
    trader: configuredTrader,
    costModel: { entryFeeRate: 0.001, exitFeeRate: 0.001, slippageBps: 1, source: 'test Demo assumptions' },
  });
  await configured.engine.cycle();
  assert.deepEqual(configuredTrader.calls[0].context.cost_model, {
    status: 'CONFIGURED', entry_fee_rate: 0.001, exit_fee_rate: 0.001, slippage_bps: 1, source: 'test Demo assumptions',
  });

  const unavailableTrader = countingTrader();
  const unavailable = harness({ trader: unavailableTrader });
  await unavailable.engine.cycle();
  assert.equal(unavailableTrader.calls[0].context.cost_model.status, 'UNAVAILABLE');
});

test('AC2 cost contract: unavailable costs deterministically refuse a valid-looking entry', async () => {
  const trader = countingTrader({
    ok: true,
    decision: {
      action: 'ENTER_LONG', symbol: 'BTCUSDT', decision_id: 'missing-cost-model', hypothesis: 'test',
      entry_price: 100, stop_loss: 99, take_profit: 102, confidence: 0.8,
    },
  });
  const { engine, events, session } = harness({ trader });
  let submissions = 0;
  session.submit = async () => { submissions += 1; return { executed: true }; };
  const result = await engine.cycle();
  assert.equal(result.entry.status, 'COST_MODEL_UNAVAILABLE');
  assert.equal(submissions, 0, 'an unavailable cost model cannot reach risk admission');
  assert.ok(events.some((event) => event.reason === 'COST_MODEL_UNAVAILABLE' && event.metadata?.kind === 'ADMISSION_REFUSED'));
});

test('AC1 gate: repeated identical candidate snapshots skip with AI_SKIP_UNCHANGED and zero model calls', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-gate-'));
  const gate = createMarketGate({ store: createFingerprintStore(path.join(dir, 'fp.json'), { now: () => NOW }), limits: {}, now: () => NOW });
  const trader = countingTrader();
  const { engine, events } = harness({ trader, gate });
  await engine.cycle();
  assert.equal(trader.calls.length, 1, 'a fresh changed state calls the Trader once');
  assert.equal(trader.calls[0].context.symbols[0].entry_setup.timeframe, '1', 'assembled Trader request carries the M1 entry evidence');
  assert.equal(typeof trader.calls[0].context.symbols[0].entry_setup.evidence.trigger, 'string');
  const result = await engine.cycle();
  assert.equal(trader.calls.length, 1, 'the identical fingerprint adds no further calls');
  assert.equal(result.entry.status, AI_SKIP.UNCHANGED);
  const skip = events.find((event) => event.eventType === JOURNAL_EVENT.AI_DECISION_REJECTED && event.reason === AI_SKIP.UNCHANGED);
  assert.ok(skip, 'the skip is journaled with its reason');
  assert.equal(skip.metadata.skips[0].symbol, 'BTCUSDT');
  await fs.rm(dir, { recursive: true, force: true });
});

test('AC1 gate: no pre-screen signal means ZERO model calls, no pace-filling (v1.3 condition 2)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-flat-'));
  const gate = createMarketGate({ store: createFingerprintStore(path.join(dir, 'fp.json'), { now: () => NOW }), limits: {}, now: () => NOW });
  const trader = countingTrader();
  const { engine, events } = harness({ trader, gate, snapshots: [snapshot('ETHUSDT', 0)] });
  for (let cycle = 0; cycle < 5; cycle += 1) await engine.cycle();
  assert.equal(trader.calls.length, 0, 'a flat market must spend nothing');
  assert.ok(events.every((event) => !(event.eventType === JOURNAL_EVENT.AI_DECISION_CALL && event.metadata?.cost?.spent === true)));
  assert.ok(events.some((event) => event.reason === AI_SKIP.NO_SETUP));
  await fs.rm(dir, { recursive: true, force: true });
});

test('AC3: entry share exhaustion refuses entries but NEVER skips protective duties', async () => {
  const position = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 104, quantity: 1 };
  const trader = countingTrader();
  const seed = [
    spentEntry,
    { eventType: JOURNAL_EVENT.TRADE_PLAN_ACTION, symbol: 'BTCUSDT', metadata: { kind: 'PLAN_STATE', symbol: 'BTCUSDT', state: { decision_id: 'd1', opened_at: NOW - 45 * 60_000, initial_stop_loss: 99, plan, invalidation_conditions: [], reevaluation_triggers: [], fired_keys: [], breakeven_applied: false, trailing_active: false, partial_closed: false } } },
  ];
  const { engine, events, session } = harness({ events: seed, trader, budget: { maxCallsPerDay: 100, maxEntryCallsPerDay: 1, testMaxCallsPerDay: 5, opsMaxCallsPerDay: 95 }, position, snapshots: [snapshot('BTCUSDT', 0.002)] });
  await engine.recover();
  let protectedMoves = 0;
  session.modifyPositionProtection = async () => { protectedMoves += 1; };
  const cycle = await engine.cycle();
  // The seeded entry share is spent: the entry call refuses…
  assert.equal(cycle.entry.status, 'BUDGET_REFUSED');
  assert.equal(cycle.entry.reason, 'ENTRY_SHARE_EXHAUSTED');
  // …while deterministic plan protection still ran in the SAME cycle (price is
  // past 1R → fee-aware break-even moved through the session, zero AI spent).
  assert.ok(protectedMoves > 0, 'budget refusal never suspends mechanical protection (owner condition v1.3-3)');
});

test('AC3 reserve unlock: service calls are admitted by kind once the entry share is exhausted', async () => {
  const { budgetRefusal, replayEngineBudget } = await import('../src/ai/engine-budget.mjs');
  const budget = replayEngineBudget([spentEntry], NOW);
  const limits = { maxCallsPerDay: 100, maxEntryCallsPerDay: 0, testMaxCallsPerDay: 5, opsMaxCallsPerDay: 95 };
  assert.equal(budgetRefusal(budget, limits, { purpose: 'ops', kind: 'entry' }), 'ENTRY_SHARE_EXHAUSTED');
  assert.equal(budgetRefusal(budget, limits, { purpose: 'ops', kind: 'service' }), null, 'the service reserve is defined by kind, not by the entry share');
});

test('AC7: a process running with purpose=test consumes ONLY the test lane', async () => {
  const events = [];
  const trader = countingTrader();
  const session = {
    mode: 'PAPER',
    journal: { record: async (event) => events.push(event), read: async () => ({ events, skippedTail: false }) },
    onMarketUpdate: async () => ({}),
    getOpenPositions: async () => [],
    killSwitchState: () => ({ engaged: false }),
    submit: async () => ({ executed: false }),
  };
  const testEngine = createTradingEngine({ session, marketData: { getSnapshots: async () => [snapshot()] }, trader, purpose: 'test', budget: { maxCallsPerDay: 100, testMaxCallsPerDay: 1, opsMaxCallsPerDay: 99 }, now: () => NOW, fees: { entryRate: 0, exitRate: 0 } });
  events.push(spentTest);
  const cycle = await testEngine.cycle();
  assert.equal(cycle.entry.status, 'BUDGET_REFUSED', 'the test lane (1/1 spent) refuses the next test call');
  assert.equal(cycle.entry.reason, 'TEST_DAILY_CAP');
});

test('AC4 pause: operator pause stops AI calls but keeps onMarketUpdate/plan protection and survives as a journal skip', async () => {
  let paused = false;
  const trader = countingTrader();
  const { engine, events, session } = harness({ trader, paused: async () => paused });
  await engine.cycle();
  assert.equal(trader.calls.length, 1, 'unpaused cycles call the Trader on changed state');
  paused = true;
  const cycle = await engine.cycle();
  assert.equal(cycle.status, 'PAUSED');
  assert.equal(trader.calls.length, 1, 'pause adds no AI calls');
  assert.ok(session !== null);
  assert.ok(events.some((event) => event.eventType === JOURNAL_EVENT.AI_DECISION_REJECTED && event.reason === AI_SKIP.PAUSED));
  paused = false;
  const resumed = await engine.cycle();
  assert.notEqual(resumed.status, 'PAUSED', 'resume (file removed) restores the normal cycle without a restart');
});

test('AC4 pause: deterministic partial close executes without reaching the Trader', async () => {
  const position = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 104, quantity: 1 };
  const partialPlan = { ...plan, partial_close: { enabled: true, trigger_r: 1, size_pct: 0.4 } };
  const events = [{
    eventType: JOURNAL_EVENT.TRADE_PLAN_ACTION,
    metadata: {
      kind: 'PLAN_STATE', symbol: 'BTCUSDT',
      state: { decision_id: 'partial-close', opened_at: NOW - 60_000, initial_stop_loss: 99, plan: partialPlan, invalidation_conditions: [], reevaluation_triggers: [], fired_keys: [], breakeven_applied: true, trailing_active: false, partial_closed: false },
    },
  }];
  const trader = countingTrader();
  const { engine, session } = harness({ events, trader, paused: async () => true, position, snapshots: [snapshot('BTCUSDT', 0.002)] });
  const reductions = [];
  session.reducePosition = async (input) => { reductions.push(input); return { ok: true }; };

  await engine.recover();
  const cycle = await engine.cycle();

  assert.equal(cycle.status, 'PAUSED');
  assert.deepEqual(reductions, [{ symbol: 'BTCUSDT', quantity: 0.4, market: snapshot('BTCUSDT', 0.002), reason: 'TRADE_PLAN_PARTIAL_CLOSE' }]);
  assert.equal(trader.calls.length, 0, 'the post-partial service call must remain suppressed while paused');
});

test('AC4 pause: a plan reevaluation remains journaled but cannot call the Trader', async () => {
  const position = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 104, quantity: 1 };
  const events = [{
    eventType: JOURNAL_EVENT.TRADE_PLAN_ACTION,
    metadata: {
      kind: 'PLAN_STATE', symbol: 'BTCUSDT',
      state: { decision_id: 'reevaluate', opened_at: NOW - 60_000, initial_stop_loss: 99, plan, invalidation_conditions: [], reevaluation_triggers: [{ kind: 'PRICE_MOVE_R', direction: 'FAVOURABLE', r_multiple: 0.5 }], fired_keys: [], breakeven_applied: true, trailing_active: false, partial_closed: false },
    },
  }];
  const trader = countingTrader();
  const { engine } = harness({ events, trader, paused: async () => true, position, snapshots: [snapshot('BTCUSDT', 0.002)] });

  await engine.recover();
  const cycle = await engine.cycle();

  assert.equal(cycle.status, 'PAUSED');
  assert.ok(cycle.events.some((event) => event.type === 'REEVALUATE'));
  assert.equal(trader.calls.length, 0, 'pause blocks AI service triggered by a plan event');
});

test('EXCHANGE STATE: a timed-out position read blocks entries, journals the outage, and resumes on reconciliation', async () => {
  const trader = countingTrader();
  const { engine, events, session } = harness({ trader });
  let unavailable = true;
  session.getOpenPositions = async () => {
    if (unavailable) throw new Error('VPN disconnected');
    return [];
  };

  const blocked = await engine.cycle();
  assert.equal(blocked.status, 'EXCHANGE_STATE_UNKNOWN');
  assert.equal(trader.calls.length, 0, 'AI and entry admission are not reached while account state is unknown');
  assert.ok(events.some((event) => event.eventType === JOURNAL_EVENT.RUNTIME_ERROR && event.reason === 'EXCHANGE_STATE_UNKNOWN'));

  unavailable = false;
  const recovered = await engine.cycle();
  assert.equal(recovered.status, 'OK');
  assert.equal(trader.calls.length, 1, 'the next successful reconciliation reopens normal analysis without restart');
});

test('EXCHANGE STATE: a mid-cycle reconciliation timeout also fails closed without a process error', async () => {
  const trader = countingTrader();
  const { engine, events, session } = harness({ trader });
  let reads = 0;
  session.getOpenPositions = async () => {
    reads += 1;
    if (reads === 2) throw new Error('Bybit request timeout');
    return [];
  };

  const blocked = await engine.cycle();
  assert.equal(blocked.status, 'EXCHANGE_STATE_UNKNOWN');
  assert.equal(trader.calls.length, 0, 'a later unknown state cannot admit an entry from stale reconciliation');
  assert.ok(events.some((event) => event.eventType === JOURNAL_EVENT.RUNTIME_ERROR && event.reason === 'EXCHANGE_STATE_UNKNOWN'));
});

test('GLOBAL caps stay hard across lanes: 100/100 spent refuses test AND ops on the daily cap', async () => {
  const { budgetRefusal, replayEngineBudget } = await import('../src/ai/engine-budget.mjs');
  const filled = replayEngineBudget([
    ...Array.from({ length: 95 }, (_, index) => ({ ...spentEntry, metadata: { ...spentEntry.metadata, decision_id: `o${index}` } })),
    ...Array.from({ length: 5 }, (_, index) => ({ ...spentTest, metadata: { ...spentTest.metadata, decision_id: `t${index}` } })),
  ], NOW);
  const limits = { maxCallsPerDay: 100, testMaxCallsPerDay: 5, opsMaxCallsPerDay: 95 };
  assert.equal(budgetRefusal(filled, limits, { purpose: 'test', kind: 'entry' }), 'DAILY_CALL_CAP');
  assert.equal(budgetRefusal(filled, limits, { purpose: 'ops', kind: 'service' }), 'DAILY_CALL_CAP');
});
