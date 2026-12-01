import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ENGINE_TIMEFRAMES, createTopUniverseMarketData, selectTopUsdtPerpetuals } from '../src/market/top-universe.mjs';
import { ConfigError } from '../src/config/config-error.mjs';

const rows = [
  { symbol: 'ETHUSDT', turnover24h: '200' },
  { symbol: 'BTCUSDT', turnover24h: '400' },
  { symbol: 'DOGEUSDT', turnover24h: '100' },
  { symbol: 'BTCUSD', turnover24h: '900' },
  { symbol: 'BADUSDT', turnover24h: 'not-a-number' },
];

test('TOP_UNIVERSE: selects only USDT perpetual candidates by turnover with stable ties', () => {
  assert.deepEqual(selectTopUsdtPerpetuals(rows, 3), ['BTCUSDT', 'ETHUSDT', 'DOGEUSDT']);
  assert.deepEqual(selectTopUsdtPerpetuals([{ symbol: 'BETHUSDT', turnover24h: 1 }, { symbol: 'AETHUSDT', turnover24h: 1 }], 2), ['AETHUSDT', 'BETHUSDT']);
});

test('TOP_UNIVERSE: every selected symbol gets every timeframe; no partial cycle escapes', async () => {
  const calls = [];
  const adapter = {
    listTickers: async () => rows,
    getSnapshot: async (symbol) => ({ symbol, timestamp: new Date().toISOString(), lastPrice: 100, markPrice: 100 }),
    getCandles: async (symbol, timeframe) => { calls.push(`${symbol}:${timeframe}`); return [{ close: 100 }]; },
  };
  const marketData = createTopUniverseMarketData({ adapter, limit: 3, timeframes: ['1', '240'], candleLimit: 2 });
  const snapshots = await marketData.getSnapshots();
  assert.equal(snapshots.length, 3);
  assert.deepEqual(Object.keys(snapshots[0].candlesByTimeframe), ['1', '240']);
  assert.equal(calls.length, 6);
  assert.deepEqual(ENGINE_TIMEFRAMES, ['1', '3', '5', '15', '60', '240']);
});

test('TOP_UNIVERSE: incomplete universe and candles fail closed', async () => {
  const incomplete = createTopUniverseMarketData({ adapter: { listTickers: async () => rows, getSnapshot: async () => ({}), getCandles: async () => [] }, limit: 4 });
  await assert.rejects(incomplete.getSnapshots(), ConfigError);
  const missingCandles = createTopUniverseMarketData({ adapter: { listTickers: async () => rows, getSnapshot: async () => ({}), getCandles: async () => [] }, limit: 1 });
  await assert.rejects(missingCandles.getSnapshots(), /incomplete multi-timeframe/);
});
