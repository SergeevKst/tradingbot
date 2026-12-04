/**
 * Event-driven AI gating (Demo-ops v1, goals 3-5): the deterministic stages that
 * decide whether a Trader call is warranted at all.
 *
 * Three pure gates run BEFORE any model is reached:
 *
 *   1. PRE-SCREEN — a momentum/breakout, spread, liquidity and funding test
 *      computed from the candles and ticker data the loop already fetched.
 *      No AI, no clock dependency, no I/O. A snapshot that fails it can never
 *      trigger an entry-analysis call.
 *   2. FINGERPRINT — a compact bucketed digest of the market state per symbol.
 *      "Negligibly changed" is defined explicitly: every field is bucketed
 *      before hashing, so sub-bucket drift (the noise between two adjacent
 *      60s polls) produces the SAME fingerprint and therefore a deterministic
 *      skip. Only a bucket crossing changes the fingerprint.
 *   3. SERVICE DELTA — the mirror gate for an OPEN position: the position is
 *      re-analysed only when its material state (risk multiple R, distance to
 *      SL/TP in ATR units) crosses a bucket boundary, not on every tick.
 *
 * Fingerprint STATE lives in one small JSON file (`data/paper/
 * ai-fingerprints.json` by default), written through the storage layer only.
 * Losing or deleting the file is safe: the next evaluation sees no prior state,
 * treats it as a change (fail toward analysis, never toward silence), and
 * rewrites it. A corrupt file is treated the same way.
 *
 * Nothing in this module can place, modify or close an order; it only answers
 * "is a model call justified?", and every SKIP it produces is journaled by the
 * engine with an explicit reason code.
 *
 * @module ai/market-gate
 */
import { ConfigError } from '../config/config-error.mjs';
import { canonicalizeJson, sha256Hex } from '../config/jcs.mjs';
import { readJson, writeJsonAtomic } from '../state/jsonl-file.mjs';
import { summarizeCandles } from './indicators.mjs';
import { candleSeriesByTimeframe } from './trader-context.mjs';

/** Bump when the bucket scheme changes so old fingerprints never compare equal. */
export const GATE_SCHEMA_VERSION = 'demo-ops-gate-v2';

/** Only these granular series may trigger an entry; slower series are context. */
export const ENTRY_TIMEFRAMES = Object.freeze(['1', '3', '5']);

/** Skip reason codes journaled by the engine. */
export const AI_SKIP = Object.freeze({
  UNCHANGED: 'AI_SKIP_UNCHANGED',
  NO_SETUP: 'AI_SKIP_NO_SETUP',
  PAUSED: 'AI_SKIP_PAUSED',
  COOLDOWN: 'AI_SKIP_COOLDOWN',
});

function finite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Round into fixed buckets; the bucket step IS the negligibility definition. */
function bucket(value, step) {
  const number = finite(value);
  if (number === null) return null;
  return Math.round(number / step) * step;
}

/**
 * RELATIVE bucket on a logarithmic grid: two values share a bucket exactly
 * when they differ by less than ~`ratio` multiplicatively, independent of
 * magnitude. (A linear "5% of the value itself" grid is degenerate — the step
 * moves with the value, so nothing is ever quantized.) Used for price and
 * 24h turnover, which span orders of magnitude across the TOP-N universe.
 */
function relBucket(value, ratio) {
  const number = finite(value);
  if (number === null) return null;
  if (number === 0) return 0;
  const sign = number > 0 ? 1 : -1;
  return sign * Math.round(Math.log(Math.abs(number)) / Math.log(1 + ratio));
}

/**
 * Deterministic compact metrics for one snapshot, derived from the SAME
 * indicator code the Trader context uses (primary timeframe 15 → the longest
 * available). Returns null fields rather than invented values.
 */
export function gateMetrics(snapshot, primaryTimeframe = '15') {
  const series = candleSeriesByTimeframe(/** @type {Record<string, unknown>} */ (snapshot ?? {}));
  // This default is retained for context/service metrics. Entry detection always
  // passes an explicit M1/M3/M5 timeframe and never promotes M15/H1/H4.
  const tf = primaryTimeframe !== null && series.has(primaryTimeframe) ? primaryTimeframe : null;
  const candles = tf === null ? [] : series.get(tf) ?? [];
  const summary = summarizeCandles(candles);
  const price = finite(snapshot?.markPrice) ?? finite(snapshot?.lastPrice);
  const bid = finite(snapshot?.bid);
  const ask = finite(snapshot?.ask);
  const spreadBps = bid !== null && ask !== null && bid > 0 ? ((ask - bid) / bid) * 10_000 : null;
  const turnover = finite(snapshot?.turnover24hUsd ?? snapshot?.turnover24h)
    ?? ((finite(snapshot?.volume) !== null && price !== null) ? finite(snapshot.volume) * price : null);
  // Where the close sits inside the observed range: 1 = range high, 0 = low.
  let rangePosition = null;
  if (candles.length > 0) {
    let high = -Infinity;
    let low = Infinity;
    for (const candle of candles) {
      const c = finite(candle?.close);
      if (c === null) continue;
      const h = finite(candle.high) ?? c;
      const l = finite(candle.low) ?? c;
      if (h > high) high = h;
      if (l < low) low = l;
    }
    const close = summary.close;
    if (Number.isFinite(high) && Number.isFinite(low) && high > low && close !== null) {
      rangePosition = (close - low) / (high - low);
    }
  }
  return Object.freeze({
    timeframe: tf,
    price,
    spreadBps,
    turnover,
    fundingRate: finite(snapshot?.fundingRate),
    close: summary.close,
    changePct: summary.change_pct,
    atrPct: summary.atr_pct,
    rsi: summary.rsi_14,
    emaTrendPct: summary.ema_trend_pct,
    trend: summary.trend,
    rangePosition,
    bars: summary.bars,
  });
}

/**
 * Gate 1 — deterministic pre-screen. A candidate exists only when a directional
 * setup and the liquidity/funding sanity checks all hold:
 *
 *   LONG  = trend UP, |ema_trend_pct| >= minTrendPct, close in the top
 *           breakoutZonePct of the observed range (breakout side),
 *   SHORT = mirrored on the breakdown side,
 *   both = spread <= maxSpreadBps, |fundingRate| <= maxFundingAbs,
 *          turnover >= minTurnoverUsd, enough candles to trust the summary.
 *
 * @param {object} snapshot market snapshot (with candles)
 * @param {object} [limits]
 * @returns {{ candidate: boolean, direction: 'LONG'|'SHORT'|null, reasons: readonly string[] }}
 */
export function prescreenSnapshot(snapshot, limits = {}) {
  const maxSpreadBps = finite(limits.maxSpreadBps) ?? 25;
  const maxFundingAbs = finite(limits.maxFundingAbs) ?? 0.00075;
  const minTurnoverUsd = finite(limits.minTurnoverUsd) ?? 0;
  const minBars = Number.isSafeInteger(limits.minBars) && limits.minBars > 0 ? limits.minBars : 30;
  const setup = detectPotentialSetup(snapshot, limits);
  const m = gateMetrics(snapshot, setup?.timeframe ?? null);
  const reasons = [];
  if (m.price === null) reasons.push('NO_PRICE');
  if (m.timeframe === null || m.bars < minBars) reasons.push('INSUFFICIENT_ENTRY_CANDLES');
  if (m.spreadBps === null || m.spreadBps > maxSpreadBps) reasons.push('SPREAD_SANITY');
  if (m.turnover === null || m.turnover < minTurnoverUsd) reasons.push('LIQUIDITY_SANITY');
  if (m.fundingRate !== null && Math.abs(m.fundingRate) > maxFundingAbs) reasons.push('FUNDING_SANITY');
  if (setup === null) reasons.push('NO_SETUP');
  if (reasons.length > 0) return Object.freeze({ candidate: false, direction: null, setup: null, reasons: Object.freeze(reasons) });
  return Object.freeze({ candidate: true, direction: setup.direction, setup: setup.name, timeframe: setup.timeframe, evidence: setup.evidence, reasons: Object.freeze([]) });
}

/**
 * Detect a potential setup from closed primary-timeframe candles only.  These
 * are deliberately observable predicates, not a signal generator: no setup is
 * returned when the candle window or a required level is unavailable.
 *
 * Priority is specific before general (breakout/retest/bounce before momentum),
 * so an admitted request names the evidence that made it eligible. `direction`
 * is a hypothesis for the Trader to verify, never an execution instruction.
 */
export function detectPotentialSetup(snapshot, limits = {}) {
  const series = candleSeriesByTimeframe(snapshot ?? {});
  const configured = Array.isArray(limits.entryTimeframes) ? limits.entryTimeframes : ENTRY_TIMEFRAMES;
  // The committed historical fixture is M15-only. It can opt into an explicitly
  // labelled offline diagnostic path, but production admission is restricted to
  // M1/M3/M5 by the default branch and the Demo loop's fixed limits.
  const entryTimeframes = limits.historicalEvaluation === true
    ? ['1', '3', '5', '15', '60', '240'].filter((timeframe) => configured.includes(timeframe))
    : ENTRY_TIMEFRAMES.filter((timeframe) => configured.includes(timeframe));
  // Deterministic policy: inspect granular entry series in M1 → M3 → M5 order.
  // M15/H1/H4 are intentionally never candidates and are supplied to the
  // Trader only as context; no agreement across them is required.
  for (const timeframe of entryTimeframes) {
    const candles = series.get(timeframe) ?? [];
    const m = gateMetrics(snapshot, timeframe);
    if (candles.length < 30 || m.rangePosition === null || m.emaTrendPct === null || m.trend === null) continue;
    if (candles.some((candle) => ['open', 'high', 'low', 'close', 'volume'].some((field) => finite(candle?.[field]) === null))) continue;
    const edge = finite(limits.breakoutZonePct) ?? 0.10;
    const trendFloor = finite(limits.minTrendPct) ?? 0.15;
    const tolerance = finite(limits.levelTolerancePct) ?? 0.002;
    const last = candles.at(-1); const previous = candles.at(-2);
    const prior = candles.slice(-22, -2);
    const resistance = Math.max(...prior.map((c) => finite(c.high) ?? -Infinity));
    const support = Math.min(...prior.map((c) => finite(c.low) ?? Infinity));
    const close = finite(last?.close); const open = finite(last?.open); const prevClose = finite(previous?.close);
    const high = finite(last?.high); const low = finite(last?.low);
    if ([resistance, support, close, open, prevClose, high, low].some((x) => x === null || !Number.isFinite(x)) || resistance <= support) continue;
    const strongUp = m.trend === 'UP' && m.emaTrendPct >= trendFloor;
    const strongDown = m.trend === 'DOWN' && m.emaTrendPct <= -trendFloor;
    const near = (price, level) => Math.abs(price - level) / level <= tolerance;
    const bullishBar = close > open; const bearishBar = close < open;
    const found = (name, direction, trigger, invalidation) => Object.freeze({ name, direction, timeframe, evidence: Object.freeze({ trigger, support, resistance, invalidation }) });
    if (strongUp && prevClose > resistance && low <= resistance * (1 + tolerance) && close >= resistance) return found('RETEST', 'LONG', 'retest_support', support);
    if (strongDown && prevClose < support && high >= support * (1 - tolerance) && close <= support) return found('RETEST', 'SHORT', 'retest_resistance', resistance);
    if (strongUp && bullishBar && close > prevClose && prevClose < finite(previous?.open)) return found('PULLBACK', 'LONG', 'recovery_after_pullback', support);
    if (strongDown && bearishBar && close < prevClose && prevClose > finite(previous?.open)) return found('PULLBACK', 'SHORT', 'recovery_after_pullback', resistance);
    if (close > resistance) return found('BREAKOUT', 'LONG', 'close_above_resistance', resistance);
    if (close < support) return found('BREAKOUT', 'SHORT', 'close_below_support', support);
    if (strongUp && low <= support * (1 + tolerance) && bullishBar && close > support) return found('LEVEL_BOUNCE', 'LONG', 'bullish_support_reaction', support);
    if (strongDown && high >= resistance * (1 - tolerance) && bearishBar && close < resistance) return found('LEVEL_BOUNCE', 'SHORT', 'bearish_resistance_reaction', resistance);
    if (strongUp && m.rangePosition >= 1 - edge && bullishBar && close > prevClose) return found('MOMENTUM_CONTINUATION', 'LONG', 'trend_side_continuation', support);
    if (strongDown && m.rangePosition <= edge && bearishBar && close < prevClose) return found('MOMENTUM_CONTINUATION', 'SHORT', 'trend_side_continuation', resistance);
    if (!strongUp && !strongDown && m.rangePosition <= edge && bullishBar && near(low, support)) return found('RANGE_TRADING', 'LONG', 'support_boundary_reaction', support);
    if (!strongUp && !strongDown && m.rangePosition >= 1 - edge && bearishBar && near(high, resistance)) return found('RANGE_TRADING', 'SHORT', 'resistance_boundary_reaction', resistance);
  }
  return null;
}

/**
 * Gate 2 — the market-state fingerprint. Every component is bucketed first:
 *   price → 0.05% buckets, spread → 5 bps, funding → 5 bps, RSI → 5 units,
 *   EMA trend → 0.05 pct, range position → 0.05, turnover → 5% buckets,
 *   trend label verbatim. Identical bucket vector ⇒ identical fingerprint ⇒
 *   "negligibly changed" — the definition the task requires to be explicit.
 */
export function fingerprintSnapshot(snapshot, limits = {}) {
  const setup = detectPotentialSetup(snapshot, limits);
  const m = gateMetrics(snapshot, setup?.timeframe ?? null);
  const bucketed = Object.freeze({
    p: relBucket(m.price, 0.0005),
    s: bucket(m.spreadBps, 5),
    f: bucket(m.fundingRate, 0.00005),
    r: bucket(m.rsi, 5),
    e: bucket(m.emaTrendPct, 0.05),
    o: bucket(m.rangePosition, 0.05),
    t: relBucket(m.turnover, 0.05),
    d: m.trend,
  });
  return `${GATE_SCHEMA_VERSION}:${sha256Hex(canonicalizeJson(bucketed, { label: 'market fingerprint' })).slice(0, 24)}`;
}

/**
 * Gate 3 — position service delta. Material change is bucketed in trading
 * units, not raw price: risk multiple R (rounded to 0.25R), distances to SL/TP
 * in ATR units (rounded to 0.5 ATR) and PnL sign in R buckets. Crossing a
 * boundary (or having no previous record) is a material change; staying inside
 * the same bucket is not.
 */
export function positionDelta(position, snapshot) {
  const price = finite(snapshot?.markPrice) ?? finite(snapshot?.lastPrice);
  const entry = finite(position?.entryPrice);
  const stop = finite(position?.stopLoss) ?? finite(snapshot?.stopLoss);
  const take = finite(position?.takeProfit) ?? finite(snapshot?.takeProfit);
  const m = gateMetrics(snapshot, '15');
  const direction = position?.side === 'SHORT' ? -1 : 1;
  const riskDistance = entry !== null && stop !== null && stop !== entry ? Math.abs(entry - stop) : null;
  const atr = m.atrPct === null || price === null ? null : (price * m.atrPct) / 100;
  const r = entry !== null && riskDistance !== null && price !== null
    ? ((price - entry) * direction) / riskDistance
    : null;
  const distToStop = stop !== null && price !== null && atr ? Math.abs(price - stop) / atr : null;
  const distToTarget = take !== null && price !== null && atr ? Math.abs(take - price) / atr : null;
  return Object.freeze({
    r: bucket(r, 0.25),
    stopAts: bucket(distToStop, 0.5),
    targetAts: bucket(distToTarget, 0.5),
  });
}

export function fingerprintPosition(position, snapshot) {
  const delta = positionDelta(position, snapshot);
  return `${GATE_SCHEMA_VERSION}:${sha256Hex(canonicalizeJson({ symbol: position?.symbol, ...delta }, { label: 'position delta' })).slice(0, 24)}`;
}

/**
 * File-backed fingerprint store. `load` never throws: a missing or corrupt file
 * is an EMPTY store (fail toward analysis). `save` is atomic via the storage
 * layer; a save failure only means more analysis later, never a missed gate.
 */
export function createFingerprintStore(filePath, options = {}) {
  if (typeof filePath !== 'string' || filePath === '') throw new ConfigError('fingerprint store requires a file path', { field: 'filePath' });
  const now = options.now ?? (() => Date.now());
  const io = { readJson, writeJsonAtomic, ...(options.fs ? { readJson: options.fs.readJson, writeJsonAtomic: options.fs.writeJsonAtomic } : {}) };
  let state = { schema: GATE_SCHEMA_VERSION, entries: {}, service: {} };
  let loaded = false;

  async function load() {
    if (loaded) return state;
    try {
      const parsed = await io.readJson(filePath);
      if (parsed && typeof parsed === 'object' && parsed.schema === GATE_SCHEMA_VERSION
        && parsed.entries && typeof parsed.entries === 'object' && parsed.service && typeof parsed.service === 'object') {
        state = { schema: GATE_SCHEMA_VERSION, entries: { ...parsed.entries }, service: { ...parsed.service } };
      }
    } catch {
      // Corrupt or unreadable ⇒ empty store: the next evaluation counts as a
      // change. Never let a cache problem block or fake analysis.
    }
    loaded = true;
    return state;
  }

  async function save() {
    await io.writeJsonAtomic(filePath, JSON.stringify(state));
  }

  return Object.freeze({
    load,
    save,
    async get(symbol) { const s = await load(); return s.entries[symbol] ?? null; },
    async set(symbol, fingerprint) {
      const s = await load();
      s.entries[symbol] = { fingerprint, updatedAt: new Date(now()).toISOString() };
      await save();
    },
    async getSymbolFingerprint(symbol) {
      const record = await this.get(symbol);
      return record?.fingerprint ?? null;
    },
    async getService(symbol) { const s = await load(); return s.service[symbol] ?? null; },
    async setService(symbol, fingerprint) {
      const s = await load();
      s.service[symbol] = { fingerprint, updatedAt: new Date(now()).toISOString() };
      await save();
    },
    async clearService(symbol) {
      const s = await load();
      if (symbol === undefined) s.service = {};
      else delete s.service[symbol];
      await save();
    },
    state: async () => ({ ...(await load()) }),
  });
}

/**
 * The composition used by the engine. `evaluateEntry` is pure w.r.t. the store
 * (it does NOT write); `commitEntry` records the analyzed state only after an
 * analysis actually happened. Every evaluation labels WHY a symbol was skipped
 * so the journal shows the deterministic decision trail.
 */
export function createMarketGate({ store, limits = {}, now = () => Date.now() }) {
  if (!store || typeof store.getSymbolFingerprint !== 'function' || typeof store.set !== 'function') {
    throw new ConfigError('market gate requires a fingerprint store', { field: 'store' });
  }

  /**
   * @param {readonly object[]} snapshots
   * @returns {{ candidates: object[], skipped: { symbol: string|null, reason: string, detail?: object }[] }}
   */
  async function evaluateEntry(snapshots) {
    const candidates = [];
    const skipped = [];
    const cooldownMs = Number.isFinite(limits.entryMinSpacingMs) && limits.entryMinSpacingMs >= 0 ? limits.entryMinSpacingMs : null;
    for (const snapshot of snapshots ?? []) {
      const symbol = typeof snapshot?.symbol === 'string' ? snapshot.symbol : null;
      const screen = prescreenSnapshot(snapshot, limits);
      if (!screen.candidate) {
        skipped.push({ symbol, reason: AI_SKIP.NO_SETUP, detail: { reasons: [...screen.reasons] } });
        continue;
      }
      const record = await store.get(symbol);
      // Per-symbol cooldown (budget v1.2): even a changed state is re-analyzed
      // at most once per entryMinSpacingMs. This is the event-driven bound —
      // there is no fixed AI schedule; the 60s scan itself stays AI-free.
      if (cooldownMs !== null && record?.updatedAt !== undefined) {
        const since = now() - Date.parse(record.updatedAt);
        if (Number.isFinite(since) && since >= 0 && since < cooldownMs) {
          skipped.push({ symbol, reason: AI_SKIP.COOLDOWN, detail: { sinceMs: Math.round(since) } });
          continue;
        }
      }
      const previous = record?.fingerprint ?? null;
      const current = fingerprintSnapshot(snapshot, limits);
      if (previous === current) {
        skipped.push({ symbol, reason: AI_SKIP.UNCHANGED, detail: { fingerprint: current } });
        continue;
      }
      candidates.push({ snapshot, fingerprint: current, direction: screen.direction, setup: screen.setup, timeframe: screen.timeframe, evidence: screen.evidence });
    }
    return { candidates, skipped };
  }

  async function commitEntry(analyzed) {
    for (const item of analyzed ?? []) {
      const symbol = item.snapshot?.symbol;
      if (typeof symbol !== 'string' || symbol === '') continue;
      await store.set(symbol, item.fingerprint);
    }
  }

  /** Gate 3: only re-analyze an open position when its delta crossed a bucket. */
  async function evaluateService(position, snapshot) {
    const current = fingerprintPosition(position, snapshot);
    const previous = await store.getService(position?.symbol);
    return { trigger: previous?.fingerprint !== current, fingerprint: current };
  }

  /** Persist after the service call actually ran: recompute the same bucket. */
  async function commitService(position, snapshot) {
    await store.setService(position?.symbol, fingerprintPosition(position, snapshot));
  }

  return Object.freeze({ evaluateEntry, commitEntry, evaluateService, commitService, store, limits });
}
