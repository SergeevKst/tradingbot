/**
 * Demo-ops v1 goal 2 tests (stubbed endpoints): liquidity floor, delisting
 * exclusion, refresh interval with stable ordering, failover to the last
 * known universe, and per-symbol exposure semantics.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTopUniverseMarketData, selectTopUsdtPerpetuals } from '../src/market/top-universe.mjs';

function tickerRows(seed = 0) {
  return [
    { symbol: 'BTCUSDT', turnover24h: String(400_000_000_000 + seed), status: 'Trading' },
    { symbol: 'ETHUSDT', turnover24h: String(200_000_000_000 + seed), status: 'Trading' },
    { symbol: 'SOLUSDT', turnover24h: String(90_000_000_000 + seed), status: 'Trading' },
    { symbol: 'DOGEUSDT', turnover24h: '70000000000', status: 'Trading' },
    { symbol: 'XRPUSDT', turnover24h: '60000000000', status: 'Trading' },
    { symbol: 'ADAUSDT', turnover24h: '55000000000', status: 'Trading' },
    { symbol: 'LINKUSDT', turnover24h: '52000000000', status: 'Trading' },
    { symbol: 'AVAXUSDT', turnover24h: '51000000000', status: 'Trading' },
    { symbol: 'NEARUSDT', turnover24h: '50500000000', status: 'Trading' },
    { symbol: 'SUIUSDT', turnover24h: '50100000000', status: 'Trading' },
    { symbol: 'JLPUSDT', turnover24h: '90000000000', status: 'Delisting' },
    { symbol: 'MICROUSDT', turnover24h: '900000', status: 'Trading' },
  ];
}

test('TOP-10 selection: the liquidity floor and delisting status exclude candidates', () => {
  const symbols = selectTopUsdtPerpetuals(tickerRows(), 10, { minTurnover24hUsd: 50_000_000 });
  assert.equal(symbols.length, 10);
  assert.ok(!symbols.includes('JLPUSDT'), 'a Delisting symbol never enters the universe even on high turnover');
  assert.ok(!symbols.includes('MICROUSDT'), 'below-floor turnover is excluded');
  assert.deepEqual(symbols.slice(0, 3), ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
});

test('TOP-10 selection: missing/legacy rows behave as before', () => {
  assert.deepEqual(selectTopUsdtPerpetuals([{ symbol: 'BETHUSDT', turnover24h: 1 }, { symbol: 'AETHUSDT', turnover24h: 1 }], 2), ['AETHUSDT', 'BETHUSDT']);
  assert.deepEqual(selectTopUsdtPerpetuals([{ symbol: 'XUSDT', turnover24h: 10 }], 1, { minTurnover24hUsd: 50 }), []);
});

test('UNIVERSE REFRESH: ranking reuses the cached set inside the interval and re-ranks after it', async () => {
  let listCalls = 0;
  let second = false;
  const adapter = {
    listTickers: async () => { listCalls += 1; return tickerRows(second ? 5_000_000_000 : 0); },
    getSnapshot: async (symbol) => ({ symbol, timestamp: new Date().toISOString(), lastPrice: 1, markPrice: 1 }),
    getCandles: async () => [{ close: 1 }],
  };
  const clock = { value: 0 };
  const universe = createTopUniverseMarketData({
    adapter, limit: 10, timeframes: ['15'], candleLimit: 2,
    universeRefreshMs: 1_800_000, minTurnover24hUsd: 50_000_000,
    now: () => clock.value,
  });
  const first = await universe.getSnapshots();
  assert.equal(first.length, 10);
  // Market turnover jumps (BTC far above ETH etc. stays first anyway); inside
  // the refresh window the SAME ordered set returns without a listTickers call.
  clock.value = 60_000;
  second = true;
  const stable = await universe.getSnapshots();
  assert.equal(listCalls, 1, 'no re-ranking within the refresh interval');
  assert.deepEqual(stable.map((row) => row.symbol), first.map((row) => row.symbol), 'ordering is stable across cycles within the window');
  clock.value = 1_800_001;
  await universe.getSnapshots();
  assert.equal(listCalls, 2, 'after the interval the universe re-ranks');
  // AC2 determinism: the same input rows always rank identically.
  const a = selectTopUsdtPerpetuals(tickerRows(3), 10, { minTurnover24hUsd: 50_000_000 });
  const b = selectTopUsdtPerpetuals(tickerRows(3), 10, { minTurnover24hUsd: 50_000_000 });
  assert.deepEqual(a, b);
});

test('UNIVERSE REFRESH: a failed re-rank keeps the last known universe (fail toward the previous scan)', async () => {
  let phase = 0;
  const good = tickerRows();
  const adapter = {
    listTickers: async () => { phase += 1; if (phase === 2) throw new Error('transient REST failure'); return good; },
    getSnapshot: async (symbol) => ({ symbol, timestamp: new Date().toISOString(), lastPrice: 1, markPrice: 1 }),
    getCandles: async () => [{ close: 1 }],
  };
  const clock = { value: 0 };
  const universe = createTopUniverseMarketData({ adapter, limit: 10, timeframes: ['15'], universeRefreshMs: 1_000, now: () => clock.value });
  await universe.getSnapshots();
  clock.value = 2_000;
  const fallback = await universe.getSnapshots();
  assert.equal(fallback.length, 10, 'a failed refresh falls back to the cached universe instead of a failed cycle');
  assert.equal(universe.universe().length, 10);
});

test('UNIVERSE REFRESH: an incomplete universe before any success still fails closed', async () => {
  const adapter = {
    listTickers: async () => [{ symbol: 'BTCUSDT', turnover24h: '1' }],
    getSnapshot: async (symbol) => ({ symbol }),
    getCandles: async () => [{ close: 1 }],
  };
  const universe = createTopUniverseMarketData({ adapter, limit: 10, timeframes: ['15'] });
  await assert.rejects(() => universe.getSnapshots(), /TOP-10 universe incomplete/);
});
