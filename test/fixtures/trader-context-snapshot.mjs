/**
 * Market fixtures for the AI Trader tests (Stage B1).
 *
 * Everything here is generated, offline and deterministic — no network, no
 * clock, no exchange. The shapes are the REAL ones the bot already handles: a
 * Bybit kline row (`[start, open, high, low, close, volume, turnover]`), the
 * instrument metadata normalizer, and `createMarketSnapshot` for the assembly.
 * That way the context builder is exercised against the same data path
 * production uses, not a special test shape.
 */
import { normalizeBybitKlines } from '../../src/normalizers/bybit-kline.mjs';
import { createMarketSnapshot } from '../../src/market/market-snapshot.mjs';

/** Fixed epoch for every generated series: 2026-01-01T00:00:00Z. */
export const SERIES_START_MS = 1_767_225_600_000;

/** Interval length in milliseconds, for the intervals the fixtures use. */
const INTERVAL_MS = Object.freeze({ '5': 300_000, '15': 900_000, '60': 3_600_000, '240': 14_400_000 });

/**
 * A realistic instrument record (plausible values, not a claim about Bybit).
 *
 * @param {string} symbol
 * @param {{ tickSize?: number, qtyStep?: number, maxLeverage?: number }} [overrides]
 */
export function instrument(symbol, overrides = {}) {
  return Object.freeze({
    symbol,
    status: 'Trading',
    baseCoin: symbol.replace(/USDT$/, ''),
    quoteCoin: 'USDT',
    settleCoin: 'USDT',
    tickSize: overrides.tickSize ?? 0.1,
    qtyStep: overrides.qtyStep ?? 0.001,
    minOrderQty: 0.001,
    maxOrderQty: 1500,
    maxLeverage: overrides.maxLeverage ?? 100,
    minNotionalUsd: 5,
  });
}

/**
 * Price formatting that keeps small instruments meaningful: Bybit sends prices
 * as strings with per-instrument precision, so a fixture must not round DOGE to
 * two decimals and collapse the whole series into one value.
 *
 * @param {number} price
 * @returns {string}
 */
function priceText(price) {
  const digits = price >= 100 ? 2 : price >= 1 ? 4 : 6;
  return price.toFixed(digits);
}

/**
 * Deterministic OHLCV rows with a trend, a cycle and a volatility profile.
 *
 * @param {{ basePrice: number, bars?: number, interval: string, driftPct?: number, amplitudePct?: number, phase?: number }} input
 * @returns {string[][]} Bybit-shaped positional rows, oldest first
 */
export function klineRows(input) {
  const bars = input.bars ?? 120;
  const intervalMs = INTERVAL_MS[input.interval] ?? 900_000;
  const driftPct = input.driftPct ?? 0.02;
  const amplitudePct = input.amplitudePct ?? 0.012;
  const phase = input.phase ?? 0;
  const closeAt = (index) =>
    input.basePrice * (1 + (driftPct * index) / 100 + Math.sin((index + phase) / 7) * amplitudePct);
  /** @type {string[][]} */
  const rows = [];
  for (let index = 0; index < bars; index += 1) {
    const start = SERIES_START_MS + index * intervalMs;
    const close = closeAt(index);
    const open = closeAt(Math.max(0, index - 1));
    const high = Math.max(open, close) * 1.002;
    const low = Math.min(open, close) * 0.998;
    const volume = 120 + ((index * 37) % 90);
    rows.push([
      String(start),
      priceText(open),
      priceText(high),
      priceText(low),
      priceText(close),
      volume.toFixed(3),
      (volume * close).toFixed(2),
    ]);
  }
  return rows;
}

/**
 * Build one normalized snapshot, as the market-data path would.
 *
 * @param {{
 *   symbol: string,
 *   price: number,
 *   timeframe?: string,
 *   bars?: number,
 *   fundingRate?: number,
 *   openInterestUsd?: number,
 *   turnover24hUsd?: number,
 *   volume?: number,
 *   driftPct?: number,
 *   phase?: number,
 * }} input
 */
export function snapshotFor(input) {
  const timeframe = input.timeframe ?? '15';
  const rows = klineRows({
    basePrice: input.price,
    bars: input.bars ?? 120,
    interval: timeframe,
    driftPct: input.driftPct,
    phase: input.phase,
  });
  const candles = normalizeBybitKlines(rows, { interval: timeframe });
  return createMarketSnapshot({
    symbol: input.symbol,
    timestamp: new Date(SERIES_START_MS + (input.bars ?? 120) * (INTERVAL_MS[timeframe] ?? 900_000)).toISOString(),
    lastPrice: Number(rows[rows.length - 1][4]),
    markPrice: Number(rows[rows.length - 1][4]),
    bid: Number(rows[rows.length - 1][4]) - 0.05,
    ask: Number(rows[rows.length - 1][4]) + 0.05,
    volume: input.volume ?? 5000,
    candleTimeframe: timeframe,
    candles,
    instrument: instrument(input.symbol),
  });
}

/**
 * A multi-timeframe snapshot: `candlesByTimeframe` is the widened shape the
 * context builder prefers (M1–H4 per ARCHITECTURE.md §2).
 *
 * @param {{ symbol: string, price: number, fundingRate?: number, openInterestUsd?: number, turnover24hUsd?: number, bars?: number, driftPct?: number, phase?: number }} input
 */
export function multiTimeframeSnapshot(input) {
  const base = snapshotFor({ ...input, timeframe: '15', bars: input.bars ?? 120 });
  /** @type {Record<string, readonly object[]>} */
  const candlesByTimeframe = {};
  const timeframes = ['5', '15', '60', '240'];
  timeframes.forEach((timeframe, index) => {
    candlesByTimeframe[timeframe] = normalizeBybitKlines(
      klineRows({
        basePrice: input.price,
        bars: timeframe === '240' ? 40 : input.bars ?? 120,
        interval: timeframe,
        // A different phase and drift per timeframe, so the per-timeframe
        // summary is genuinely different rather than four copies of one series.
        driftPct: (input.driftPct ?? 0.02) * (index + 1),
        amplitudePct: 0.008 + index * 0.004,
        phase: index * 5,
      }),
      { interval: timeframe },
    );
  });
  return Object.freeze({
    ...base,
    candlesByTimeframe: Object.freeze(candlesByTimeframe),
    fundingRate: input.fundingRate ?? 0.0001,
    openInterestUsd: input.openInterestUsd ?? 1_200_000_000,
    turnover24hUsd: input.turnover24hUsd,
  });
}

/**
 * A TOP-10 style universe with descending liquidity.
 *
 * @returns {readonly object[]}
 */
export function topUniverse() {
  return Object.freeze([
    multiTimeframeSnapshot({ symbol: 'BTCUSDT', price: 86000, turnover24hUsd: 9_000_000_000, fundingRate: 0.00012 }),
    multiTimeframeSnapshot({ symbol: 'ETHUSDT', price: 3200, turnover24hUsd: 5_000_000_000, fundingRate: 0.00008 }),
    multiTimeframeSnapshot({ symbol: 'SOLUSDT', price: 180, turnover24hUsd: 2_000_000_000, fundingRate: -0.00003 }),
    multiTimeframeSnapshot({ symbol: 'XRPUSDT', price: 2.4, turnover24hUsd: 1_400_000_000, fundingRate: 0.00005 }),
    multiTimeframeSnapshot({ symbol: 'DOGEUSDT', price: 0.38, turnover24hUsd: 900_000_000, fundingRate: 0.0002 }),
    multiTimeframeSnapshot({ symbol: 'ADAUSDT', price: 1.1, turnover24hUsd: 600_000_000, fundingRate: 0.00001 }),
    multiTimeframeSnapshot({ symbol: 'AVAXUSDT', price: 42, turnover24hUsd: 400_000_000, fundingRate: 0.00004 }),
    multiTimeframeSnapshot({ symbol: 'LINKUSDT', price: 24, turnover24hUsd: 300_000_000, fundingRate: 0.00002 }),
    multiTimeframeSnapshot({ symbol: 'SUIUSDT', price: 4.2, turnover24hUsd: 200_000_000, fundingRate: 0.00006 }),
    multiTimeframeSnapshot({ symbol: 'APTUSDT', price: 9.5, turnover24hUsd: 100_000_000, fundingRate: 0.00003 }),
    multiTimeframeSnapshot({ symbol: 'TIAUSDT', price: 6.4, turnover24hUsd: 50_000_000, fundingRate: 0.00007 }),
    multiTimeframeSnapshot({ symbol: 'SEIUSDT', price: 0.55, turnover24hUsd: 25_000_000, fundingRate: 0.00009 }),
  ]);
}
