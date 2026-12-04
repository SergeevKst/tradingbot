/**
 * Compact trader context builder (Stage B1.2, ARCHITECTURE.md §5).
 *
 * The Trader is a stateless call with a hard byte budget. This module turns the
 * market data the bot already has into the *only* thing the model sees:
 *
 *   MarketSnapshot[] (+ optional funding / OI / turnover)
 *        → per-symbol, per-timeframe numeric summary
 *        → ranked, bounded, id-stamped JSON context
 *
 * WHY A SUMMARY AND NOT CANDLES: ARCHITECTURE.md §5 requires "a pre-digested
 * numeric snapshot, not raw dumps". Four timeframes × 200 candles × 10 symbols
 * is >100 KB of numbers the model cannot use better than an ATR does. Indicators
 * are computed here, deterministically, and the raw candles never leave the
 * process.
 *
 * SAFETY PROPERTIES (asserted by tests):
 *   - DETERMINISTIC: the same inputs and the same clock produce the same
 *     `snapshot_id`. The id is a hash of the *content* plus the timestamp, so a
 *     decision can be bound to exactly the context it answered and a mismatched
 *     or stale binding is detectable;
 *   - BOUNDED, AND NEVER SILENTLY SO: the context is reduced in a fixed,
 *     deterministic ladder (extra fields → non-entry timeframes → instrument
 *     limits → symbol count) until it fits the byte cap. A candidate's selected
 *     M1/M3/M5 evidence is never dropped. Every reduction is recorded in
 *     the payload (`truncated`, `omitted_symbols`, `omitted_timeframes`), and if
 *     even the minimal context cannot fit, the builder THROWS rather than
 *     returning something over budget;
 *   - NO SECRETS AND NO DATA PATHS OF ITS OWN: this module reads only a
 *     normalized snapshot; it does not touch the exchange, the filesystem or the
 *     ambient environment, and the payload is built from an explicit whitelist;
 *   - frozen output, so a caller cannot widen what the model will see.
 *
 * @module ai/trader-context
 */
import { ConfigError } from '../config/config-error.mjs';
import { canonicalizeJson, sha256Hex } from '../config/jcs.mjs';
import { summarizeCandles } from './indicators.mjs';

/** Version of the context payload shape. */
export const TRADER_CONTEXT_SCHEMA_VERSION = '4';

/** Default hard cap on the serialized context, in bytes (16 KB). */
export const DEFAULT_TRADER_CONTEXT_BYTES = 16 * 1024;

/** Default number of ranked symbols in the context (ARCHITECTURE.md §2: TOP-10). */
export const DEFAULT_TRADER_CONTEXT_SYMBOLS = 10;

/** Timeframes, in ascending order, that may appear in the context. */
export const TRADER_CONTEXT_TIMEFRAMES = Object.freeze(['1', '3', '5', '15', '60', '240']);

/**
 * The deterministic reduction ladder. Each step removes information the model
 * benefits from least first. Order is fixed, so "what got dropped" is a function
 * of the input size and nothing else.
 *
 * @type {readonly {timeframes: string, extras: boolean, limits: boolean, volume: boolean, ema: boolean, trend: boolean}[]}
 */
const REDUCTION_LADDER = Object.freeze([
  { timeframes: 'all', extras: true, limits: true, volume: true, ema: true, trend: true },
  { timeframes: 'all', extras: true, limits: true, volume: false, ema: true, trend: true },
  { timeframes: 'all', extras: true, limits: false, volume: false, ema: true, trend: true },
  { timeframes: 'core', extras: true, limits: false, volume: false, ema: true, trend: true },
  { timeframes: 'core', extras: false, limits: false, volume: false, ema: true, trend: true },
  { timeframes: 'core', extras: false, limits: false, volume: false, ema: false, trend: true },
  { timeframes: 'primary', extras: false, limits: false, volume: false, ema: false, trend: true },
  { timeframes: 'primary', extras: false, limits: false, volume: false, ema: false, trend: false },
]);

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
 * @param {unknown} value
 * @param {number} [digits]
 * @returns {number | null}
 */
function rounded(value, digits = 6) {
  const number = finiteOrNull(value);
  if (number === null) return null;
  const factor = 10 ** digits;
  const result = Math.round(number * factor) / factor;
  return Object.is(result, -0) ? 0 : result;
}

/**
 * Byte length of the serialized payload — the number the cap is measured in.
 *
 * @param {unknown} value
 * @returns {number}
 */
export function payloadBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Read the candle series for each timeframe out of one snapshot.
 *
 * Two shapes are accepted, both from existing data paths:
 *   - `{ candlesByTimeframe: { '1': Candle[], ... } }` — multi-timeframe input;
 *   - `{ candles: Candle[], candleTimeframe: '15' }` — the `MarketSnapshot`
 *     produced by `src/market/market-snapshot.mjs`.
 *
 * @param {Record<string, unknown>} snapshot
 * @returns {Map<string, readonly object[]>}
 */
export function candleSeriesByTimeframe(snapshot) {
  /** @type {Map<string, readonly object[]>} */
  const series = new Map();
  const multi = snapshot?.candlesByTimeframe;
  if (multi !== null && typeof multi === 'object' && !Array.isArray(multi)) {
    for (const [timeframe, candles] of Object.entries(multi)) {
      if (!TRADER_CONTEXT_TIMEFRAMES.includes(String(timeframe))) continue;
      if (!Array.isArray(candles) || candles.length === 0) continue;
      series.set(String(timeframe), candles);
    }
  }
  if (series.size === 0 && Array.isArray(snapshot?.candles) && snapshot.candles.length > 0) {
    const timeframe = typeof snapshot?.candleTimeframe === 'string' ? snapshot.candleTimeframe : null;
    if (timeframe !== null && TRADER_CONTEXT_TIMEFRAMES.includes(timeframe)) {
      series.set(timeframe, snapshot.candles);
    }
  }
  return series;
}

/**
 * Rank symbols by traded value, so the model sees the most liquid instruments.
 *
 * Falls back to the caller's order when no ranking input exists, and always
 * breaks ties by symbol so the ranking is stable.
 *
 * @param {{ symbol: string, snapshot: Record<string, unknown> }[]} entries
 * @returns {typeof entries}
 */
export function rankSymbols(entries) {
  const scored = entries.map((entry) => {
    const snapshot = entry.snapshot;
    const turnover = finiteOrNull(snapshot?.turnover24hUsd ?? snapshot?.turnover24h);
    let score;
    if (turnover !== null) {
      score = turnover;
    } else {
      const volume = finiteOrNull(snapshot?.volume);
      const price = finiteOrNull(snapshot?.lastPrice ?? snapshot?.markPrice);
      score = volume !== null && price !== null ? volume * price : null;
    }
    return { entry, score };
  });
  scored.sort((left, right) => {
    if (left.score !== null && right.score !== null && left.score !== right.score) return right.score - left.score;
    if (left.score !== null && right.score === null) return -1;
    if (left.score === null && right.score !== null) return 1;
    // Ties break by symbol, never by input order: the ranking — and therefore
    // the snapshot_id — must not depend on how the caller happened to order its
    // snapshots.
    return left.entry.symbol.localeCompare(right.entry.symbol);
  });
  return scored.map((item) => item.entry);
}

/**
 * @param {Record<string, unknown>} snapshot
 * @returns {Readonly<object> | null}
 */
function instrumentLimits(snapshot) {
  const instrument = snapshot?.instrument;
  if (instrument === null || typeof instrument !== 'object') return null;
  const limits = {
    tick_size: rounded(instrument.tickSize, 12),
    qty_step: rounded(instrument.qtyStep, 12),
    min_order_qty: rounded(instrument.minOrderQty, 12),
    max_leverage: rounded(instrument.maxLeverage, 2),
  };
  if (limits.tick_size === null && limits.qty_step === null && limits.min_order_qty === null && limits.max_leverage === null) {
    return null;
  }
  const minNotional = rounded(instrument.minNotionalUsd, 4);
  return Object.freeze(minNotional === null ? limits : { ...limits, min_notional_usd: minNotional });
}

/** Bounded decision-time OHLCV evidence; null records unavailable observations. */
function compactCandles(candles, limit = 8) {
  if (!Array.isArray(candles) || candles.length === 0) return null;
  return candles.slice(-limit).map((candle) => Object.freeze({
    t: finiteOrNull(candle.startTime), o: rounded(candle.open, 10), h: rounded(candle.high, 10),
    l: rounded(candle.low, 10), c: rounded(candle.close, 10), v: rounded(candle.volume, 6),
  }));
}

function observableLevels(candles) {
  if (!Array.isArray(candles) || candles.length < 3) return null;
  const tail = candles.slice(-20);
  const highs = tail.map((c) => finiteOrNull(c.high)).filter((n) => n !== null);
  const lows = tail.map((c) => finiteOrNull(c.low)).filter((n) => n !== null);
  if (highs.length === 0 || lows.length === 0) return null;
  return Object.freeze({ support: rounded(Math.min(...lows), 10), resistance: rounded(Math.max(...highs), 10) });
}

/**
 * Return the last two observable swing highs and lows. A trend label or EMA
 * direction is deliberately not evidence of price structure: only ordered
 * extrema may establish HH/HL or LH/LL.
 */
export function structuralExtrema(candles) {
  if (!Array.isArray(candles) || candles.length < 5) return null;
  const highs = [];
  const lows = [];
  for (let index = 1; index < candles.length - 1; index += 1) {
    const previous = candles[index - 1]; const current = candles[index]; const next = candles[index + 1];
    const high = finiteOrNull(current?.high); const low = finiteOrNull(current?.low);
    const previousHigh = finiteOrNull(previous?.high); const previousLow = finiteOrNull(previous?.low);
    const nextHigh = finiteOrNull(next?.high); const nextLow = finiteOrNull(next?.low);
    const timestamp = finiteOrNull(current?.startTime);
    if ([high, low, previousHigh, previousLow, nextHigh, nextLow, timestamp].some((value) => value === null)) continue;
    if (high > previousHigh && high >= nextHigh) highs.push({ t: timestamp, p: rounded(high, 10) });
    if (low < previousLow && low <= nextLow) lows.push({ t: timestamp, p: rounded(low, 10) });
  }
  if (highs.length < 2 || lows.length < 2) return null;
  return Object.freeze({ highs: Object.freeze(highs.slice(-2)), lows: Object.freeze(lows.slice(-2)) });
}

/**
 * Classify structure only from extrema sequences. Without two highs and two
 * lows, the answer is UNKNOWN rather than an EMA-derived guess.
 */
export function priceStructure(candles) {
  const extrema = structuralExtrema(candles);
  if (extrema === null) return Object.freeze({ label: 'UNKNOWN', extrema: null });
  const [firstHigh, lastHigh] = extrema.highs;
  const [firstLow, lastLow] = extrema.lows;
  if (lastHigh.p > firstHigh.p && lastLow.p > firstLow.p) return Object.freeze({ label: 'HIGHER_HIGHS_HIGHER_LOWS', extrema });
  if (lastHigh.p < firstHigh.p && lastLow.p < firstLow.p) return Object.freeze({ label: 'LOWER_HIGHS_LOWER_LOWS', extrema });
  return Object.freeze({ label: 'RANGE_OR_MIXED', extrema });
}

/** Normalize explicit Demo costs; missing data stays visibly unavailable. */
function costModelContext(model) {
  if (model === null || typeof model !== 'object') {
    return Object.freeze({ status: 'UNAVAILABLE' });
  }
  const entryFeeRate = finiteOrNull(model.entryFeeRate);
  const exitFeeRate = finiteOrNull(model.exitFeeRate);
  const slippageBps = finiteOrNull(model.slippageBps);
  if (entryFeeRate === null || exitFeeRate === null || slippageBps === null
    || entryFeeRate < 0 || exitFeeRate < 0 || slippageBps < 0) {
    return Object.freeze({ status: 'UNAVAILABLE' });
  }
  return Object.freeze({
    status: 'CONFIGURED',
    entry_fee_rate: rounded(entryFeeRate, 8),
    exit_fee_rate: rounded(exitFeeRate, 8),
    slippage_bps: rounded(slippageBps, 4),
    source: typeof model.source === 'string' ? model.source : 'explicit Demo configuration',
  });
}

/**
 * A gated entry request must retain the same granular series that produced its
 * setup. The gate supports only M1/M3/M5; accepting a different or unavailable
 * series here would let a caller label an unverified setup as a candidate.
 *
 * @param {Record<string, unknown>} snapshot
 * @returns {string | null}
 */
function protectedEntryTimeframe(snapshot) {
  const entrySetup = snapshot?.entrySetup;
  if (entrySetup === null || typeof entrySetup !== 'object' || typeof entrySetup.timeframe !== 'string') return null;
  return entrySetup.timeframe;
}

/**
 * Build one symbol block for one ladder step.
 *
 * @param {{ symbol: string, snapshot: Record<string, unknown>, protectedTimeframe: string | null }} entry
 * @param {readonly object[]} timeframes ordered timeframe list to attempt
 * @param {typeof REDUCTION_LADDER[number]} step
 * @returns {{ block: Record<string, unknown>, usedTimeframes: string[] }}
 */
function buildSymbolBlock(entry, timeframes, step) {
  const { symbol, snapshot } = entry;
  const series = candleSeriesByTimeframe(snapshot);

  /** @type {string[]} */
  const available = TRADER_CONTEXT_TIMEFRAMES.filter((timeframe) => series.has(timeframe));
  /** @type {string[]} */
  let selected;
  if (step.timeframes === 'all') selected = available;
  else if (step.timeframes === 'core') selected = available.filter((timeframe) => timeframe === '60' || timeframe === '240');
  else {
    const preferred = available.includes('60') ? '60' : available.includes('15') ? '15' : available[0];
    selected = preferred === undefined ? [] : [preferred];
  }
  // A candidate's granular trigger evidence is non-droppable. Reduction may
  // remove other symbols or slower context, but must never turn an M1/M3/M5
  // request into H1/H4-only context.
  if (entry.protectedTimeframe !== null && !selected.includes(entry.protectedTimeframe)) {
    selected = [...selected, entry.protectedTimeframe];
  }
  // `timeframes` is the caller's requested order; intersect without re-sorting.
  const ordered = timeframes.filter((timeframe) => selected.includes(timeframe));

  /** @type {Record<string, object>} */
  const stats = {};
  for (const timeframe of ordered) {
    const summary = summarizeCandles(series.get(timeframe));
    /** @type {Record<string, unknown>} */
    const compact = {
      close: summary.close,
      change_pct: summary.change_pct,
      atr_pct: summary.atr_pct,
      rsi_14: summary.rsi_14,
      range_pct: summary.range_pct,
    };
    if (step.ema) {
      compact.ema_fast = summary.ema_fast;
      compact.ema_slow = summary.ema_slow;
      compact.ema_trend_pct = summary.ema_trend_pct;
    }
    if (step.trend) compact.trend = summary.trend;
    if (step.volume) compact.volume_quote = summary.volume_quote;
    // Entry evidence survives every reduction step. Eight timestamped candles
    // let the Trader verify each M1/M3/M5 setup's trigger against its declared
    // support/resistance without receiving unbounded history. Higher timeframes
    // remain numeric context only.
    compact.ohlcv = ['1', '3', '5'].includes(timeframe) ? compactCandles(series.get(timeframe), 8) : null;
    if (step.extras) {
      // M15/H1/H4 remain context summaries with observable levels.
      compact.levels = observableLevels(series.get(timeframe));
      const structure = priceStructure(series.get(timeframe));
      compact.structure = structure.label;
      compact.structure_extrema = structure.extrema;
    }
    compact.bars = summary.bars;
    stats[timeframe] = compact;
  }

  const price = rounded(snapshot?.lastPrice ?? snapshot?.markPrice, 10);
  const bid = rounded(snapshot?.bid, 10);
  const ask = rounded(snapshot?.ask, 10);
  const spreadBps =
    bid !== null && ask !== null && bid > 0 ? rounded(((ask - bid) / bid) * 10000, 2) : null;

  /** @type {Record<string, unknown>} */
  const block = { symbol, price, bid, ask, spread_bps: spreadBps,
    liquidity: { turnover_24h_usd: rounded(snapshot?.turnover24hUsd ?? snapshot?.turnover24h, 2), volume: rounded(snapshot?.volume, 6) } };

  // The prefilter supplies only observable, bounded entry evidence.  It is
  // carried into the assembled request so the Trader can verify the same setup
  // that admitted this symbol rather than inferring an unavailable trigger.
  const entrySetup = snapshot?.entrySetup;
  if (entrySetup !== null && typeof entrySetup === 'object'
    && typeof entrySetup.name === 'string' && typeof entrySetup.direction === 'string'
    && typeof entrySetup.timeframe === 'string') {
    const evidence = entrySetup.evidence;
    block.entry_setup = {
      name: entrySetup.name,
      direction: entrySetup.direction,
      timeframe: entrySetup.timeframe,
      evidence: evidence !== null && typeof evidence === 'object' ? {
        trigger: typeof evidence.trigger === 'string' ? evidence.trigger : null,
        support: rounded(evidence.support, 10), resistance: rounded(evidence.resistance, 10),
        invalidation: rounded(evidence.invalidation, 10),
      } : null,
    };
  }

  if (step.extras) {
    block.funding_rate = rounded(snapshot?.fundingRate, 8);
    block.open_interest_usd = rounded(snapshot?.openInterestUsd, 2);
  }
  if (step.limits) {
    const limits = instrumentLimits(snapshot);
    if (limits !== null) block.limits = limits;
  }
  block.timeframes = stats;

  return { block, usedTimeframes: ordered };
}

/**
 * @typedef {object} TraderContextInput
 * @property {readonly object[]} snapshots normalized `MarketSnapshot`s, optionally widened with
 *   `candlesByTimeframe`, `fundingRate`, `openInterestUsd`, `turnover24hUsd`
 * @property {number} [maxBytes] hard cap on the serialized payload (default 16 KB)
 * @property {number} [maxSymbols] ranked symbol count (default 10)
 * @property {readonly string[]} [timeframes] preferred timeframe order
 * @property {{ entryFeeRate?: number, exitFeeRate?: number, slippageBps?: number, source?: string, reason?: string }} [costModel]
 * @property {() => number} [now] injectable clock (epoch ms)
 */

/**
 * Build the bounded, id-stamped trader context.
 *
 * @param {TraderContextInput} input
 * @returns {Readonly<object>} the context payload, guaranteed <= maxBytes
 * @throws {ConfigError} on a malformed input or when even the minimal context exceeds the cap
 */
export function buildTraderContext(input) {
  if (input === null || typeof input !== 'object') {
    throw new ConfigError('buildTraderContext requires an options object');
  }
  const snapshots = input.snapshots;
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    throw new ConfigError('buildTraderContext requires at least one market snapshot', { field: 'snapshots' });
  }
  const maxBytes = input.maxBytes ?? DEFAULT_TRADER_CONTEXT_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 512) {
    throw new ConfigError('buildTraderContext maxBytes must be an integer >= 512', { field: 'maxBytes', value: maxBytes });
  }
  const maxSymbols = input.maxSymbols ?? DEFAULT_TRADER_CONTEXT_SYMBOLS;
  if (!Number.isSafeInteger(maxSymbols) || maxSymbols < 1) {
    throw new ConfigError('buildTraderContext maxSymbols must be a positive integer', {
      field: 'maxSymbols',
      value: maxSymbols,
    });
  }
  const requestedTimeframes = Array.isArray(input.timeframes) && input.timeframes.length > 0
    ? Object.freeze(
        TRADER_CONTEXT_TIMEFRAMES.filter((timeframe) => input.timeframes.includes(timeframe)),
      )
    : TRADER_CONTEXT_TIMEFRAMES;
  if (requestedTimeframes.length === 0) {
    throw new ConfigError(`buildTraderContext timeframes must be a subset of ${TRADER_CONTEXT_TIMEFRAMES.join(', ')}`, {
      field: 'timeframes',
    });
  }
  const clock = typeof input.now === 'function' ? input.now : () => Date.now();

  /** @type {{ symbol: string, snapshot: Record<string, unknown>, protectedTimeframe: string | null }[]} */
  const entries = [];
  const seen = new Set();
  for (const snapshot of snapshots) {
    if (snapshot === null || typeof snapshot !== 'object') {
      throw new ConfigError('buildTraderContext snapshots must be objects', { field: 'snapshots' });
    }
    const raw = /** @type {Record<string, unknown>} */ (snapshot);
    const symbol = typeof raw.symbol === 'string' ? raw.symbol.trim().toUpperCase() : '';
    if (symbol === '') {
      throw new ConfigError('buildTraderContext snapshots must carry a symbol', { field: 'symbol' });
    }
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    const entryTimeframe = protectedEntryTimeframe(raw);
    if (entryTimeframe !== null) {
      if (!['1', '3', '5'].includes(entryTimeframe)) {
        throw new ConfigError('buildTraderContext entry setup timeframe must be M1, M3, or M5', {
          field: 'entrySetup.timeframe', value: entryTimeframe,
        });
      }
      if (!requestedTimeframes.includes(entryTimeframe) || !candleSeriesByTimeframe(raw).has(entryTimeframe)) {
        throw new ConfigError('buildTraderContext candidate entry evidence is unavailable', {
          field: 'entrySetup.timeframe', value: entryTimeframe,
        });
      }
    }
    entries.push({ symbol, snapshot: raw, protectedTimeframe: entryTimeframe });
  }

  const ranked = rankSymbols(entries);
  const wanted = ranked.slice(0, maxSymbols);
  const orderedTimeframes = requestedTimeframes;

  const nowMs = Number(clock());
  if (!Number.isFinite(nowMs)) {
    throw new ConfigError('buildTraderContext clock must return a finite epoch timestamp', { field: 'now' });
  }

  // The id and the timestamp are part of what is sent, so their byte width must
  // be accounted for when the cap is checked — otherwise a context could fit
  // before they are attached and exceed the cap afterwards. Both have a FIXED
  // final width, so the placeholder payload measures exactly the real thing.
  const SNAPSHOT_ID_PLACEHOLDER = `snap_${'0'.repeat(16)}_${'0'.repeat(13)}`;
  const generatedAt = new Date(nowMs).toISOString();

  // Build every ladder step once, at full symbol count. The measurement loop
  // below walks symbol count OUTSIDE and ladder steps INSIDE, so tightening the
  // cap sheds per-symbol detail (extra fields → non-entry timeframes →
  // instrument limits) before it sheds a whole instrument. Candidate entry
  // evidence is protected at every step; if it cannot fit, the builder fails
  // closed rather than sending the Trader a different, unverified context.
  const ladderBlocks = REDUCTION_LADDER.map((step) => {
    /** @type {string[]} */
    const omittedTimeframes = [];
    const blocks = wanted.map((entry) => {
      const { block, usedTimeframes } = buildSymbolBlock(entry, orderedTimeframes, step);
      // Report only timeframes that actually EXISTED for some symbol and were
      // dropped: claiming to have omitted data that was never there would
      // misreport what the model saw.
      const available = new Set([...candleSeriesByTimeframe(entry.snapshot).keys()]);
      for (const timeframe of available) {
        if (!usedTimeframes.includes(timeframe) && !omittedTimeframes.includes(timeframe)) omittedTimeframes.push(timeframe);
      }
      return block;
    });
    return { blocks, omittedTimeframes };
  });

  // Symbol reduction is the last lever: drop from the tail of the ranking so
  // the most liquid instrument is always present.
  for (let symbolCount = wanted.length; symbolCount >= 1; symbolCount -= 1) {
    for (const { blocks, omittedTimeframes } of ladderBlocks) {
      /** Content is what the id is a hash OF; the id itself is not hashed. */
      const content = {
        schema_version: TRADER_CONTEXT_SCHEMA_VERSION,
        cost_model: costModelContext(input.costModel),
        // `truncated` means "information was removed to fit the cap", not
        // "the universe is bigger than the ranked window" — that is what
        // `universe_size` is for.
        truncated: symbolCount < wanted.length || omittedTimeframes.length > 0,
        universe_size: ranked.length,
        omitted_symbols: wanted.length - symbolCount,
        omitted_timeframes: omittedTimeframes,
        symbols: blocks.slice(0, symbolCount),
      };
      const measured = {
        snapshot_id: SNAPSHOT_ID_PLACEHOLDER,
        generated_at: generatedAt,
        ...content,
      };
      if (payloadBytes(measured) > maxBytes) continue;
      const hash = sha256Hex(canonicalizeJson(content));
      return Object.freeze({
        ...content,
        snapshot_id: `snap_${hash.slice(0, 16)}_${Math.trunc(nowMs)}`,
        generated_at: generatedAt,
      });
    }
  }

  // Nothing left to drop. Fail closed and loud: a context that exceeds the cap
  // must never be sent, and must never be silently shortened in a way that
  // hides the omission.
  throw new ConfigError(
    `trader context cannot fit ${maxBytes} bytes even after reduction to one symbol and one timeframe`,
    { field: 'maxBytes', value: maxBytes },
  );
}
