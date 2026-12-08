import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createDemoExecutionAdapter } from '../src/execution/demo-adapter.mjs';
import { createDemoSession } from '../src/session/demo-session-v2.mjs';
import { DEFAULT_RISK_LIMITS } from '../src/config/risk.mjs';
import { DEMO_REST_BASE_URL } from '../src/config/demo.mjs';

const proposal = Object.freeze({
  symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLossPrice: 99, takeProfitPrice: 104,
  strategyId: 'safety-regression', intentId: 'entry-1',
});
const approved = Object.freeze({ approved: true, estimatedQuantity: 1 });

function position() {
  return { symbol: 'BTCUSDT', size: '1', side: 'Buy', avgPrice: '100', stopLoss: '99', takeProfit: '104' };
}

test('DEMO entry: duplicate orderLinkId is refused and confirmed fill/protection are returned', async () => {
  let submissions = 0;
  const client = {
    demo: true, baseUrl: DEMO_REST_BASE_URL,
    async placeOrder() { submissions += 1; return { orderId: 'entry-1' }; },
    async getOpenOrders({ orderLinkId }) { return { list: [{ orderId: 'entry-1', orderLinkId, orderStatus: 'Filled', cumExecQty: '1', avgPrice: '100' }] }; },
    async setTradingStop() { return {}; },
  };
  const adapter = createDemoExecutionAdapter({ demo: true, client, accountProvider: async () => ({ positions: [position()] }), journal: { record: async () => {} } });

  const first = await adapter.openPosition({ proposal, riskResult: approved });
  const duplicate = await adapter.openPosition({ proposal, riskResult: approved });

  assert.equal(first.ok, true);
  assert.deepEqual(first.fill, { averagePrice: 100, cumulativeExecutedQty: 1 });
  assert.equal(first.position.stopLoss, 99);
  assert.equal(first.position.takeProfit, 104);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(submissions, 1, 'the deterministic orderLinkId cannot reach placeOrder twice');
});

test('DEMO entry: an unknown place result reconciles orphan by orderLinkId without resend', async () => {
  let submissions = 0;
  const client = {
    demo: true, baseUrl: DEMO_REST_BASE_URL,
    async placeOrder() { submissions += 1; throw new Error('response lost after exchange accepted order'); },
    async getOpenOrders({ orderLinkId }) { return { list: [{ orderId: 'orphan-1', orderLinkId, orderStatus: 'Filled', cumExecQty: '1', avgPrice: '100' }] }; },
    async setTradingStop() { return {}; },
  };
  const adapter = createDemoExecutionAdapter({ demo: true, client, accountProvider: async () => ({ positions: [position()] }), journal: { record: async () => {} } });

  const result = await adapter.openPosition({ proposal, riskResult: approved });

  assert.equal(result.ok, true);
  assert.equal(result.reconciled, true);
  assert.equal(result.order.orderId, 'orphan-1');
  assert.equal(submissions, 1, 'orphan recovery must query by orderLinkId, never blind-resend');
});

test('DEMO kill switch: engage cancels resting orders, flattens, and remains armed until explicit disarm', async () => {
  let open = position();
  let cancelled = 0;
  const adapter = {
    kind: () => 'DEMO', canPlaceRealOrders: false,
    openPosition: async () => ({ ok: false }),
    getAccountState: async () => ({}),
    getPosition: async () => open, getOpenPositions: async () => open ? [open] : [],
    modifyPositionProtection: async () => ({ ok: true }), onMarketUpdate: async () => ({ closed: [], updated: 0 }),
    reducePosition: async () => { open = null; return { ok: true }; }, closePosition: async () => { open = null; return { ok: true }; },
    emergencyFlatten: async () => { cancelled += 1; open = null; return { ok: true, cancelled: true, position: null }; },
  };
  const journal = { record: async () => {}, read: async () => ({ events: [] }) };
  const session = await createDemoSession({ adapter, journal, riskConfig: DEFAULT_RISK_LIMITS });

  const engaged = await session.engageKillSwitch('TEST_EMERGENCY');
  assert.equal(engaged.engaged, true);
  assert.equal(engaged.flattened, true);
  assert.equal(cancelled, 1);
  assert.equal(await session.getPosition('BTCUSDT'), null);
  assert.equal(session.killSwitchState().engaged, true);
  await session.disengageKillSwitch();
  assert.equal(session.killSwitchState().engaged, false);
});

test('DEMO kill switch: delegates account-wide flatten without pinning BTCUSDT', async () => {
  let flattenInput = 'not-called';
  const adapter = {
    kind: () => 'DEMO', canPlaceRealOrders: false,
    openPosition: async () => ({ ok: false }), getAccountState: async () => ({}),
    getPosition: async () => null, getOpenPositions: async () => [],
    modifyPositionProtection: async () => ({ ok: true }), onMarketUpdate: async () => ({ closed: [], updated: 0 }),
    closePosition: async () => ({ ok: true }),
    emergencyFlatten: async (input) => { flattenInput = input; return { ok: true, reconciliation: { openPositions: [], workingOrders: [] } }; },
  };
  const session = await createDemoSession({ adapter, journal: { record: async () => {}, read: async () => ({ events: [] }) }, riskConfig: DEFAULT_RISK_LIMITS });

  const result = await session.engageKillSwitch('MULTI_SYMBOL_TEST');

  assert.equal(result.flattened, true);
  assert.equal(flattenInput, undefined, 'a kill must allow the adapter to discover every live symbol, not just BTCUSDT');
});

test('DEMO adapter emergency flatten cancels first and proves the exchange position is FLAT', async () => {
  let rawPosition = position();
  const calls = [];
  const client = {
    demo: true, baseUrl: DEMO_REST_BASE_URL,
    async cancelAllOrders(input) { calls.push(['cancel', input]); return {}; },
    async placeOrder(input) { calls.push(['reduce', input]); rawPosition = null; return { orderId: 'close-1' }; },
    async getOpenOrders({ orderId }) { return { list: [{ orderId, orderStatus: 'Filled', cumExecQty: '1', avgPrice: '100' }] }; },
    async setTradingStop() { return {}; },
  };
  const adapter = createDemoExecutionAdapter({ demo: true, client, accountProvider: async () => ({ positions: rawPosition ? [rawPosition] : [] }), journal: { record: async () => {} } });

  const result = await adapter.emergencyFlatten();

  assert.equal(result.ok, true);
  assert.deepEqual(calls.map(([kind]) => kind), ['cancel', 'reduce']);
  assert.equal(calls[1][1].reduceOnly, true);
  assert.equal(await adapter.getPosition('BTCUSDT'), null);
});
