/**
 * Compact context builder — Stage B1.2.
 *
 * The contract is: deterministic id, hard byte cap that is never exceeded and
 * never silently exceeded, a summary instead of raw candles, and a real snapshot
 * from the existing market-data path rather than a bespoke test shape.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_TRADER_CONTEXT_BYTES,
  TRADER_CONTEXT_SCHEMA_VERSION,
  buildTraderContext,
  candleSeriesByTimeframe,
  payloadBytes,
  priceStructure,
  rankSymbols,
} from '../src/ai/trader-context.mjs';
import { ConfigError } from '../src/config/config-error.mjs';
import { createMarketSnapshot } from '../src/market/market-snapshot.mjs';
import { multiTimeframeSnapshot, snapshotFor, topUniverse } from './fixtures/trader-context-snapshot.mjs';
import { normalizeBybitKlines } from '../src/normalizers/bybit-kline.mjs';
import { computeAtr, computeEma, computeRsi, summarizeCandles } from '../src/ai/indicators.mjs';

const NOW = 1_767_225_600_000;

test('TRADER CONTEXT: a real snapshot fixture produces a usable context', () => {
  const context = buildTraderContext({ snapshots: topUniverse(), maxBytes: 32 * 1024, now: () => NOW });

  assert.equal(context.schema_version, TRADER_CONTEXT_SCHEMA_VERSION);
  assert.equal(context.symbols.length, 10, 'TOP-10 by default');
  assert.ok(payloadBytes(context) <= 32 * 1024);
  assert.ok(typeof context.truncated === 'boolean');
  assert.match(context.snapshot_id, /^snap_[a-f0-9]{16}_\d{13}$/);
  assert.equal(context.generated_at, new Date(NOW).toISOString());

  const btc = context.symbols.find((symbol) => symbol.symbol === 'BTCUSDT');
  assert.ok(btc !== undefined);
  assert.equal(btc.price, 87054.64);
  assert.ok(btc.bid < btc.price && btc.ask > btc.price);
  assert.ok(btc.spread_bps > 0);
  assert.equal(btc.funding_rate, 0.00012);
  assert.equal(btc.open_interest_usd, 1200000000);
  // Eight M5 candles for each ranked symbol intentionally make the default
  // reduction ladder shed lower-priority instrument limits before evidence.
  // The full context still carries them under a larger explicitly requested cap.
  const full = buildTraderContext({ snapshots: topUniverse(), maxBytes: 32 * 1024, now: () => NOW });
  const fullBtc = full.symbols.find((symbol) => symbol.symbol === 'BTCUSDT');
  assert.equal(fullBtc.limits.tick_size, 0.1);
  assert.equal(fullBtc.limits.qty_step, 0.001);
  assert.equal(fullBtc.limits.max_leverage, 100);

  // Every requested timeframe that the data carried is present, and the
  // per-timeframe numbers genuinely differ.
  assert.deepEqual(Object.keys(btc.timeframes), ['5', '15', '60', '240']);
  assert.notEqual(btc.timeframes['5'].atr_pct, btc.timeframes['240'].atr_pct);
  for (const stats of Object.values(btc.timeframes)) {
    assert.ok(Number.isFinite(stats.close));
    assert.ok(Number.isFinite(stats.atr_pct));
    assert.ok(Number.isFinite(stats.rsi_14));
    assert.ok(typeof stats.trend === 'string');
  }
});

test('TRADER CONTEXT: the payload carries bounded, timestamped OHLCV evidence', () => {
  const context = buildTraderContext({ snapshots: topUniverse(), maxBytes: 32 * 1024, now: () => NOW });
  const btc = context.symbols.find((symbol) => symbol.symbol === 'BTCUSDT');
  assert.equal(btc.timeframes['5'].ohlcv.length, 8, 'M5 setup verification receives eight bounded candles, not two');
  assert.ok(Number.isFinite(btc.timeframes['5'].ohlcv[0].t));
  assert.ok(Number.isFinite(btc.timeframes['15'].levels.support));
  assert.equal(typeof btc.timeframes['15'].structure, 'string');
  assert.ok(btc.liquidity.turnover_24h_usd > 0);
});

test('TRADER CONTEXT: the default 16 KiB cap retains each selected granular setup evidence', () => {
  for (const timeframe of ['1', '3', '5']) {
    const snapshots = topUniverse().map((snapshot, index) => {
      if (index !== 0) return snapshot;
      const candlesByTimeframe = {
        ...snapshot.candlesByTimeframe,
        // The fixture's normalized M5 series is sufficient deterministic OHLCV
        // input for this context-contract test; its key models each supported
        // granular setup selected by the gate.
        [timeframe]: snapshot.candlesByTimeframe['5'],
      };
      return {
        ...snapshot,
        candlesByTimeframe,
        entrySetup: {
          name: 'BREAKOUT', direction: 'LONG', timeframe,
          evidence: { trigger: 'close_above_resistance', support: 1, resistance: 2, invalidation: 0.5 },
        },
      };
    });
    const context = buildTraderContext({ snapshots, now: () => NOW });
    const candidate = context.symbols.find((symbol) => symbol.symbol === 'BTCUSDT');
    assert.ok(payloadBytes(context) <= DEFAULT_TRADER_CONTEXT_BYTES, `${timeframe}: cap is respected`);
    assert.equal(candidate.entry_setup.timeframe, timeframe, `${timeframe}: selected setup remains labelled`);
    assert.equal(candidate.timeframes[timeframe].ohlcv.length, 8, `${timeframe}: eight confirming candles survive`);
    assert.equal(
      Object.keys(candidate.timeframes).includes(timeframe), true,
      `${timeframe}: candidate is never silently degraded to slower-only context`,
    );
  }
});

test('TRADER CONTEXT: HH/HL and LH/LL require ordered extrema, not EMA direction', () => {
  const at = (index, high, low) => ({ startTime: index, open: (high + low) / 2, high, low, close: (high + low) / 2, volume: 1 });
  const higher = [at(0, 10, 5), at(1, 12, 6), at(2, 11, 5.5), at(3, 14, 8), at(4, 13, 7.5), at(5, 16, 10), at(6, 15, 9.5)];
  const lower = [at(0, 16, 11), at(1, 14, 10), at(2, 15, 10.5), at(3, 12, 8), at(4, 13, 8.5), at(5, 10, 6), at(6, 11, 6.5)];
  const unconfirmed = [at(0, 10, 5), at(1, 12, 6), at(2, 11, 6), at(3, 13, 6), at(4, 12, 6)];

  assert.equal(priceStructure(higher).label, 'HIGHER_HIGHS_HIGHER_LOWS');
  assert.equal(priceStructure(lower).label, 'LOWER_HIGHS_LOWER_LOWS');
  assert.equal(priceStructure(unconfirmed).label, 'UNKNOWN');
  assert.equal(priceStructure(unconfirmed).extrema, null);
});

test('TRADER CONTEXT: explicit Demo cost assumptions are observable and missing costs fail closed', () => {
  const configured = buildTraderContext({
    snapshots: topUniverse(), now: () => NOW,
    costModel: { entryFeeRate: 0.001, exitFeeRate: 0.001, slippageBps: 1, source: 'test configuration' },
  });
  assert.deepEqual(configured.cost_model, {
    status: 'CONFIGURED', entry_fee_rate: 0.001, exit_fee_rate: 0.001, slippage_bps: 1, source: 'test configuration',
  });

  const unavailable = buildTraderContext({ snapshots: topUniverse(), now: () => NOW });
  assert.equal(unavailable.cost_model.status, 'UNAVAILABLE');
});

test('TRADER CONTEXT: the snapshot id is deterministic and content-addressed', () => {
  const first = buildTraderContext({ snapshots: topUniverse(), now: () => NOW });
  const second = buildTraderContext({ snapshots: topUniverse(), now: () => NOW });
  assert.equal(first.snapshot_id, second.snapshot_id, 'same inputs and clock must give the same id');

  const later = buildTraderContext({ snapshots: topUniverse(), now: () => NOW + 60000 });
  assert.notEqual(later.snapshot_id, first.snapshot_id, 'the timestamp is part of the id');

  const changed = buildTraderContext({
    snapshots: topUniverse().map((snapshot) =>
      snapshot.symbol === 'BTCUSDT'
        ? multiTimeframeSnapshot({ symbol: 'BTCUSDT', price: 86100, turnover24hUsd: 9_000_000_000, fundingRate: 0.00012 })
        : snapshot,
    ),
    now: () => NOW,
  });
  const hashOf = (id) => id.split('_')[1];
  assert.notEqual(hashOf(changed.snapshot_id), hashOf(first.snapshot_id), 'a content change must change the hash');
});

test('TRADER CONTEXT: the byte cap is enforced and reported, never exceeded silently', () => {
  const cap = 4096;
  const context = buildTraderContext({ snapshots: topUniverse(), maxBytes: cap, now: () => NOW });

  assert.ok(payloadBytes(context) <= cap, `context is ${payloadBytes(context)} bytes, cap ${cap}`);
  assert.equal(context.truncated, true, 'a reduced context must say so');
  assert.ok(context.symbols.length >= 1);
  // The most liquid instrument survives every reduction.
  assert.equal(context.symbols[0].symbol, 'BTCUSDT');
});

test('TRADER CONTEXT: the ladder sheds per-symbol detail before it sheds an instrument', () => {
  // Pinned between two ladder steps: full detail for all ten symbols does not
  // fit a 8 KB cap, but a coarser summary of all ten does. The documented order
  // — extra fields → extra timeframes → instrument limits → symbol count — says
  // the instrument stays and the detail goes, because an instrument missing from
  // the context cannot be decided on at all.
  const full = buildTraderContext({ snapshots: topUniverse(), now: () => NOW });
  assert.equal(full.symbols.length, 10);
  assert.ok(payloadBytes(full) <= DEFAULT_TRADER_CONTEXT_BYTES, 'the default cap is respected');

  const tightened = buildTraderContext({ snapshots: topUniverse(), maxBytes: 8192, now: () => NOW });
  assert.ok(payloadBytes(tightened) <= 8192);
  assert.equal(tightened.symbols.length, 10, 'no instrument was dropped while a coarser summary would fit');
  assert.equal(tightened.omitted_symbols, 0);
  assert.equal(tightened.truncated, true, 'the removed detail is still reported');
  assert.deepEqual(tightened.omitted_timeframes, ['5', '15'], 'timeframes were shed before instruments');
  assert.equal(
    tightened.symbols.every((symbol) => symbol.limits === undefined),
    true,
    'instrument limits were shed before instruments too',
  );
  assert.equal(
    tightened.symbols.every((symbol) => Object.keys(symbol.timeframes).length === 2),
    true,
    'every symbol keeps its core timeframes',
  );

  // Only when the minimal per-symbol summary no longer fits does the symbol count
  // start to shrink — and it shrinks from the tail of the ranking.
  const minimal = buildTraderContext({ snapshots: topUniverse(), maxBytes: 2048, now: () => NOW });
  assert.ok(payloadBytes(minimal) <= 2048);
  assert.ok(minimal.symbols.length < 10, 'the cap cannot be met without dropping instruments');
  assert.equal(minimal.omitted_symbols > 0, true);
  assert.equal(minimal.omitted_symbols, 10 - minimal.symbols.length);
  assert.equal(minimal.symbols[0].symbol, 'BTCUSDT');
  assert.equal(minimal.symbols.every((symbol) => Object.keys(symbol.timeframes).length === 1), true);
});

test('TRADER CONTEXT: reduction is deterministic for the same cap', () => {
  const a = buildTraderContext({ snapshots: topUniverse(), maxBytes: 4096, now: () => NOW });
  const b = buildTraderContext({ snapshots: topUniverse(), maxBytes: 4096, now: () => NOW });
  assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
});

test('TRADER CONTEXT: the default cap is 16 KB and is respected by the fixture', () => {
  const context = buildTraderContext({ snapshots: topUniverse(), now: () => NOW });
  assert.ok(payloadBytes(context) <= DEFAULT_TRADER_CONTEXT_BYTES);
});

test('TRADER CONTEXT: an impossible cap fails closed instead of sending an oversized payload', () => {
  // A hostile/absurd symbol name makes even the minimal payload exceed the cap.
  const absurd = createMarketSnapshot({
    symbol: 'X'.repeat(4000),
    lastPrice: 1,
    bid: 0.99,
    ask: 1.01,
    candleTimeframe: '60',
    candles: [{ startTime: 1, open: 1, high: 1.1, low: 0.9, close: 1, volume: 1, turnover: 1 }],
  });
  assert.throws(
    () => buildTraderContext({ snapshots: [absurd], maxBytes: 1024, now: () => NOW }),
    (error) => error instanceof ConfigError && /cannot fit 1024 bytes/.test(error.message),
  );
});

test('TRADER CONTEXT: symbols are ranked by traded value, and maxSymbols is honoured', () => {
  const context = buildTraderContext({ snapshots: topUniverse(), maxSymbols: 3, now: () => NOW });
  assert.deepEqual(
    context.symbols.map((symbol) => symbol.symbol),
    ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
  );
  // The ranked window is a budget choice, not cap truncation: the universe size
  // is reported, and `truncated` stays false because nothing was removed to fit.
  assert.equal(context.universe_size, 12);
  assert.equal(context.omitted_symbols, 0);
  assert.equal(context.truncated, false);

  const ranked = rankSymbols([
    { symbol: 'A', snapshot: { turnover24hUsd: 10 } },
    { symbol: 'B', snapshot: { turnover24hUsd: 100 } },
    { symbol: 'C', snapshot: {} },
  ]);
  assert.deepEqual(ranked.map((entry) => entry.symbol), ['B', 'A', 'C']);
});

test('TRADER CONTEXT: the ranking, and therefore the id, ignores input order', () => {
  const universe = topUniverse();
  const forward = buildTraderContext({ snapshots: universe, now: () => NOW });
  const reversed = buildTraderContext({ snapshots: [...universe].reverse(), now: () => NOW });
  assert.deepEqual(
    reversed.symbols.map((symbol) => symbol.symbol),
    forward.symbols.map((symbol) => symbol.symbol),
  );
  assert.equal(reversed.snapshot_id, forward.snapshot_id);
});

test('TRADER CONTEXT: duplicate symbols are collapsed, not double-counted', () => {
  const snapshot = snapshotFor({ symbol: 'BTCUSDT', price: 86000 });
  const context = buildTraderContext({ snapshots: [snapshot, snapshot], now: () => NOW });
  assert.equal(context.symbols.length, 1);
});

test('TRADER CONTEXT: a single-timeframe snapshot works through the existing data path', () => {
  const snapshots = [
    snapshotFor({ symbol: 'BTCUSDT', price: 86000, timeframe: '15' }),
    snapshotFor({ symbol: 'ETHUSDT', price: 3200, timeframe: '60' }),
  ];
  const context = buildTraderContext({ snapshots, now: () => NOW });
  assert.equal(context.symbols.length, 2);
  const btc = context.symbols.find((symbol) => symbol.symbol === 'BTCUSDT');
  const eth = context.symbols.find((symbol) => symbol.symbol === 'ETHUSDT');
  assert.deepEqual(Object.keys(btc.timeframes), ['15']);
  assert.deepEqual(Object.keys(eth.timeframes), ['60']);
  // No timeframe was omitted, because none was available and dropped.
  assert.deepEqual(context.omitted_timeframes, []);
});

test('TRADER CONTEXT: a caller can restrict the timeframe set', () => {
  const context = buildTraderContext({ snapshots: topUniverse(), timeframes: ['60'], now: () => NOW });
  for (const symbol of context.symbols) {
    assert.deepEqual(Object.keys(symbol.timeframes), ['60']);
  }
  assert.equal(context.truncated, true);
  assert.ok(context.omitted_timeframes.includes('5'));
});

test('TRADER CONTEXT: malformed input is refused', () => {
  assert.throws(() => buildTraderContext({ snapshots: [] }), /at least one market snapshot/);
  assert.throws(() => buildTraderContext({ snapshots: [{ symbol: '' }] }), /must carry a symbol/);
  assert.throws(() => buildTraderContext({ snapshots: [null] }), /snapshots must be objects/);
  assert.throws(() => buildTraderContext({ snapshots: topUniverse(), maxBytes: 10 }), /maxBytes must be an integer/);
  assert.throws(() => buildTraderContext({ snapshots: topUniverse(), maxSymbols: 0 }), /maxSymbols must be a positive integer/);
  assert.throws(() => buildTraderContext({ snapshots: topUniverse(), timeframes: ['7'] }), /timeframes must be a subset/);
  const candidateWithoutM1 = { ...topUniverse()[0], entrySetup: { name: 'BREAKOUT', direction: 'LONG', timeframe: '1' } };
  assert.throws(
    () => buildTraderContext({ snapshots: [candidateWithoutM1], now: () => NOW }),
    /candidate entry evidence is unavailable/,
  );
});

test('TRADER CONTEXT: candleSeriesByTimeframe reads both supported shapes', () => {
  const multi = candleSeriesByTimeframe(multiTimeframeSnapshot({ symbol: 'BTCUSDT', price: 86000 }));
  assert.deepEqual([...multi.keys()], ['5', '15', '60', '240']);

  const single = candleSeriesByTimeframe(snapshotFor({ symbol: 'BTCUSDT', price: 86000, timeframe: '15' }));
  assert.deepEqual([...single.keys()], ['15']);

  const empty = candleSeriesByTimeframe({ symbol: 'BTCUSDT', candles: [], candleTimeframe: '15' });
  assert.equal(empty.size, 0);
});

test('INDICATORS: insufficient history yields null, never a defaulted number', () => {
  const empty = summarizeCandles([]);
  assert.equal(empty.close, null);
  assert.equal(empty.atr_pct, null);
  assert.equal(empty.rsi_14, null);
  assert.equal(empty.ema_fast, null);
  assert.equal(empty.trend, null);
  assert.equal(empty.bars, 0);

  assert.equal(computeRsi([], 14), null);
  assert.equal(computeAtr([], 14), null);
  assert.equal(computeEma([], 5), null);
  assert.equal(computeEma([1, 2, 3], 5), null);
});

test('INDICATORS: the summary is deterministic and bounded', () => {
  const candles = normalizeBybitKlines(
    [
      ['1767225600000', '100', '101', '99', '100.5', '10', '1005'],
      ['1767226500000', '100.5', '102', '100', '101.5', '12', '1218'],
      ['1767227400000', '101.5', '103', '101', '102.5', '11', '1127'],
      ['1767228300000', '102.5', '104', '102', '103.5', '9', '931'],
    ],
    { interval: '15' },
  );
  const first = summarizeCandles(candles, { emaFast: 2, emaSlow: 3, rsiPeriod: 2, atrPeriod: 2 });
  const second = summarizeCandles(candles, { emaFast: 2, emaSlow: 3, rsiPeriod: 2, atrPeriod: 2 });
  assert.deepEqual(first, second);
  assert.equal(first.trend, 'UP');
  assert.ok(first.atr > 0);
  assert.ok(first.rsi_14 > 50 && first.rsi_14 <= 100);
  assert.equal(first.bars, 4);
  // Every number is rounded, so the payload stays small and byte-stable.
  assert.equal(String(first.atr).length <= 12, true);
});

test('INDICATORS: RSI saturates at 0 and 100 for one-way series', () => {
  /** @param {(index: number) => number} priceAt */
  const series = (priceAt) =>
    Array.from({ length: 20 }, (_, index) => ({
      startTime: index,
      open: priceAt(index),
      high: priceAt(index) + 0.5,
      low: priceAt(index) - 0.5,
      close: priceAt(index),
      volume: 1,
      turnover: priceAt(index),
    }));
  assert.equal(computeRsi(series((index) => 100 + index), 14), 100);
  assert.equal(computeRsi(series((index) => 100 - index), 14), 0);
});

