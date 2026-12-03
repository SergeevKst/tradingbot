#!/usr/bin/env node
/**
 * AC2 live verification (READ-ONLY, public endpoints): rank the TOP-10 liquid
 * USDT perpetuals from api-demo.bybit.com twice (two refresh cycles) and print
 * the deterministic selection. Places nothing, reads nothing private.
 */
import { createRestMarketDataAdapter } from '../src/market/rest-market-data-adapter.mjs';
import { createTopUniverseMarketData, selectTopUsdtPerpetuals } from '../src/market/top-universe.mjs';

const adapter = createRestMarketDataAdapter({ baseUrl: 'https://api-demo.bybit.com', category: 'linear', timeoutMs: 20_000 });
const rows = await adapter.listTickers();
const first = selectTopUsdtPerpetuals(rows, 10, { minTurnover24hUsd: 50_000_000 });
// Re-rank a second cycle from a fresh ticker read (the "2 refresh cycles").
await new Promise((resolve) => setTimeout(resolve, 2_000));
const second = selectTopUsdtPerpetuals(await adapter.listTickers(), 10, { minTurnover24hUsd: 50_000_000 });
const withSnapshots = createTopUniverseMarketData({ adapter, limit: 10, timeframes: ['15'], candleLimit: 5, minTurnover24hUsd: 50_000_000 });
const snapshots = await withSnapshots.getSnapshots();
process.stdout.write(`${JSON.stringify({
  cycle1: first,
  cycle2: second,
  stableAcrossRefresh: JSON.stringify(first) === JSON.stringify(second),
  snapshotSymbols: snapshots.map((snapshot) => snapshot.symbol),
  candlesFetched: snapshots.every((snapshot) => Array.isArray(snapshot.candles) && snapshot.candles.length > 0),
}, null, 2)}\n`);
