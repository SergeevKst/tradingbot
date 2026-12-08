import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTradingEngine } from '../src/ai/trading-engine.mjs';
import { JOURNAL_EVENT } from '../src/state/journal.mjs';

const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const plan = {
  breakeven: { enabled: true, trigger_r: 1, buffer_pct: 0 },
  trailing: { enabled: false, activation_r: null, distance_pct: null },
  partial_close: { enabled: false, trigger_r: null, size_pct: null },
  max_hold_minutes: 60,
};

test('ENGINE servicing: scan and model outage still enforce open-position protection', async () => {
  const events = [{
    eventType: JOURNAL_EVENT.TRADE_PLAN_ACTION,
    metadata: {
      kind: 'PLAN_STATE', symbol: 'BTCUSDT',
      state: { opened_at: NOW - 60_000, initial_stop_loss: 99, plan, invalidation_conditions: [], reevaluation_triggers: [], fired_keys: [], breakeven_applied: false, trailing_active: false, partial_closed: false },
    },
  }];
  const position = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 104, quantity: 1 };
  const protection = [];
  let modelCalls = 0;
  const session = {
    journal: { record: async (event) => events.push(event), read: async () => ({ events, skippedTail: false }) },
    getOpenPositions: async () => [position], getPosition: async () => position,
    onMarketUpdate: async () => ({ closed: [], updated: 0 }), killSwitchState: () => ({ engaged: false }),
    modifyPositionProtection: async (input) => { protection.push(input); return { ok: true }; },
    submit: async () => { throw new Error('entry must not be attempted during scan outage'); },
  };
  const engine = createTradingEngine({
    session,
    marketData: {
      getSnapshots: async () => { throw new Error('ranked market scan unavailable'); },
      getSnapshot: async () => ({ symbol: 'BTCUSDT', timestamp: new Date(NOW).toISOString(), markPrice: 101.2, lastPrice: 101.2 }),
    },
    trader: { decide: async () => { modelCalls += 1; throw new Error('model unavailable'); } },
    now: () => NOW,
    fees: { entryRate: 0, exitRate: 0 },
  });

  await engine.recover();
  const result = await engine.cycle();

  assert.equal(result.status, 'INCOMPLETE_SNAPSHOT');
  assert.equal(result.protectionOnly, true);
  assert.equal(modelCalls, 0, 'model failure cannot gate deterministic servicing while scan is down');
  assert.deepEqual(protection, [{ symbol: 'BTCUSDT', stopLoss: 100 }]);
  assert.ok(events.some((event) => event.eventType === JOURNAL_EVENT.TRADE_PLAN_ACTION && event.reason === 'MOVE_STOP'));
});

test('ENGINE servicing: an onMarketUpdate exchange exception is isolated, blocks entry, and preserves protection', async () => {
  const events = [];
  const position = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 104, quantity: 1 };
  const protection = [];
  let submissions = 0;
  const snapshot = { symbol: 'BTCUSDT', timestamp: new Date(NOW).toISOString(), markPrice: 101.2, lastPrice: 101.2 };
  const session = {
    journal: { record: async (event) => events.push(event), read: async () => ({ events, skippedTail: false }) },
    getOpenPositions: async () => [position], getPosition: async () => position,
    onMarketUpdate: async () => { throw new Error('private exchange state unavailable'); },
    killSwitchState: () => ({ engaged: false }),
    modifyPositionProtection: async (input) => { protection.push(input); return { ok: true }; },
    submit: async () => { submissions += 1; return { executed: true }; },
  };
  const engine = createTradingEngine({
    session, marketData: { getSnapshots: async () => [snapshot], getSnapshot: async () => snapshot },
    trader: { decide: async () => { throw new Error('entry analysis must not run'); } }, now: () => NOW, fees: { entryRate: 0, exitRate: 0 },
  });

  await engine.recover();
  const result = await engine.cycle();

  assert.equal(result.status, 'EXCHANGE_STATE_UNKNOWN');
  assert.equal(result.protectionOnly, true);
  assert.equal(submissions, 0);
  assert.deepEqual(protection, [], 'the adapter exception does not alter existing exchange-side protection');
  assert.ok(events.some((event) => event.eventType === JOURNAL_EVENT.RUNTIME_ERROR && event.reason === 'EXCHANGE_STATE_UNKNOWN' && event.metadata.stage === 'on_market_update'));
});
