/**
 * Demo-ops v1 focused tests: deterministic pre-screen, fingerprint skip,
 * per-symbol cooldown, position-delta gate, durable fingerprint store.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AI_SKIP, createFingerprintStore, createMarketGate, detectPotentialSetup, fingerprintPosition, fingerprintSnapshot, gateMetrics, positionDelta, prescreenSnapshot } from '../src/ai/market-gate.mjs';

const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

/** Rising series: trend UP, close in the top of the range → LONG candidate. */
function risingSnapshot(symbol = 'BTCUSDT', drift = 0.002) {
  const candles = [];
  let price = 100;
  for (let index = 0; index < 120; index += 1) {
    const open = price;
    price = price * (1 + drift);
    candles.push({ startTime: T0 + index * 900_000, open, high: Math.max(open, price) * 1.0005, low: Math.min(open, price) * 0.9995, close: price, volume: 100, turnover: price * 100 });
  }
  return {
    symbol, timestamp: new Date(T0 + 120 * 900_000).toISOString(), lastPrice: price, markPrice: price,
    bid: price * 0.9998, ask: price * 1.0002, volume: 1e6, fundingRate: 0.0001, turnover24hUsd: 5e9,
    candlesByTimeframe: { '1': candles, '15': candles }, candleTimeframe: '1', candles,
  };
}

/** Flat series: no trend, mid-range close → no candidate. */
function flatSnapshot(symbol = 'ETHUSDT') {
  const candles = [];
  for (let index = 0; index < 120; index += 1) {
    const price = 100 + (index % 4);
    candles.push({ startTime: T0 + index * 900_000, open: price, high: price + 0.5, low: price - 0.5, close: price, volume: 100, turnover: price * 100 });
  }
  return {
    symbol, timestamp: new Date(T0 + 120 * 900_000).toISOString(), lastPrice: candles.at(-1).close, markPrice: candles.at(-1).close,
    bid: candles.at(-1).close * 0.9999, ask: candles.at(-1).close * 1.0001, volume: 1e6, fundingRate: 0, turnover24hUsd: 2e9,
    candlesByTimeframe: { '1': candles, '15': candles }, candleTimeframe: '1', candles,
  };
}

test('PRE-SCREEN: a trending breakout with sane spread/funding is a LONG candidate', () => {
  const screen = prescreenSnapshot(risingSnapshot());
  assert.equal(screen.candidate, true);
  assert.equal(screen.direction, 'LONG');
});

test('PRE-SCREEN: flat/no-setup, wide spread, stale funding and illiquidity all refuse', () => {
  assert.equal(prescreenSnapshot(flatSnapshot()).candidate, false);
  const snapshot = risingSnapshot();
  const wideSpread = { ...snapshot, bid: snapshot.markPrice * 0.98, ask: snapshot.markPrice * 1.02 };
  assert.equal(prescreenSnapshot(wideSpread).candidate, false);
  const hotFunding = { ...snapshot, fundingRate: 0.005 };
  assert.equal(prescreenSnapshot(hotFunding).candidate, false);
  const illiquid = { ...snapshot, turnover24hUsd: 1_000 };
  assert.equal(prescreenSnapshot(illiquid, { minTurnoverUsd: 50_000_000 }).candidate, false);
  const reasons = prescreenSnapshot({ ...snapshot, candlesByTimeframe: { '1': snapshot.candlesByTimeframe['1'].slice(0, 5), '15': snapshot.candlesByTimeframe['15'] }, candles: snapshot.candles.slice(0, 5) }).reasons;
  assert.ok(reasons.includes('INSUFFICIENT_ENTRY_CANDLES'));
});

test('PRE-SCREEN: a falling breakdown is a SHORT candidate', () => {
  const snapshot = risingSnapshot('SOLUSDT', -0.002);
  const screen = prescreenSnapshot(snapshot);
  assert.equal(screen.candidate, true);
  assert.equal(screen.direction, 'SHORT');
});

test('FINGERPRINT: identical-or-negligibly-changed state is the explicit skip rule; crossings change it', () => {
  const base = risingSnapshot();
  const left = fingerprintSnapshot(base);
  // NEGLIGIBLE = every fingerprint field rounds to the same bucket. A later
  // poll of the same market data (timestamp moves, buckets don't) MUST give
  // the identical fingerprint. Turnover moves 0.002% against a 5% bucket on a
  // value that sits exactly on a bucket multiple: no crossing, deterministically.
  const nudge = { ...base, timestamp: new Date(T0 + 2 * 900_000).toISOString(), turnover24hUsd: 5_000_000_100 };
  assert.equal(fingerprintSnapshot(nudge), left, 'sub-bucket drift + later timestamp = the SAME fingerprint (AI_SKIP_UNCHANGED input)');
  // A 1% price move crosses the 0.05% price bucket: the fingerprint MUST change.
  const jump = { ...base, lastPrice: base.lastPrice * 1.01, markPrice: base.markPrice * 1.01 };
  assert.notEqual(fingerprintSnapshot(jump), left);
  // Deterministic: same input, same digest, across calls.
  assert.equal(fingerprintSnapshot(base), left);
});

test('POSITION DELTA: bucketed in R and ATR units, not raw ticks', () => {
  const position = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 98, takeProfit: 110 };
  const snapshot = { markPrice: 102, lastPrice: 102, candlesByTimeframe: { '15': risingSnapshot().candlesByTimeframe['15'] }, fundingRate: 0 };
  const coarse = positionDelta(position, snapshot);
  assert.equal(coarse.r, 1); // exactly 1R at 102 with a 2-wide initial risk
  // A 0.1-tick wiggle inside the same 0.25R bucket is NOT a material change.
  assert.equal(positionDelta(position, { ...snapshot, markPrice: 102.1 }).r, coarse.r);
  // +0.5R crosses buckets: material change.
  assert.equal(positionDelta(position, { ...snapshot, markPrice: 103 }).r, 1.5);
  assert.ok(fingerprintPosition(position, snapshot) !== fingerprintPosition(position, { ...snapshot, markPrice: 103 }));
});

test('FINGERPRINT STORE: durable across instances; corrupt/missing files fail toward analysis', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-store-'));
  const file = path.join(dir, 'fp.json');
  const store = createFingerprintStore(file, { now: () => T0 });
  await store.set('BTCUSDT', 'fp-1');
  const reopened = createFingerprintStore(file, { now: () => T0 + 1000 });
  assert.equal(await reopened.getSymbolFingerprint('BTCUSDT'), 'fp-1');
  await fs.writeFile(file, 'not-json{');
  const broken = createFingerprintStore(file, { now: () => T0 });
  assert.equal(await broken.getSymbolFingerprint('BTCUSDT'), null, 'a corrupt store reads as EMPTY (fail toward analysis), never as a crash or a skip');
  await fs.rm(dir, { recursive: true, force: true });
});

test('MARKET GATE: unchanged candidate skips with AI_SKIP_UNCHANGED; changed one passes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-run-'));
  const now = { value: T0 };
  const gate = createMarketGate({ store: createFingerprintStore(path.join(dir, 'fp.json'), { now: () => now.value }), limits: {}, now: () => now.value });
  const snapshot = risingSnapshot();
  const first = await gate.evaluateEntry([snapshot]);
  assert.equal(first.candidates.length, 1);
  const committed = await gate.evaluateEntry([snapshot]);
  // Nothing committed yet: still a candidate (evaluation must not write).
  assert.equal(committed.candidates.length, 1);
  await gate.commitEntry(first.candidates);
  const second = await gate.evaluateEntry([snapshot]);
  assert.equal(second.candidates.length, 0);
  assert.equal(second.skipped[0].reason, AI_SKIP.UNCHANGED);
  // The price jumps a full percent: bucket crossings change the fingerprint.
  now.value += 10 * 60_000;
  const moved = { ...snapshot, lastPrice: snapshot.lastPrice * 1.011, markPrice: snapshot.markPrice * 1.011 };
  const third = await gate.evaluateEntry([moved]);
  assert.equal(third.candidates.length, 1);
  await fs.rm(dir, { recursive: true, force: true });
});

test('MARKET GATE: the per-symbol cooldown (budget v1.2) holds a CHANGED state for entryMinSpacingMs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-cool-'));
  const now = { value: T0 };
  const gate = createMarketGate({
    store: createFingerprintStore(path.join(dir, 'fp.json'), { now: () => now.value }),
    limits: { entryMinSpacingMs: 900_000 },
    now: () => now.value,
  });
  const snapshot = risingSnapshot();
  const first = await gate.evaluateEntry([snapshot]);
  await gate.commitEntry(first.candidates);
  now.value += 60_000; // one minute later: changed market state...
  const moved = { ...snapshot, lastPrice: snapshot.lastPrice * 1.02, markPrice: snapshot.markPrice * 1.02 };
  const cooling = await gate.evaluateEntry([moved]);
  assert.equal(cooling.candidates.length, 0);
  assert.equal(cooling.skipped[0].reason, AI_SKIP.COOLDOWN);
  now.value += 900_000; // ...past the 15-minute cooldown the gate reopens.
  const reopened = await gate.evaluateEntry([moved]);
  assert.equal(reopened.candidates.length, 1);
  await fs.rm(dir, { recursive: true, force: true });
});

test('SERVICE GATE: the same position state skips once committed, new state triggers', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-service-'));
  const gate = createMarketGate({ store: createFingerprintStore(path.join(dir, 'fp.json')), limits: {} });
  const position = { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, stopLoss: 98, takeProfit: 110 };
  const snapshot = { markPrice: 102, lastPrice: 102, candlesByTimeframe: { '15': risingSnapshot().candlesByTimeframe['15'] } };
  const first = await gate.evaluateService(position, snapshot);
  assert.equal(first.trigger, true);
  await gate.commitService(position, snapshot);
  const again = await gate.evaluateService(position, snapshot);
  assert.equal(again.trigger, false);
  const moved = await gate.evaluateService(position, { ...snapshot, markPrice: 105 });
  assert.equal(moved.trigger, true);
  await fs.rm(dir, { recursive: true, force: true });
});

test('GATE METRICS: never invents — a candleless snapshot yields null-guarded refusal', () => {
  const metrics = gateMetrics({ symbol: 'XUSDT', lastPrice: 1 });
  assert.equal(metrics.price, 1);
  assert.equal(metrics.close, null);
  assert.equal(prescreenSnapshot({ symbol: 'XUSDT', lastPrice: 1 }).candidate, false);
});

function candle(start, open, high, low, close, volume = 100) {
  return { startTime: start, open, high, low, close, volume, turnover: close * volume };
}

function snapshotWithCandles(candles) {
  const last = candles.at(-1);
  return {
    symbol: 'SETUPUSDT', timestamp: new Date(last.startTime + 900_000).toISOString(),
    lastPrice: last.close, markPrice: last.close, bid: last.close * 0.9999, ask: last.close * 1.0001,
    turnover24hUsd: 1e9, fundingRate: 0, candlesByTimeframe: { '1': candles, '15': candles }, candleTimeframe: '1', candles,
  };
}

function trendThenRange() {
  const candles = [];
  let price = 100;
  for (let index = 0; index < 98; index += 1) {
    const open = price; price *= 1.002;
    candles.push(candle(T0 + index * 900_000, open, price * 1.001, open * 0.999, price));
  }
  // Twenty observed bars establish bounded support/resistance without changing
  // the pre-existing longer bullish EMA state.
  for (let index = 98; index < 120; index += 1) {
    const open = index % 2 === 0 ? 128 : 129;
    const close = index % 2 === 0 ? 129 : 128;
    candles.push(candle(T0 + index * 900_000, open, 130, 127, close));
  }
  return candles;
}

test('PRE-SCREEN: recognizes every named setup from closed observable candles', () => {
  const base = trendThenRange();
  const scenarios = [
    ['BREAKOUT', [...base.slice(0, -1), candle(T0 + 119 * 900_000, 130, 132, 129.9, 131, 200)]],
    ['RETEST', [...base.slice(0, -2), candle(T0 + 118 * 900_000, 129, 132, 128.5, 131, 120), candle(T0 + 119 * 900_000, 129.8, 130.4, 129.7, 130.2, 120)]],
    ['LEVEL_BOUNCE', [...base.slice(0, -1), candle(T0 + 119 * 900_000, 127.5, 129, 126.9, 128.5, 120)]],
    ['MOMENTUM_CONTINUATION', [...base.slice(0, -1), candle(T0 + 119 * 900_000, 129, 130, 128.8, 129.8, 120)]],
  ];
  for (const [name, candles] of scenarios) {
    const setup = detectPotentialSetup(snapshotWithCandles(candles));
    assert.equal(setup?.name, name, name);
    assert.equal(prescreenSnapshot(snapshotWithCandles(candles)).setup, name, `${name} survives the pre-screen`);
  }

  // A pullback is a counter candle and a trend-side recovery near the existing
  // high, keeping the EMA trend context intact.
  const pullback = trendThenRange();
  pullback.splice(-2, 2,
    candle(T0 + 118 * 900_000, 129.5, 130, 127.5, 128, 120),
    candle(T0 + 119 * 900_000, 127.8, 129.5, 127.7, 129, 120));
  assert.equal(detectPotentialSetup(snapshotWithCandles(pullback))?.name, 'PULLBACK');
});

test('PRE-SCREEN: range boundary reactions are distinct; unavailable candle fields fail closed', () => {
  const candles = [];
  for (let index = 0; index < 120; index += 1) {
    const open = index % 2 === 0 ? 101 : 100;
    const close = index % 2 === 0 ? 100 : 101;
    candles.push(candle(T0 + index * 900_000, open, 102, 99, close));
  }
  candles[candles.length - 1] = candle(T0 + 119 * 900_000, 98.8, 101.5, 98.9, 99.2);
  const range = snapshotWithCandles(candles);
  assert.equal(detectPotentialSetup(range)?.name, 'RANGE_TRADING');
  assert.equal(prescreenSnapshot(range).setup, 'RANGE_TRADING');

  const unavailable = snapshotWithCandles(candles.map((row, index) => index === 110 ? { ...row, high: undefined } : row));
  assert.equal(detectPotentialSetup(unavailable), null);
  assert.equal(prescreenSnapshot(unavailable).candidate, false);
  assert.ok(prescreenSnapshot(unavailable).reasons.includes('NO_SETUP'));
});

test('ENTRY TIMEFRAME POLICY: M1 admits with M15 context, but M15 alone never triggers', () => {
  const entry = risingSnapshot('ENTRYUSDT');
  const m15Context = flatSnapshot('CONTEXTUSDT').candlesByTimeframe['15'];
  const withContext = { ...entry, candlesByTimeframe: { '1': entry.candlesByTimeframe['1'], '15': m15Context } };
  const admitted = prescreenSnapshot(withContext);
  assert.equal(admitted.candidate, true);
  assert.equal(admitted.timeframe, '1');
  assert.equal(typeof admitted.evidence?.trigger, 'string');

  const m15Only = { ...entry, candlesByTimeframe: { '15': entry.candlesByTimeframe['15'] } };
  assert.equal(detectPotentialSetup(m15Only), null);
  assert.equal(prescreenSnapshot(m15Only).candidate, false);
});

test('ENTRY TIMEFRAME POLICY: unavailable M1/M3/M5 fails closed despite usable M15 context', () => {
  const snapshot = risingSnapshot('NOENTRYUSDT');
  const unavailable = { ...snapshot, candlesByTimeframe: { '1': snapshot.candlesByTimeframe['1'].slice(0, 5), '3': [], '5': [], '15': snapshot.candlesByTimeframe['15'] } };
  assert.equal(detectPotentialSetup(unavailable), null);
  const screen = prescreenSnapshot(unavailable);
  assert.equal(screen.candidate, false);
  assert.ok(screen.reasons.includes('INSUFFICIENT_ENTRY_CANDLES'));
});
