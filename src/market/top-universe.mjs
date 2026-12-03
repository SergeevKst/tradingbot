/**
 * Public, fail-closed TOP-USDT-perpetual market universe for the PAPER engine.
 * No credentials or private endpoints are used here.
 */
import { ConfigError } from '../config/config-error.mjs';

export const ENGINE_TIMEFRAMES = Object.freeze(['1', '3', '5', '15', '60', '240']);

function finitePositive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** Rank only tradeable USDT perpetuals by 24h quote turnover, deterministically.
 *
 * Demo-ops v1 (goal 2): a candidate must (a) be an USDT perp symbol, (b) carry a
 * positive finite 24h quote turnover, (c) clear the optional liquidity floor
 * `minTurnover24hUsd`, and (d) not be explicitly delisted — a `status` field
 * other than 'Trading' excludes the row. Rows without a status stay eligible
 * (older fixtures/partial payloads). Ties break by symbol, so the ranking is
 * stable across refresh cycles when turnover values are equal.
 */
export function selectTopUsdtPerpetuals(rows, limit = 10, options = {}) {
  if (!Array.isArray(rows) || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new ConfigError('top universe requires ticker rows and a positive limit');
  }
  const minTurnover = Number.isFinite(options.minTurnover24hUsd) && options.minTurnover24hUsd > 0 ? options.minTurnover24hUsd : null;
  return Object.freeze(rows
    .map((row) => ({
      symbol: typeof row?.symbol === 'string' ? row.symbol.trim().toUpperCase() : '',
      turnover: finitePositive(row?.turnover24h),
      status: typeof row?.status === 'string' ? row.status.trim() : null,
    }))
    .filter((row) => /^[A-Z0-9]{2,20}$/.test(row.symbol) && row.symbol.endsWith('USDT') && row.turnover !== null)
    .filter((row) => row.status === null || row.status === 'Trading')
    .filter((row) => minTurnover === null || row.turnover >= minTurnover)
    .sort((left, right) => right.turnover - left.turnover || left.symbol.localeCompare(right.symbol))
    .slice(0, limit)
    .map(({ symbol }) => symbol));
}

/**
 * Adapts public Bybit REST data into the engine's all-or-nothing snapshot port.
 * A cycle is rejected if even one selected symbol/timeframe is unavailable.
 */
export function createTopUniverseMarketData(options) {
  const adapter = options?.adapter;
  if (!adapter || typeof adapter.listTickers !== 'function' || typeof adapter.getSnapshot !== 'function') {
    throw new ConfigError('top universe requires a public adapter with listTickers() and getSnapshot()');
  }
  const limit = options.limit ?? 10;
  const timeframes = options.timeframes ?? ENGINE_TIMEFRAMES;
  const candleLimit = options.candleLimit ?? 200;
  const minTurnover24hUsd = Number.isFinite(options.minTurnover24hUsd) && options.minTurnover24hUsd > 0 ? options.minTurnover24hUsd : null;
  // Demo-ops v1 (goal 2): the re-ranking is refreshed at most every
  // universeRefreshMs (default 30 min). Between refreshes the SAME ordered
  // symbol set is reused, so ranking jitter cannot reshuffle the scanned
  // universe cycle-to-cycle. On a failed refresh the previous set survives
  // (fail toward the last-known universe, never toward an empty scan).
  const universeRefreshMs = Number.isSafeInteger(options.universeRefreshMs) && options.universeRefreshMs > 0 ? options.universeRefreshMs : null;
  const now = options.now ?? (() => Date.now());
  if (!Number.isSafeInteger(limit) || limit <= 0 || !Array.isArray(timeframes) || timeframes.length === 0) {
    throw new ConfigError('invalid top universe configuration');
  }
  let cachedSymbols = null;
  let cachedAt = 0;

  async function resolveSymbols() {
    const at = now();
    if (universeRefreshMs !== null && cachedSymbols !== null && at - cachedAt < universeRefreshMs) return cachedSymbols;
    let symbols;
    try {
      symbols = selectTopUsdtPerpetuals(await adapter.listTickers(), limit, { minTurnover24hUsd });
    } catch (error) {
      if (cachedSymbols !== null) return cachedSymbols;
      throw error;
    }
    if (symbols.length !== limit) {
      if (cachedSymbols !== null) return cachedSymbols;
      throw new ConfigError(`TOP-${limit} universe incomplete: only ${symbols.length} liquid USDT perpetuals`);
    }
    cachedSymbols = symbols;
    cachedAt = at;
    return symbols;
  }

  async function getSnapshots() {
    const symbols = await resolveSymbols();
    const snapshots = await Promise.all(symbols.map(async (symbol) => {
      const base = await adapter.getSnapshot(symbol, { includeCandles: false });
      const candleSets = await Promise.all(timeframes.map(async (interval) => [interval, await adapter.getCandles(symbol, interval, candleLimit)]));
      if (candleSets.some(([, candles]) => !Array.isArray(candles) || candles.length === 0)) {
        throw new ConfigError(`incomplete multi-timeframe data for ${symbol}`);
      }
      return Object.freeze({
        ...base,
        candlesByTimeframe: Object.freeze(Object.fromEntries(candleSets)),
        // The compact context currently consumes `candles`; preserve its expected
        // primary timeframe while retaining all fetched data for indicator users.
        candleTimeframe: String(timeframes[0]),
        candles: candleSets[0][1],
      });
    }));
    return Object.freeze(snapshots);
  }

  // Protection consumes only a current price, so it intentionally does not
  // depend on TOP-N membership or the multi-timeframe entry context.
  async function getSnapshot(symbol) {
    return adapter.getSnapshot(symbol, { includeCandles: false });
  }

  return Object.freeze({
    getSnapshots,
    getSnapshot,
    timeframes: Object.freeze([...timeframes]),
    limit,
    /** Current ranked symbol set (null before the first successful cycle). */
    universe: () => cachedSymbols,
  });
}
