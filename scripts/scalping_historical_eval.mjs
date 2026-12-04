#!/usr/bin/env node
/**
 * Offline, chronological diagnostic evaluation for the Demo scalping gate.
 * Input is a committed raw Bybit public-kline response; this script has no
 * network, credentials, exchange or order path.
 */
import { readFile } from 'node:fs/promises';
import { detectPotentialSetup } from '../src/ai/market-gate.mjs';

const INPUT = new URL('../data/backtest/btcusdt-bybit-linear-2024-01-01-15m.json', import.meta.url);
const raw = JSON.parse(await readFile(INPUT, 'utf8'));
if (raw?.retCode !== 0 || !Array.isArray(raw?.result?.list)) throw new Error('expected recorded successful Bybit V5 kline response');
const candles = raw.result.list.map(([t, o, h, l, c, v]) => ({ startTime: Number(t), open: Number(o), high: Number(h), low: Number(l), close: Number(c), volume: Number(v) })).sort((a, b) => a.startTime - b.startTime);
const split = Math.floor(candles.length * 2 / 3);
const feeRate = 0.001; // existing Demo configured conservative 0.1% per side
const spreadBps = 1;
const slippageBps = 1;
const horizonBars = 4;
const outcomes = [];
for (let index = Math.max(split, 30); index + horizonBars < candles.length; index += 1) {
  // Strict decision boundary: the candle at `index` and all later candles are
  // excluded from the request-shaped input. They are outcome-only data.
  const known = candles.slice(0, index);
  const last = known.at(-1).close;
  const setup = detectPotentialSetup({ lastPrice: last, markPrice: last, bid: last * 0.99995, ask: last * 1.00005, turnover24hUsd: 1e9, fundingRate: 0, candleTimeframe: '15', candles: known, candlesByTimeframe: { '15': known } }, { historicalEvaluation: true, entryTimeframes: ['15'] });
  if (!setup) continue;
  const exit = candles[index + horizonBars - 1].close;
  const gross = (exit - last) / last * (setup.direction === 'LONG' ? 1 : -1);
  const costs = 2 * feeRate + (spreadBps + slippageBps) / 10_000;
  outcomes.push({ decision_time: new Date(known.at(-1).startTime).toISOString(), setup: setup.name, direction: setup.direction, gross_return: gross, net_after_assumed_costs: gross - costs });
}
const positive = outcomes.filter((row) => row.net_after_assumed_costs > 0).length;
const meanNet = outcomes.length ? outcomes.reduce((sum, row) => sum + row.net_after_assumed_costs, 0) / outcomes.length : null;
console.log(JSON.stringify({
  provenance: 'Committed Bybit V5 public linear BTCUSDT 15-minute response, requested 2024-01-01T00:00:00Z..2024-01-11T00:00:00Z; raw response retained verbatim.',
  bars: candles.length,
  chronological_split: { calibration_only_bars: split, held_out_evaluation_bars: candles.length - split, policy: 'static observable rules; no parameter fitting or result-driven selection' },
  no_future_data: 'Each decision uses candles.slice(0,index); candle[index] and later are outcome-only.',
  assumptions: { fee_per_side: feeRate, spread_bps: spreadBps, slippage_bps: slippageBps, horizon_bars: horizonBars, interval: '15m' },
  result: { candidates: outcomes.length, positive_after_assumed_costs: positive, mean_net_after_assumed_costs: meanNet, first_five: outcomes.slice(0, 5) },
  limitations: 'OHLCV cannot reconstruct intrabar fills, queue position, changing spread, liquidation, funding, or live execution. This diagnostic is not a profitability claim.'
}, null, 2));
