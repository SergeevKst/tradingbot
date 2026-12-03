/**
 * Small, pure indicator helpers for the Trader context (Stage B1).
 *
 * The AI Trader never receives a raw candle array: it receives a *summary*. These
 * functions produce that summary, and they are deliberately:
 *   - pure — no clock, no I/O, no module state, so the same candles always give
 *     the same numbers (and therefore the same `snapshot_id`);
 *   - closed — every function returns `null` rather than a default when there is
 *     not enough history, because an invented indicator value is worse than an
 *     absent one;
 *   - bounded — output is rounded to a fixed number of decimals so a snapshot
 *     stays small and byte-stable.
 *
 * Nothing here is a trading strategy and nothing here can place an order.
 *
 * @module ai/indicators
 */

/** Default EMA pair used for the trend label. */
export const DEFAULT_EMA_FAST = 12;
/** Default EMA slow period. */
export const DEFAULT_EMA_SLOW = 26;
/** Default RSI period. */
export const DEFAULT_RSI_PERIOD = 14;
/** Default ATR period. */
export const DEFAULT_ATR_PERIOD = 14;

/**
 * Round to a fixed number of decimals, mapping non-finite input to null.
 *
 * @param {unknown} value
 * @param {number} [digits]
 * @returns {number | null}
 */
export function round(value, digits = 8) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  // `-0` would serialize as `-0` and break byte-stability between platforms.
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function finiteOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Extract the close series from normalized candles, dropping malformed rows.
 *
 * @param {readonly object[]} candles
 * @returns {number[]}
 */
export function closeSeries(candles) {
  if (!Array.isArray(candles)) return [];
  /** @type {number[]} */
  const closes = [];
  for (const candle of candles) {
    const close = finiteOrNull(candle?.close);
    if (close === null) continue;
    closes.push(close);
  }
  return closes;
}

/**
 * Exponential moving average over a plain value series.
 *
 * Seeded with a simple average of the first `period` values, which is the
 * conventional choice and keeps the result deterministic.
 *
 * @param {readonly number[]} values
 * @param {number} period
 * @returns {number | null} null when there are fewer than `period` values
 */
export function computeEma(values, period) {
  if (!Array.isArray(values) || values.length === 0) return null;
  if (!Number.isSafeInteger(period) || period <= 0) return null;
  /** @type {number[]} */
  const usable = [];
  for (const value of values) {
    const number = finiteOrNull(value);
    if (number === null) continue;
    usable.push(number);
  }
  if (usable.length < period) return null;
  const multiplier = 2 / (period + 1);
  let ema = 0;
  for (let index = 0; index < period; index += 1) ema += usable[index];
  ema /= period;
  for (let index = period; index < usable.length; index += 1) {
    ema = (usable[index] - ema) * multiplier + ema;
  }
  return ema;
}

/**
 * Wilder's RSI.
 *
 * @param {readonly object[]} candles normalized candles, oldest first
 * @param {number} [period]
 * @returns {number | null} null when there are fewer than `period + 1` closes
 */
export function computeRsi(candles, period = DEFAULT_RSI_PERIOD) {
  const closes = closeSeries(candles);
  if (closes.length < period + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let index = 1; index <= period; index += 1) {
    const delta = closes[index] - closes[index - 1];
    if (delta >= 0) gain += delta;
    else loss -= delta;
  }
  let averageGain = gain / period;
  let averageLoss = loss / period;
  for (let index = period + 1; index < closes.length; index += 1) {
    const delta = closes[index] - closes[index - 1];
    const up = delta > 0 ? delta : 0;
    const down = delta < 0 ? -delta : 0;
    averageGain = (averageGain * (period - 1) + up) / period;
    averageLoss = (averageLoss * (period - 1) + down) / period;
  }
  if (averageLoss === 0) return averageGain === 0 ? 50 : 100;
  const relativeStrength = averageGain / averageLoss;
  return 100 - 100 / (1 + relativeStrength);
}

/**
 * Wilder's ATR from normalized candles.
 *
 * @param {readonly object[]} candles normalized candles, oldest first
 * @param {number} [period]
 * @returns {number | null}
 */
export function computeAtr(candles, period = DEFAULT_ATR_PERIOD) {
  if (!Array.isArray(candles) || candles.length < period + 1) return null;
  /** @type {number[]} */
  const trueRanges = [];
  for (let index = 1; index < candles.length; index += 1) {
    const high = finiteOrNull(candles[index]?.high);
    const low = finiteOrNull(candles[index]?.low);
    const previousClose = finiteOrNull(candles[index - 1]?.close);
    if (high === null || low === null || previousClose === null) return null;
    const range = high - low;
    const upGap = Math.abs(high - previousClose);
    const downGap = Math.abs(low - previousClose);
    trueRanges.push(Math.max(range, upGap, downGap));
  }
  if (trueRanges.length < period) return null;
  let atr = 0;
  for (let index = 0; index < period; index += 1) atr += trueRanges[index];
  atr /= period;
  for (let index = period; index < trueRanges.length; index += 1) {
    atr = (atr * (period - 1) + trueRanges[index]) / period;
  }
  return atr;
}

/**
 * Percentage change between two prices.
 *
 * @param {unknown} from
 * @param {unknown} to
 * @returns {number | null}
 */
export function computeChangePct(from, to) {
  const start = finiteOrNull(from);
  const end = finiteOrNull(to);
  if (start === null || end === null || start === 0) return null;
  return ((end - start) / start) * 100;
}

/**
 * Summarize one candle series into the bounded numeric block the model sees.
 *
 * The model never sees candles, only this. Every field may be `null`, and a
 * `null` is information: "not enough history", not "zero".
 *
 * @param {readonly object[]} candles normalized candles, oldest first
 * @param {{ emaFast?: number, emaSlow?: number, rsiPeriod?: number, atrPeriod?: number }} [options]
 * @returns {Readonly<object>}
 */
export function summarizeCandles(candles, options = {}) {
  const emaFastPeriod = options.emaFast ?? DEFAULT_EMA_FAST;
  const emaSlowPeriod = options.emaSlow ?? DEFAULT_EMA_SLOW;
  const rsiPeriod = options.rsiPeriod ?? DEFAULT_RSI_PERIOD;
  const atrPeriod = options.atrPeriod ?? DEFAULT_ATR_PERIOD;
  const rows = Array.isArray(candles) ? candles.filter((candle) => candle !== null && typeof candle === 'object') : [];
  const closes = closeSeries(rows);
  const last = closes.length > 0 ? closes[closes.length - 1] : null;
  const first = closes.length > 0 ? closes[0] : null;

  let high = null;
  let low = null;
  let volumeQuote = 0;
  for (const candle of rows) {
    const candleHigh = finiteOrNull(candle.high);
    const candleLow = finiteOrNull(candle.low);
    const turnover = finiteOrNull(candle.turnover);
    if (candleHigh !== null) high = high === null ? candleHigh : Math.max(high, candleHigh);
    if (candleLow !== null) low = low === null ? candleLow : Math.min(low, candleLow);
    if (turnover !== null) volumeQuote += turnover;
  }

  const atr = computeAtr(rows, atrPeriod);
  const emaFast = computeEma(closes, emaFastPeriod);
  const emaSlow = computeEma(closes, emaSlowPeriod);
  const rsi = computeRsi(rows, rsiPeriod);
  const changePct = computeChangePct(first, last);
  const rangePct = high !== null && low !== null && low > 0 ? ((high - low) / low) * 100 : null;

  /** @type {'UP' | 'DOWN' | 'FLAT' | null} */
  let trend = null;
  /** @type {number | null} */
  let emaTrendPct = null;
  if (emaFast !== null && emaSlow !== null && emaSlow !== 0) {
    emaTrendPct = ((emaFast - emaSlow) / emaSlow) * 100;
    if (emaTrendPct > 0.05) trend = 'UP';
    else if (emaTrendPct < -0.05) trend = 'DOWN';
    else trend = 'FLAT';
  }

  return Object.freeze({
    bars: rows.length,
    close: round(last, 8),
    change_pct: round(changePct, 4),
    high: round(high, 8),
    low: round(low, 8),
    range_pct: round(rangePct, 4),
    atr: round(atr, 8),
    atr_pct: atr !== null && last !== null && last > 0 ? round((atr / last) * 100, 4) : null,
    rsi_14: round(rsi, 2),
    ema_fast: round(emaFast, 8),
    ema_slow: round(emaSlow, 8),
    ema_trend_pct: round(emaTrendPct, 4),
    trend,
    volume_quote: round(volumeQuote, 2),
  });
}
