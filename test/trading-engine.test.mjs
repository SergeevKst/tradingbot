import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTradingEngine, entryDedupeKey, replayTradingEngine } from '../src/ai/trading-engine.mjs';
import { JOURNAL_EVENT } from '../src/state/journal.mjs';
import { topUniverse } from './fixtures/trader-context-snapshot.mjs';

const NOW = 1_767_225_600_000;
const plan = Object.freeze({
  breakeven: { enabled: true, trigger_r: 1, buffer_pct: 0 },
  trailing: { enabled: false, activation_r: null, distance_pct: null },
  partial_close: { enabled: false, trigger_r: null, size_pct: null },
  max_hold_minutes: 60,
});

function snapshot(price = 101) {
  const item = topUniverse()[0];
  return { ...item, symbol: 'BTCUSDT', timestamp: new Date(NOW).toISOString(), markPrice: price, lastPrice: price };
}

function dependencies() {
  const events = [];
  const calls = [];
  const session = {
    journal: { record: async (event) => events.push(event), read: async () => ({ events }) },
    onMarketUpdate: async () => {},
    getOpenPositions: async () => [{ symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 104, quantity: 1 }],
    modifyPositionProtection: async (input) => { calls.push(['protect', input]); return { ok: true }; },
    closePosition: async (input) => calls.push(['close', input]),
    submit: async () => ({ executed: false }),
    killSwitchState: () => ({ engaged: false }),
  };
  return { session, events, calls };
}

test('ENGINE: a persisted plan moves fee-aware break-even exactly once and journals state before action', async () => {
  const { session, events, calls } = dependencies();
  const engine = createTradingEngine({ session, marketData: { getSnapshots: async () => [snapshot()] }, trader: { decide: async () => ({ ok: false }) }, now: () => NOW, fees: { entryRate: 0.001, exitRate: 0.001 } });
  await session.journal.record({ eventType: JOURNAL_EVENT.TRADE_PLAN_ACTION, metadata: { kind: 'PLAN_STATE', symbol: 'BTCUSDT', state: { opened_at: NOW - 1000, initial_stop_loss: 99, plan, invalidation_conditions: [], reevaluation_triggers: [], fired_keys: [], breakeven_applied: false, trailing_active: false, partial_closed: false } } });
  await engine.recover();
  await engine.cycle();
  assert.equal(calls.filter(([kind]) => kind === 'protect').length, 1);
  assert.ok(calls[0][1].stopLoss > 100);
  assert.equal(events.at(-1).eventType, JOURNAL_EVENT.TRADE_PLAN_ACTION);
  await engine.cycle();
  assert.equal(calls.filter(([kind]) => kind === 'protect').length, 1, 'recovered state suppresses duplicate protection');
});

test('ENGINE: unconfirmed protection remains pending and retries on the next bounded cycle', async () => {
  const { session, events, calls } = dependencies();
  session.modifyPositionProtection = async (input) => { calls.push(['protect', input]); return { ok: false }; };
  await session.journal.record({ eventType: JOURNAL_EVENT.TRADE_PLAN_ACTION, metadata: { kind: 'PLAN_STATE', symbol: 'BTCUSDT', state: { opened_at: NOW - 1000, initial_stop_loss: 99, plan, invalidation_conditions: [], reevaluation_triggers: [], fired_keys: [], breakeven_applied: false, trailing_active: false, partial_closed: false } } });
  const engine = createTradingEngine({ session, marketData: { getSnapshots: async () => [snapshot()] }, trader: { decide: async () => ({ ok: false }) }, now: () => NOW, fees: { entryRate: 0.001, exitRate: 0.001 } });
  await engine.recover();
  await engine.cycle();
  await engine.cycle();
  assert.equal(calls.filter(([kind]) => kind === 'protect').length, 2);
  assert.equal(events.filter((event) => event.metadata?.kind === 'PLAN_STATE').length, 1, 'failed protection must not persist a completed plan state');
});

test('ENGINE: stale snapshots refuse both entry scans and actions', async () => {
  const { session, calls } = dependencies();
  let decisions = 0;
  const engine = createTradingEngine({ session, marketData: { getSnapshots: async () => [{ ...snapshot(), timestamp: new Date(NOW - 60_000).toISOString() }] }, trader: { decide: async () => { decisions += 1; return { ok: true }; } }, now: () => NOW, maxSnapshotAgeMs: 1_000 });
  const result = await engine.cycle();
  assert.equal(result.status, 'STALE_SNAPSHOT');
  assert.equal(decisions, 0);
  assert.equal(calls.length, 0);
});

test('ENGINE: a stale member of a multi-symbol universe refuses the entire cycle', async () => {
  const { session, calls } = dependencies();
  let decisions = 0;
  const engine = createTradingEngine({
    session,
    marketData: { getSnapshots: async () => [snapshot(), { ...snapshot(), symbol: 'ETHUSDT', timestamp: new Date(NOW - 60_000).toISOString() }] },
    trader: { decide: async () => { decisions += 1; return { ok: true }; } },
    now: () => NOW,
    maxSnapshotAgeMs: 1_000,
    minSnapshots: 2,
  });
  const result = await engine.cycle();
  assert.equal(result.status, 'STALE_SNAPSHOT');
  assert.equal(decisions, 0);
  assert.equal(calls.length, 0);
});

test('ENGINE: a TOP-N scan failure does not stop protection for another open position', async () => {
  const { session, calls } = dependencies();
  session.getOpenPositions = async () => [
    { symbol: 'BADUSDT', side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 104, quantity: 1 },
    { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 104, quantity: 1 },
  ];
  const engine = createTradingEngine({
    session,
    marketData: {
      getSnapshots: async () => { throw new Error('TOP-10 ticker feed unavailable'); },
      getSnapshot: async (symbol) => {
        if (symbol === 'BADUSDT') throw new Error('symbol data unavailable');
        return snapshot(101);
      },
    },
    trader: { decide: async () => ({ ok: false }) },
    now: () => NOW,
    fees: { entryRate: 0.001, exitRate: 0.001 },
  });
  await session.journal.record({ eventType: JOURNAL_EVENT.TRADE_PLAN_ACTION, metadata: { kind: 'PLAN_STATE', symbol: 'BTCUSDT', state: { opened_at: NOW - 1000, initial_stop_loss: 99, plan, invalidation_conditions: [], reevaluation_triggers: [], fired_keys: [], breakeven_applied: false, trailing_active: false, partial_closed: false } } });
  await engine.recover();
  const result = await engine.cycle();
  assert.equal(result.status, 'INCOMPLETE_SNAPSHOT');
  assert.equal(calls.filter(([kind]) => kind === 'protect').length, 1);
  assert.equal(calls[0][1].symbol, 'BTCUSDT');
});

test('ENGINE: restart replay keeps prior entry identity and never admits it twice', () => {
  const decision = { symbol: 'BTCUSDT', hypothesis: 'breakout', decision_id: 'dec_1' };
  const key = entryDedupeKey(decision);
  const state = replayTradingEngine([
    { eventType: JOURNAL_EVENT.TRADE_PLAN_ACTION, metadata: { kind: 'ENTRY_DEDUPE', key } },
    { eventType: JOURNAL_EVENT.TRADE_PLAN_ACTION, metadata: { kind: 'PLAN_STATE', symbol: 'BTCUSDT', state: { opened_at: NOW } } },
  ]);
  assert.equal(state.entries.has(key), true);
  assert.equal(state.plans.get('BTCUSDT').opened_at, NOW);
});

test('ENGINE: a throwing decision service is a NO_TRADE and does not interrupt position protection', async () => {
  const { session, calls } = dependencies();
  const engine = createTradingEngine({ session, marketData: { getSnapshots: async () => [snapshot()] }, trader: { decide: async () => { throw new Error('provider unavailable'); } }, now: () => NOW });
  const result = await engine.cycle();
  assert.equal(result.status, 'OK');
  assert.equal(result.entry.status, 'NO_TRADE');
  assert.equal(calls.length, 0);
});

test('ENGINE: a partial-close plan submits a reduce-only quantity exactly once', async () => {
  const { session, events, calls } = dependencies();
  const partialPlan = { ...plan, partial_close: { enabled: true, trigger_r: 1, size_pct: 0.4 } };
  session.reducePosition = async (input) => calls.push(['reduce', input]);
  await session.journal.record({ eventType: JOURNAL_EVENT.TRADE_PLAN_ACTION, metadata: { kind: 'PLAN_STATE', symbol: 'BTCUSDT', state: { opened_at: NOW - 1000, initial_stop_loss: 99, plan: partialPlan, invalidation_conditions: [], reevaluation_triggers: [], fired_keys: [], breakeven_applied: true, trailing_active: false, partial_closed: false } } });
  const engine = createTradingEngine({ session, marketData: { getSnapshots: async () => [snapshot(102)] }, trader: { decide: async () => ({ ok: false }) }, now: () => NOW });
  await engine.recover();
  await engine.cycle();
  await engine.cycle();
  assert.equal(calls.filter(([kind]) => kind === 'reduce').length, 1);
  assert.equal(calls.find(([kind]) => kind === 'reduce')[1].quantity, 0.4);
  assert.ok(events.some((event) => event.reason === 'PARTIAL_CLOSE'));
});

test('ENGINE: model outage backs off exponentially without stopping deterministic cycles', async () => {
  const { session } = dependencies();
  const delays = [];
  let calls = 0;
  const engine = createTradingEngine({
    session,
    marketData: { getSnapshots: async () => [snapshot()] },
    trader: { decide: async () => { calls += 1; throw new Error('outage'); } },
    now: () => NOW,
    random: () => 0.5,
    sleep: async (ms) => {
      delays.push(ms);
      if (delays.length === 3) engine.stop();
    },
  });
  await engine.run({ intervalMs: 10, maxBackoffMs: 40, jitterRatio: 0 });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [20, 40, 40]);
  assert.equal(engine.state().running, false);
});

test('ENGINE: confirmed entry re-invokes Trader and applies UPDATE_TP as exchange protection', async () => {
  const calls = [];
  const entered = {
    decision_id: 'entry-then-tp', symbol: 'BTCUSDT', hypothesis: 'entry', action: 'ENTER_LONG',
    entry_price: 100, stop_loss: 99, take_profit: 104, confidence: 0.8, trade_plan: plan,
    invalidation_conditions: [], reevaluation_triggers: [],
  };
  const updateTp = { action: 'UPDATE_TP', take_profit: 105 };
  const openPosition = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 104, quantity: 1 };
  const session = {
    journal: { record: async () => {}, read: async () => ({ events: [] }) },
    onMarketUpdate: async () => ({ closed: [], updated: 0 }), getOpenPositions: async () => [],
    getPosition: async () => openPosition, killSwitchState: () => ({ engaged: false }),
    submit: async () => ({ executed: true }),
    modifyPositionProtection: async (input) => calls.push(input),
  };
  const replies = [{ ok: true, decision: entered }, { ok: true, decision: updateTp }];
  const engine = createTradingEngine({ session, marketData: { getSnapshots: async () => [snapshot(100)] }, trader: { decide: async () => replies.shift() }, now: () => NOW, costModel: { entryFeeRate: 0.001, exitFeeRate: 0.001, slippageBps: 1 } });
  assert.equal((await engine.cycle()).entry.status, 'ENTERED');
  assert.deepEqual(calls, [{ symbol: 'BTCUSDT', takeProfit: 105 }]);
});

test('ENGINE: journals the execution admission refusal reason after reserving an entry', async () => {
  const events = [];
  const decision = {
    decision_id: 'refused-entry', symbol: 'BTCUSDT', hypothesis: 'admission-evidence', action: 'ENTER_LONG',
    entry_price: 100, stop_loss: 99, take_profit: 104, confidence: 0.8, trade_plan: plan,
    invalidation_conditions: [], reevaluation_triggers: [],
  };
  const session = {
    journal: { record: async (event) => events.push(event), read: async () => ({ events }) },
    onMarketUpdate: async () => ({ closed: [], updated: 0 }), getOpenPositions: async () => [],
    killSwitchState: () => ({ engaged: false }),
    submit: async () => ({ executed: false, reasonCode: 'POSITION_NOTIONAL_TOO_SMALL', message: 'Position notional is below the configured minimum.' }),
  };
  const engine = createTradingEngine({
    session, marketData: { getSnapshots: async () => [snapshot(100)] },
    trader: { decide: async () => ({ ok: true, decision }) }, now: () => NOW,
    costModel: { entryFeeRate: 0.001, exitFeeRate: 0.001, slippageBps: 1 },
  });

  const result = await engine.cycle();
  assert.equal(result.entry.status, 'RISK_REFUSED');
  assert.deepEqual(events.map((event) => [event.eventType, event.reason, event.metadata]), [
    [JOURNAL_EVENT.TRADE_PLAN_ACTION, 'ENTRY_DEDUPE', { kind: 'ENTRY_DEDUPE', key: entryDedupeKey(decision) }],
    [JOURNAL_EVENT.TRADE_PLAN_ACTION, 'ADMISSION_REFUSED', {
      kind: 'ADMISSION_REFUSED', key: entryDedupeKey(decision),
      reasonCode: 'POSITION_NOTIONAL_TOO_SMALL', message: 'Position notional is below the configured minimum.',
    }],
  ]);
});
