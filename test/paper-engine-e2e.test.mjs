import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTradingEngine } from '../src/ai/trading-engine.mjs';
import { createScriptedTrader } from '../src/ai/scripted-trader.mjs';
import { topUniverse } from './fixtures/trader-context-snapshot.mjs';

const NOW = 1_767_225_600_000;
const plan = { breakeven: { enabled: true, trigger_r: 1, buffer_pct: 0 }, trailing: { enabled: false, activation_r: null, distance_pct: null }, partial_close: { enabled: true, trigger_r: 2, size_pct: 0.4 }, max_hold_minutes: 60 };
function entered() { return { decision_id: 'e2e-1', symbol: 'BTCUSDT', action: 'ENTER_LONG', hypothesis: 'scripted', confidence: 0.8, entry_price: 100, stop_loss: 99, take_profit: 104, trade_plan: plan, invalidation_conditions: [], reevaluation_triggers: [] }; }
function snap(price) { return { ...topUniverse()[0], symbol: 'BTCUSDT', timestamp: new Date(NOW).toISOString(), lastPrice: price, markPrice: price }; }

test('PAPER E2E: scripted entry, persisted protection, partial reduction and restart dedupe', async () => {
  const events = []; let price = 100; let position = null; let protectedCount = 0; let reduced = 0; let closed = 0;
  const session = {
    journal: { record: async (event) => events.push(event), read: async () => ({ events }) },
    onMarketUpdate: async () => {}, getOpenPositions: async () => position ? [position] : [], killSwitchState: () => ({ engaged: false }),
    submit: async () => { position = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 104, quantity: 1 }; return { executed: true }; },
    modifyPositionProtection: async () => { protectedCount += 1; },
    reducePosition: async ({ quantity }) => { reduced += quantity; position = { ...position, quantity: position.quantity - quantity }; },
    closePosition: async () => { closed += 1; position = null; },
  };
  const marketData = { getSnapshots: async () => [snap(price)] };
  const costModel = { entryFeeRate: 0.001, exitFeeRate: 0.001, slippageBps: 1 };
  const engine = createTradingEngine({ session, marketData, trader: createScriptedTrader([{ ok: true, decision: entered() }, { ok: false, status: 'HOLD' }]), now: () => NOW, fees: { entryRate: 0.001, exitRate: 0.001 }, costModel });
  assert.equal((await engine.cycle()).entry.status, 'ENTERED');
  price = 101.1; await engine.cycle(); assert.equal(protectedCount, 1, 'fee-aware break-even protection is active');
  price = 102.1; await engine.cycle(); assert.equal(reduced, 0.4, 'partial close uses reduce-only quantity');
  const restarted = createTradingEngine({ session, marketData, trader: createScriptedTrader([{ ok: true, decision: entered() }]), now: () => NOW, costModel });
  await restarted.recover();
  assert.equal((await restarted.cycle()).entry.status, 'DUPLICATE_ENTRY');
  await session.closePosition({}); assert.equal(closed, 1); assert.equal(position, null);
});
