import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createBybitDemoRestClient } from '../src/demo/rest-client.mjs';
import { DEMO_REST_BASE_URL } from '../src/config/demo.mjs';
import { createDemoExecutionAdapter } from '../src/execution/demo-adapter.mjs';

const proposal = Object.freeze({
  symbol: 'BTCUSDT',
  side: 'LONG',
  entryPrice: 50000,
  stopLossPrice: 49333.349,
  takeProfitPrice: 51666.667,
  strategyId: 'instrument-normalization',
  intentId: 'entry-1',
});

function instrumentResponse() {
  return {
    retCode: 0,
    result: {
      list: [{
        symbol: 'BTCUSDT',
        lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001' },
        priceFilter: { tickSize: '0.10' },
      }],
    },
  };
}

test('DEMO instrument spec: entry and protection normalize to qtyStep and tickSize', async () => {
  const calls = [];
  let entrySpecRequests = 0;
  const client = {
    demo: true,
    baseUrl: DEMO_REST_BASE_URL,
    async getInstrumentsInfo(params) {
      entrySpecRequests += 1;
      calls.push(['instruments', params]);
      return instrumentResponse().result;
    },
    async placeOrder(body) {
      calls.push(['order', body]);
      position = { symbol: 'BTCUSDT', size: body.qty, side: body.side, avgPrice: '50000', stopLoss: body.stopLoss, takeProfit: body.takeProfit };
      return { orderId: 'normalized-entry' };
    },
    async getOpenOrders({ orderLinkId }) {
      calls.push(['order-status', orderLinkId]);
      return { list: [{ orderLinkId, orderStatus: 'Filled', cumExecQty: '0.002', avgPrice: '50000.0' }] };
    },
    async setTradingStop(body) {
      calls.push(['protection', body]);
      if (position) position = { ...position, stopLoss: body.stopLoss, takeProfit: body.takeProfit };
      return {};
    },
  };
  let position = null;
  const adapter = createDemoExecutionAdapter({
    demo: true,
    client,
    journal: { record: async () => {} },
    accountProvider: async () => ({ positions: position ? [position] : [] }),
  });

  const opened = await adapter.openPosition({ proposal, riskResult: { approved: true, estimatedQuantity: 0.0027168991124796307 } });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(entrySpecRequests, 1, 'instruments-info must be fetched once and cached');
  const order = calls.find(([kind]) => kind === 'order')[1];
  assert.equal(order.qty, '0.002');
  assert.equal(order.stopLoss, '49333.3');
  assert.equal(order.takeProfit, '51666.7');
  assert.equal(order.qty, opened.normalized.qty);
  assert.equal(order.stopLoss, opened.normalized.stopLoss);
  assert.equal(order.takeProfit, opened.normalized.takeProfit);
  assert.match(order.qty, /^\d+(?:\.\d{1,3})?$/);
  assert.match(order.stopLoss, /^\d+(?:\.\d{1,1})?$/);
  assert.match(order.takeProfit, /^\d+(?:\.\d{1,1})?$/);

  const protectedResult = await adapter.modifyPositionProtection({ symbol: 'BTCUSDT', stopLoss: 49000.04, takeProfit: 52000.06 });
  assert.equal(protectedResult.ok, true);
  const protection = calls.find(([kind]) => kind === 'protection')[1];
  assert.equal(protection.stopLoss, '49000');
  assert.equal(protection.takeProfit, '52000.1');
  assert.equal(Number(protection.stopLoss), 49000);
  assert.equal(Number(protection.takeProfit), 52000.1);
  assert.equal(entrySpecRequests, 1, 'the second protected call must reuse the cached instrument spec');
});

test('DEMO instrument spec: a quantity below minOrderQty is refused before any submission', async () => {
  let submissions = 0;
  const client = {
    demo: true,
    baseUrl: DEMO_REST_BASE_URL,
    async getInstrumentsInfo() { return instrumentResponse().result; },
    async placeOrder() { submissions += 1; return {}; },
    async getOpenOrders() { return { list: [] }; },
    async setTradingStop() { return {}; },
  };
  const adapter = createDemoExecutionAdapter({ demo: true, client, journal: { record: async () => {} }, accountProvider: async () => ({ positions: [] }) });

  const result = await adapter.openPosition({ proposal, riskResult: { approved: true, estimatedQuantity: 0.0009 } });

  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, 'UNREPRESENTABLE_QUANTITY');
  assert.equal(submissions, 0);
});

test('DEMO instrument spec: unknown submission captures the raw Bybit rejection code', async () => {
  const rejection = { details: { retCode: 110031, retMsg: 'qty precision error' } };
  const client = {
    demo: true,
    baseUrl: DEMO_REST_BASE_URL,
    async getInstrumentsInfo() { return instrumentResponse().result; },
    async placeOrder() { throw rejection; },
    async getOpenOrders() { return { list: [] }; },
    async setTradingStop() { return {}; },
  };
  const adapter = createDemoExecutionAdapter({ demo: true, client, journal: { record: async () => {} }, accountProvider: async () => ({ positions: [] }) });

  const result = await adapter.openPosition({ proposal, riskResult: { approved: true, estimatedQuantity: 0.002 } });

  assert.equal(result.ok, false);
  assert.match(result.message, /exchange retCode=110031 retMsg=qty precision error/);
});

test('DEMO instrument spec: public instruments request uses the demo allowlisted endpoint', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => instrumentResponse() };
  };
  const client = createBybitDemoRestClient({ demo: true, baseUrl: DEMO_REST_BASE_URL, apiKey: 'k', apiSecret: 's', now: () => 1, fetchImpl });

  const result = await client.getInstrumentsInfo({ symbol: 'BTCUSDT' });

  assert.equal(result.list[0].symbol, 'BTCUSDT');
  assert.match(calls[0].url, /^https:\/\/api-demo\.bybit\.com\/v5\/market\/instruments-info\?category=linear&symbol=BTCUSDT$/);
});
