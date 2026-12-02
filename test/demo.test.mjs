import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { loadDemoConfig, DEMO_REST_BASE_URL } from '../src/config/demo.mjs';
import { createBybitDemoRestClient } from '../src/demo/rest-client.mjs';
import { createDemoExecutionAdapter } from '../src/execution/demo-adapter.mjs';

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

test('DEMO adapter attaches exchange-side SL/TP and rejects budget/live-like inputs', async () => {
  const calls = []; let positions = []; const client = { demo: true, baseUrl: DEMO_REST_BASE_URL, placeOrder: async (body) => { calls.push(body); positions = [{ symbol: body.symbol, size: body.qty, side: body.side }]; return { orderId: 'd-1' }; }, setTradingStop: async () => ({}) };
  const accountProvider = async () => ({ positions }); const adapter = createDemoExecutionAdapter({ demo: true, client, accountProvider });
  const proposal = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLossPrice: 90, takeProfitPrice: 120 }; const riskResult = { approved: true, estimatedQuantity: 2 };
  const result = await adapter.openPosition({ proposal, riskResult }); assert.equal(result.ok, true); assert.equal(calls[0].stopLoss, '90'); assert.equal(calls[0].takeProfit, '120'); assert.equal(calls[0].tpslMode, 'Full');
  const denied = await adapter.openPosition({ proposal: { ...proposal, entryPrice: 200 }, riskResult: { approved: true, estimatedQuantity: 2 } }); assert.equal(denied.ok, false); assert.equal(calls.length, 1);
});
