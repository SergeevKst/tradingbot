#!/usr/bin/env node
/**
 * AC1 offline replay: run the SAME market-data sequence through the OLD path
 * (every cycle asks the Trader) and the NEW path (pre-screen + fingerprint +
 * cooldown gate) and print the call-count comparison. No network, no provider:
 * the "Trader" here is a counter. This is the evidence for ">=80% skip rate on
 * unchanged/low-change states" — the gate never calls the model for a state it
 * already analyzed or that shows no deterministic setup.
 *
 * Usage: node scripts/ai_gate_replay.mjs [--cycles N] [--seed S]
 */
import { createMarketGate, createFingerprintStore } from '../src/ai/market-gate.mjs';
import { selectTopUsdtPerpetuals } from '../src/market/top-universe.mjs';

const args = process.argv.slice(2);
const read = (flag, fallback) => {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] !== undefined ? Number(args[index + 1]) : fallback;
};
const cycles = read('--cycles', 120);
const seed = read('--seed', 7);

// Deterministic pseudo-market: 10 symbols; 8 flat/no-setup, 1 trending (rare
// bucket crossings), 1 volatile-but-illiquid. A fresh 1-minute clock step per
// cycle reproduces the 60s scan cadence.
let state = seed;
function rand() {
  state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
  return state / 2 ** 31;
}
const universe = selectTopUsdtPerpetuals(Array.from({ length: 40 }, (_, index) => ({
  symbol: `${['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'SUI', 'APT'][index % 10]}USDT`,
  turnover24h: String((index + 1) * 1e9),
  status: 'Trading',
})), 10, { minTurnover24hUsd: 50e6 });

function candlesFor(symbol, cycle) {
  const rows = [];
  let price = 100;
  const trending = symbol === 'BTCUSDT';
  const drift = trending ? 0.0012 : (rand() - 0.5) * 0.0004;
  for (let index = 0; index < 140; index += 1) {
    const open = price;
    // A slow random walk layered on the trend so the fingerprint crosses a
    // bucket only occasionally, like a real 60s series.
    price = price * (1 + drift + (index > 140 - 3 ? (rand() - 0.5) * 0.0006 : 0));
    rows.push({ startTime: cycle * 60_000 + index * 900_000, open, high: Math.max(open, price) * 1.0004, low: Math.min(open, price) * 0.9996, close: price, volume: 100, turnover: price * 100 });
  }
  return rows;
}

function snapshotFor(symbol, cycle) {
  const rows = candlesFor(symbol, cycle);
  const last = rows.at(-1).close;
  return {
    symbol, timestamp: new Date(cycle * 60_000).toISOString(), lastPrice: last, markPrice: last,
    bid: last * 0.9999, ask: last * 1.0001, volume: 1e6, fundingRate: 0.00005,
    turnover24hUsd: symbol === 'APTUSDT' ? 1e6 : 5e9,
    candlesByTimeframe: { '15': rows }, candleTimeframe: '15', candles: rows,
  };
}

// Sequence once, identically, for both paths.
const sequence = Array.from({ length: cycles }, (_, cycle) => universe.map((symbol) => snapshotFor(symbol, cycle)));

let oldCalls = 0;
for (let cycle = 0; cycle < cycles; cycle += 1) oldCalls += 1; // old path: one Trader ask per cycle

const storeFile = `${process.env.TMPDIR ?? '/tmp'}/ai-gate-replay-store-${process.pid}.json`;
const now = { value: Date.UTC(2026, 0, 1) };
const gate = createMarketGate({
  store: createFingerprintStore(storeFile, { now: () => now.value }),
  limits: { entryMinSpacingMs: 900_000 },
  now: () => now.value,
});
let newCalls = 0;
const skipReasons = {};
for (let cycle = 0; cycle < cycles; cycle += 1) {
  now.value += 60_000;
  const { candidates, skipped } = await gate.evaluateEntry(sequence[cycle]);
  if (candidates.length > 0) {
    newCalls += 1;
    await gate.commitEntry(candidates);
  }
  for (const skip of skipped) skipReasons[skip.reason] = (skipReasons[skip.reason] ?? 0) + 1;
}
const fs = await import('node:fs/promises');
await fs.rm(storeFile, { force: true });

const skipRate = 1 - (newCalls / oldCalls);
process.stdout.write(`${JSON.stringify({
  cycles,
  universe,
  old_path: { trader_calls: oldCalls, note: 'one Trader ask every 60s cycle regardless of market state' },
  new_path: { trader_calls: newCalls, skipReasons },
  skip_rate: Math.round(skipRate * 10000) / 10000,
  meets_ac1_target: skipRate >= 0.8,
}, null, 2)}\n`);
