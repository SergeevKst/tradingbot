import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { loadDemoConfig, DEMO_REST_BASE_URL } from '../src/config/demo.mjs';
import { createBybitDemoRestClient } from '../src/demo/rest-client.mjs';
import { createDemoExecutionAdapter, normalizeDemoPosition } from '../src/execution/demo-adapter.mjs';
import { NetworkError } from '../src/errors/taxonomy.mjs';

test('DEMO smoke confirms post-entry position state through the session adapter', async () => {
  const source = await readFile(new URL('../scripts/demo_smoke.mjs', import.meta.url), 'utf8');
  assert.match(source, /async function waitForFlat\(session\)/);
  assert.match(source, /await session\.getPosition\(DEMO_SYMBOL\)/);
  assert.doesNotMatch(source, /waitForFlat\(client\)/);
  assert.doesNotMatch(source, /waitForPosition\(client\)/);
  assert.doesNotMatch(source, /entrySubmissionAttempted && openPosition\(await client\.getPositions/);
  const postEntrySource = source.slice(source.indexOf('entrySubmissionAttempted = true'));
  assert.match(postEntrySource, /client\.getPositions\(DEMO_SCOPE\)/, 'final account-wide FLAT verification is exchange-authoritative');
});

test('DEMO config requires explicit flag and rejects every non-demo Bybit host', () => {
  assert.throws(() => loadDemoConfig({ BYBIT_DEMO_API_KEY: 'k', BYBIT_DEMO_API_SECRET: 's' }));
  assert.throws(() => loadDemoConfig({ BYBIT_DEMO: 'true', BYBIT_DEMO_API_KEY: 'k', BYBIT_DEMO_API_SECRET: 's', URL: 'https://api.bybit.com' }));
  assert.throws(() => loadDemoConfig({ BYBIT_DEMO: 'true', BYBIT_DEMO_API_KEY: 'k', BYBIT_DEMO_API_SECRET: 's', URL: 'https://api-testnet.bybit.com' }), /non-demo Bybit hostnames/);
  assert.throws(() => loadDemoConfig({ BYBIT_DEMO: 'true', BYBIT_DEMO_API_KEY: 'k', BYBIT_DEMO_API_SECRET: 's', SOCKET_URL: 'wss://stream-testnet.bybit.com/v5/private' }), /non-demo Bybit hostnames/);
  assert.equal(loadDemoConfig({ BYBIT_DEMO: 'true', BYBIT_DEMO_API_KEY: 'k', BYBIT_DEMO_API_SECRET: 's' }).restBaseUrl, DEMO_REST_BASE_URL);
});

test('DEMO client selects official host and maps protection API with mocked fetch', async () => {
  const calls = []; const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ retCode: 0, result: { orderId: 'd-1' } }) }; };
  const client = createBybitDemoRestClient({ demo: true, baseUrl: DEMO_REST_BASE_URL, apiKey: 'k', apiSecret: 's', now: () => 1, fetchImpl });
  await client.setTradingStop({ symbol: 'BTCUSDT', positionIdx: 0, tpslMode: 'Full', stopLoss: '90', takeProfit: '110' });
  assert.equal(calls[0].url, `${DEMO_REST_BASE_URL}/v5/position/trading-stop`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { category: 'linear', symbol: 'BTCUSDT', positionIdx: 0, tpslMode: 'Full', stopLoss: '90', takeProfit: '110' });
});

test('DEMO private REST aborts a response body stall with the named endpoint', async () => {
  const client = createBybitDemoRestClient({ demo: true, baseUrl: DEMO_REST_BASE_URL, apiKey: 'k', apiSecret: 's', now: () => 1, timeoutMs: 20, fetchImpl: async (_url, init) => ({ ok: true, status: 200, json: async () => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })) }) });
  await assert.rejects(() => client.getPositions({ symbol: 'BTCUSDT' }), (error) => error instanceof NetworkError && error.message.includes('/v5/position/list'));
});

test('DEMO position normalization maps Bybit rows into TradingEngine fields', () => {
  const position = normalizeDemoPosition({ symbol: 'BTCUSDT', positionIdx: '0', side: 'Buy', size: '0.002', entryPrice: '61234.5', leverage: '5', riskId: '1', stopLoss: '60000', takeProfit: '63000', markPrice: '61400', unrealisedPnl: '0.331' });
  assert.deepEqual(position, { symbol: 'BTCUSDT', side: 'LONG', quantity: 0.002, entryPrice: 61234.5, leverage: 5, stopLoss: 60000, takeProfit: 63000, markPrice: 61400, unrealizedPnlUsd: 0.331, positionIdx: 0, riskId: 1 });
  assert.equal(normalizeDemoPosition({ symbol: 'BTCUSDT', side: 'None', size: '0', entryPrice: '0' }), null);
});

test('DEMO adapter attaches exchange-side SL/TP and rejects budget/live-like inputs', async () => {
  const calls = []; let positions = []; const client = { demo: true, baseUrl: DEMO_REST_BASE_URL, placeOrder: async (body) => { calls.push(body); positions = [{ symbol: body.symbol, size: body.qty, side: body.side, avgPrice: '100', stopLoss: body.stopLoss, takeProfit: body.takeProfit }]; return { orderId: 'd-1' }; }, setTradingStop: async () => ({}) };
  const accountProvider = async () => ({ positions }); const adapter = createDemoExecutionAdapter({ demo: true, client, accountProvider, journal: { record: async () => {} } });
  const proposal = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLossPrice: 90, takeProfitPrice: 120 }; const riskResult = { approved: true, estimatedQuantity: 2 };
  const result = await adapter.openPosition({ proposal, riskResult }); assert.equal(result.ok, true); assert.equal(calls[0].stopLoss, '90'); assert.equal(calls[0].takeProfit, '120'); assert.equal(calls[0].tpslMode, 'Full');
  const denied = await adapter.openPosition({ proposal: { ...proposal, entryPrice: 200 }, riskResult: { approved: true, estimatedQuantity: 2 } }); assert.equal(denied.ok, false); assert.equal(calls.length, 1);
});

test('DEMO protection refuses a mismatched exchange re-read after bounded reconciliation', async () => {
  let reads = 0;
  const client = { demo: true, baseUrl: DEMO_REST_BASE_URL, placeOrder: async () => ({}), setTradingStop: async () => ({}) };
  const adapter = createDemoExecutionAdapter({ demo: true, client, journal: { record: async () => {} }, accountProvider: async () => { reads += 1; return { positions: [{ symbol: 'BTCUSDT', size: '1', stopLoss: '99', takeProfit: '104' }] }; } });
  const result = await adapter.modifyPositionProtection({ symbol: 'BTCUSDT', stopLoss: 100, takeProfit: 105 });
  assert.equal(result.ok, false);
  assert.equal(reads, 3, 'protection re-read must use the bounded reconciliation ceiling');
});

test('DEMO mock lifecycle: open → protect → modify → partial → full → FLAT', async () => {
  const calls = [];
  let position = null;
  let order = 0;
  const client = {
    demo: true,
    baseUrl: DEMO_REST_BASE_URL,
    async placeOrder(body) {
      calls.push({ kind: 'order', body });
      order += 1;
      if (!body.reduceOnly) position = { symbol: body.symbol, size: body.qty, side: body.side, avgPrice: '100', stopLoss: body.stopLoss, takeProfit: body.takeProfit };
      else if (position) {
        const remaining = Number(position.size) - Number(body.qty);
        position = remaining > 0 ? { ...position, size: String(remaining) } : null;
      }
      return { orderId: `d-${order}` };
    },
    async setTradingStop(body) { calls.push({ kind: 'protection', body }); if (position) position = { ...position, stopLoss: body.stopLoss, takeProfit: body.takeProfit }; return {}; },
    async getOpenOrders({ orderId }) { return { list: [{ orderId, orderStatus: 'Filled', cumExecQty: '1', avgPrice: '101' }] }; },
  };
  const events = [];
  const adapter = createDemoExecutionAdapter({ demo: true, client, accountProvider: async () => ({ positions: position ? [position] : [] }), journal: { record: async (event) => events.push(event) } });
  const proposal = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLossPrice: 99, takeProfitPrice: 104 };

  const opened = await adapter.openPosition({ proposal, riskResult: { approved: true, estimatedQuantity: 2 } });
  assert.equal(opened.ok, true);
  assert.deepEqual(calls[0].body, { symbol: 'BTCUSDT', side: 'Buy', orderType: 'Market', qty: '2', timeInForce: 'IOC', positionIdx: 0, reduceOnly: false, orderLinkId: 'idem-a1fd614135bc17cb20903b0d', takeProfit: '104', stopLoss: '99', tpslMode: 'Full', tpOrderType: 'Market', slOrderType: 'Market' });

  assert.equal((await adapter.modifyPositionProtection({ symbol: 'BTCUSDT', stopLoss: 100, takeProfit: 105 })).ok, true);
  assert.equal(calls[1].kind, 'protection');
  assert.equal(calls[1].body.stopLoss, '100');
  assert.equal(calls[1].body.takeProfit, '105');

  const partial = await adapter.reducePosition({ symbol: 'BTCUSDT', quantity: 1, side: 'LONG' });
  assert.equal(partial.ok, true);
  assert.equal(partial.reducedQuantity, 1);
  assert.equal((await adapter.getPosition('BTCUSDT')).quantity, 1);

  const closed = await adapter.closePosition({ symbol: 'BTCUSDT', quantity: 1, side: 'LONG' });
  assert.equal(closed.ok, true);
  assert.equal(await adapter.getPosition('BTCUSDT'), null);
  assert.equal((await adapter.getOpenPositions()).length, 0, 'lifecycle must finish FLAT');
  assert.deepEqual(events.map((event) => event.eventType), ['POSITION_PARTIALLY_CLOSED', 'POSITION_CLOSED']);
});
