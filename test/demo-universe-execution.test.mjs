/**
 * Demo-ops v1 execution-surface tests (goal 2): the DEMO adapter's symbol
 * whitelist defaults to BTCUSDT ONLY (historical behavior everywhere), widens
 * only through the explicit list/provider, and emergency flatten converges
 * every allowed symbol when no symbol is named. Budget math is unchanged:
 * DEMO_BUDGET_USD still caps any single entry notional.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createDemoExecutionAdapter, normalizeDemoPosition } from '../src/execution/demo-adapter.mjs';
import { DEMO_REST_BASE_URL } from '../src/config/demo.mjs';
import { createDemoPositionAwareAllowlistProvider } from '../scripts/demo_loop.mjs';

const ETH = { symbol: 'ETHUSDT', size: '1', side: 'Buy', avgPrice: '100', stopLoss: '99', takeProfit: '104' };

function mockClient(positions) {
  const calls = [];
  return {
    calls,
    demo: true,
    baseUrl: DEMO_REST_BASE_URL,
    async placeOrder(body) { calls.push(['place', body]); return { orderId: `o-${calls.length}` }; },
    async cancelAllOrders(input) { calls.push(['cancelAll', input]); return {}; },
    async getOpenOrders(params = {}) { return { list: [{ orderId: params.orderId ?? 'any', orderStatus: 'Filled', cumExecQty: '1', avgPrice: '100' }] }; },
    async setTradingStop() { return {}; },
  };
}

test('DEMO whitelist: default refuses every non-BTCUSDT entry exactly as before', async () => {
  const client = mockClient([]);
  const adapter = createDemoExecutionAdapter({ demo: true, client, accountProvider: async () => ({ positions: [] }), journal: { record: async () => {} } });
  const result = await adapter.openPosition({ proposal: { symbol: 'ETHUSDT', side: 'LONG', entryPrice: 100, stopLossPrice: 90, takeProfitPrice: 120 }, riskResult: { approved: true, estimatedQuantity: 1 } });
  assert.equal(result.ok, false);
  assert.match(result.message, /outside the executable whitelist/);
  assert.equal(client.calls.length, 0);
});

test('DEMO whitelist: an allowlist provider widens entries AND protection paths', async () => {
  let positions = [];
  const client = mockClient();
  client.placeOrder = async (body) => { client.calls.push(['place', body]); positions = [{ symbol: body.symbol, size: body.qty, side: body.side, avgPrice: '100', stopLoss: body.stopLoss, takeProfit: body.takeProfit }]; return { orderId: 'w-1' }; };
  const adapter = createDemoExecutionAdapter({
    demo: true, client,
    accountProvider: async () => ({ positions }),
    journal: { record: async () => {} },
    symbolAllowlistProvider: async () => ['ETHUSDT', 'SOLUSDT', 'btcusdt'],
  });
  const proposal = { symbol: 'ETHUSDT', side: 'LONG', entryPrice: 100, stopLossPrice: 90, takeProfitPrice: 120 };
  const result = await adapter.openPosition({ proposal, riskResult: { approved: true, estimatedQuantity: 1 } });
  assert.equal(result.ok, true, 'an allowlisted symbol is executable');
  assert.equal(client.calls[0][1].symbol, 'ETHUSDT');
  const outside = await adapter.openPosition({ proposal: { ...proposal, symbol: 'DOGEUSDT' }, riskResult: { approved: true, estimatedQuantity: 1 } });
  assert.equal(outside.ok, false);
  // Notional cap is unchanged for widened symbols too.
  const tooBig = await adapter.openPosition({ proposal: { ...proposal, entryPrice: 100 }, riskResult: { approved: true, estimatedQuantity: 5 } });
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.message, /<= 300/);
});

test('DEMO whitelist: a throwing provider degrades to BTCUSDT-only (fail closed)', async () => {
  const client = mockClient();
  const adapter = createDemoExecutionAdapter({ demo: true, client, accountProvider: async () => ({ positions: [] }), journal: { record: async () => {} }, symbolAllowlistProvider: async () => { throw new Error('universe unavailable'); } });
  const result = await adapter.openPosition({ proposal: { symbol: 'ETHUSDT', side: 'LONG', entryPrice: 100, stopLossPrice: 90, takeProfitPrice: 120 }, riskResult: { approved: true, estimatedQuantity: 1 } });
  assert.equal(result.ok, false);
});

test('DEMO emergency flatten: no symbol converges every allowed position, FLAT only when all confirm', async () => {
  let positions = [
    { symbol: 'BTCUSDT', size: '1', side: 'Buy', avgPrice: '100', stopLoss: '99', takeProfit: '104' },
    { symbol: 'ETHUSDT', size: '1', side: 'Buy', avgPrice: '100', stopLoss: '99', takeProfit: '104' },
  ];
  const client = mockClient();
  client.placeOrder = async (body) => { client.calls.push(['place', body]); positions = positions.filter((row) => row.symbol !== body.symbol); return { orderId: 'f-1' }; };
  const adapter = createDemoExecutionAdapter({
    demo: true, client,
    accountProvider: async () => ({ positions }),
    journal: { record: async () => {} },
    symbolAllowlist: ['ETHUSDT'],
    sleep: async () => {},
  });
  const result = await adapter.emergencyFlatten();
  assert.equal(result.ok, true);
  const cancels = client.calls.filter(([kind]) => kind === 'cancelAll').map(([, input]) => input.symbol);
  assert.deepEqual(cancels.sort(), ['BTCUSDT', 'ETHUSDT']);
  assert.deepEqual(result.results.map((row) => [row.symbol, row.ok]).sort(), [['BTCUSDT', true], ['ETHUSDT', true]]);
});

test('DEMO emergency flatten: an unconfirmed symbol makes the batch NOT flat', async () => {
  const positions = [ETH];
  const client = mockClient();
  client.placeOrder = async () => { client.calls.push(['place', {}]); return { orderId: 'x-1' }; }; // fill never lands
  client.getOpenOrders = async () => ({ list: [{ orderStatus: 'New', cumExecQty: '0', avgPrice: '0' }] });
  const adapter = createDemoExecutionAdapter({
    demo: true, client,
    accountProvider: async () => ({ positions }),
    journal: { record: async () => {} },
    symbolAllowlist: ['ETHUSDT'],
    sleep: async () => {},
  });
  const result = await adapter.emergencyFlatten({ symbol: 'ETHUSDT' });
  assert.equal(result.ok, false, 'a symbol whose close is unconfirmed refuses the FLAT claim');
});

test('DEMO whitelist: reduce/modify paths follow the same provider, normalizeDemoPosition untouched', async () => {
  let positions = [ETH];
  const client = mockClient();
  client.placeOrder = async (body) => { client.calls.push(['place', body]); if (body.reduceOnly === true) positions = []; return { orderId: 'r-1' }; };
  const adapter = createDemoExecutionAdapter({
    demo: true, client,
    accountProvider: async () => ({ positions }),
    journal: { record: async () => {} },
    symbolAllowlistProvider: async () => ['ETHUSDT'],
    sleep: async () => {},
  });
  const reduced = await adapter.reducePosition({ symbol: 'ETHUSDT', quantity: 1, side: 'LONG' });
  assert.equal(reduced.ok, true);
  const outside = await adapter.modifyPositionProtection({ symbol: 'SOLUSDT', stopLoss: 1 });
  assert.equal(outside.ok, false, 'a symbol outside the dynamic allowlist cannot even have protection modified');
  assert.equal(normalizeDemoPosition(ETH).symbol, 'ETHUSDT');
});

test('DEMO whitelist: displaced open symbols remain serviceable until FLAT, then rejoin through TOP-N', async () => {
  let positions = [{ ...ETH }];
  let universe = ['BTCUSDT'];
  const symbolAllowlistProvider = createDemoPositionAwareAllowlistProvider({
    getScannedUniverse: () => universe,
    getOpenPositions: async () => positions,
  });
  const client = mockClient();
  client.setTradingStop = async (body) => {
    positions = positions.map((position) => position.symbol === body.symbol ? { ...position, stopLoss: body.stopLoss ?? position.stopLoss, takeProfit: body.takeProfit ?? position.takeProfit } : position);
    return {};
  };
  client.placeOrder = async (body) => {
    client.calls.push(['place', body]);
    if (body.reduceOnly) positions = positions.filter((position) => position.symbol !== body.symbol);
    else positions = [{ symbol: body.symbol, size: body.qty, side: body.side, avgPrice: '100', stopLoss: body.stopLoss, takeProfit: body.takeProfit }];
    return { orderId: `x-${client.calls.length}` };
  };
  const adapter = createDemoExecutionAdapter({
    demo: true, client,
    accountProvider: async () => ({ positions }),
    journal: { record: async () => {} },
    symbolAllowlistProvider,
    sleep: async () => {},
  });

  assert.deepEqual((await symbolAllowlistProvider()).sort(), ['BTCUSDT', 'ETHUSDT']);
  assert.equal((await adapter.modifyPositionProtection({ symbol: 'ETHUSDT', stopLoss: 98, takeProfit: 105 })).ok, true);
  assert.equal((await adapter.reducePosition({ symbol: 'ETHUSDT', quantity: 1, side: 'LONG' })).ok, true);

  positions = [{ ...ETH }];
  assert.equal((await adapter.closePosition({ symbol: 'ETHUSDT', quantity: 1, side: 'LONG' })).ok, true);
  positions = [{ ...ETH }];
  assert.equal((await adapter.emergencyFlatten()).ok, true);
  assert.deepEqual(positions, []);
  assert.deepEqual(await symbolAllowlistProvider(), ['BTCUSDT'], 'a successful FLAT reconciliation removes the displaced symbol');

  const proposal = { symbol: 'ETHUSDT', side: 'LONG', entryPrice: 100, stopLossPrice: 90, takeProfitPrice: 120, strategyId: 'reopen', intentId: 'reopen-1' };
  assert.equal((await adapter.openPosition({ proposal, riskResult: { approved: true, estimatedQuantity: 1 } })).ok, false, 'FLAT symbol outside TOP-N cannot re-enter');
  universe = ['ETHUSDT'];
  assert.equal((await adapter.openPosition({ proposal: { ...proposal, intentId: 'reopen-2' }, riskResult: { approved: true, estimatedQuantity: 1 } })).ok, true, 'reopened symbol follows the normal TOP-N entry path');
});

test('DEMO emergency flatten: discovers non-universe working orders and proves account-wide FLAT', async () => {
  let positions = [
    { symbol: 'BTCUSDT', size: '1', side: 'Buy', avgPrice: '100' },
    { symbol: 'ETHUSDT', size: '1', side: 'Sell', avgPrice: '100' },
  ];
  let workingOrders = [{ symbol: 'SOLUSDT', orderStatus: 'New', orderId: 'resting-sol' }];
  const client = mockClient();
  client.getOpenOrders = async ({ orderId } = {}) => orderId
    ? { list: [{ orderId, orderStatus: 'Filled', cumExecQty: '1', avgPrice: '100' }] }
    : { list: workingOrders };
  client.cancelAllOrders = async ({ symbol }) => { client.calls.push(['cancelAll', { symbol }]); workingOrders = workingOrders.filter((order) => order.symbol !== symbol); return {}; };
  client.placeOrder = async (body) => { client.calls.push(['place', body]); positions = positions.filter((position) => position.symbol !== body.symbol); return { orderId: `close-${body.symbol}` }; };
  const adapter = createDemoExecutionAdapter({ demo: true, client, accountProvider: async () => ({ positions }), journal: { record: async () => {} }, sleep: async () => {} });

  const result = await adapter.emergencyFlatten();

  assert.equal(result.ok, true);
  assert.deepEqual(client.calls.filter(([kind]) => kind === 'cancelAll').map(([, input]) => input.symbol).sort(), ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
  assert.deepEqual(client.calls.filter(([kind]) => kind === 'place').map(([, input]) => input.symbol).sort(), ['BTCUSDT', 'ETHUSDT']);
  assert.deepEqual(result.reconciliation, { openPositions: [], workingOrders: [] });
});

test('DEMO emergency flatten: a target failure and remaining position never claim success or retry blindly', async () => {
  let positions = [
    { symbol: 'BTCUSDT', size: '1', side: 'Buy', avgPrice: '100' },
    { symbol: 'ETHUSDT', size: '1', side: 'Buy', avgPrice: '100' },
  ];
  const client = mockClient();
  client.getOpenOrders = async ({ orderId } = {}) => orderId ? { list: [{ orderId, orderStatus: 'Filled', cumExecQty: '1', avgPrice: '100' }] } : { list: [] };
  client.cancelAllOrders = async ({ symbol }) => { client.calls.push(['cancelAll', { symbol }]); if (symbol === 'ETHUSDT') throw new Error('response lost'); return {}; };
  client.placeOrder = async (body) => { client.calls.push(['place', body]); positions = positions.filter((position) => position.symbol !== body.symbol); return { orderId: 'close-btc' }; };
  const adapter = createDemoExecutionAdapter({ demo: true, client, accountProvider: async () => ({ positions }), journal: { record: async () => {} }, sleep: async () => {} });

  const result = await adapter.emergencyFlatten();

  assert.equal(result.ok, false);
  assert.equal(result.results.find((row) => row.symbol === 'ETHUSDT').ok, false);
  assert.equal(client.calls.filter(([kind, input]) => kind === 'cancelAll' && input.symbol === 'ETHUSDT').length, 1, 'unknown cancel outcome must not be blindly retried');
  assert.equal(client.calls.filter(([kind, input]) => kind === 'place' && input.symbol === 'ETHUSDT').length, 0);
});

test('DEMO emergency flatten: unknown initial or final exchange state fails closed without a false FLAT', async () => {
  const preflightCalls = [];
  const preflightAdapter = createDemoExecutionAdapter({
    demo: true, client: { ...mockClient(), cancelAllOrders: async () => { preflightCalls.push('cancel'); }, getOpenOrders: async () => ({ list: [] }) },
    accountProvider: async () => { throw new Error('VPN unavailable'); }, journal: { record: async () => {} }, sleep: async () => {},
  });
  const preflight = await preflightAdapter.emergencyFlatten();
  assert.equal(preflight.ok, false);
  assert.deepEqual(preflightCalls, [], 'unknown preflight must prevent every exchange write');

  let accountReads = 0;
  const client = mockClient();
  client.getOpenOrders = async () => ({ list: [] });
  const finalUnknownAdapter = createDemoExecutionAdapter({
    demo: true, client,
    accountProvider: async () => { accountReads += 1; if (accountReads >= 3) throw new Error('VPN lost after cancellation'); return { positions: [] }; },
    journal: { record: async () => {} }, sleep: async () => {},
  });
  const finalUnknown = await finalUnknownAdapter.emergencyFlatten();
  assert.equal(finalUnknown.ok, false);
  assert.match(finalUnknown.message, /final exchange reconciliation is unknown/);
});
