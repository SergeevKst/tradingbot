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

/** Rank only tradeable USDT perpetuals by 24h quote turnover, deterministically. */
export function selectTopUsdtPerpetuals(rows, limit = 10) {
  if (!Array.isArray(rows) || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new ConfigError('top universe requires ticker rows and a positive limit');
  }
  return Object.freeze(rows
    .map((row) => ({
      symbol: typeof row?.symbol === 'string' ? row.symbol.trim().toUpperCase() : '',
      turnover: finitePositive(row?.turnover24h),
      status: row?.status ?? null,
    }))
    .filter((row) => /^[A-Z0-9]{2,20}$/.test(row.symbol) && row.symbol.endsWith('USDT') && row.turnover !== null)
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
  if (!Number.isSafeInteger(limit) || limit <= 0 || !Array.isArray(timeframes) || timeframes.length === 0) {
    throw new ConfigError('invalid top universe configuration');
  }

  async function getSnapshots() {
    const symbols = selectTopUsdtPerpetuals(await adapter.listTickers(), limit);
    if (symbols.length !== limit) throw new ConfigError(`TOP-${limit} universe incomplete: only ${symbols.length} liquid USDT perpetuals`);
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

  return Object.freeze({ getSnapshots, getSnapshot, timeframes: Object.freeze([...timeframes]), limit });
}
