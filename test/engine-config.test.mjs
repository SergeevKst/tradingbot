import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError } from '../src/config/config-error.mjs';
import { DEFAULT_ENGINE_CONFIG, loadEngineConfig } from '../src/config/engine.mjs';

test('ENGINE_CONFIG: defaults are bounded and operator overrides are parsed', () => {
  assert.deepEqual(loadEngineConfig({}), DEFAULT_ENGINE_CONFIG);
  assert.deepEqual(loadEngineConfig({ PAPER_ENGINE_INTERVAL_MS: '1000', PAPER_ENGINE_TOP_N: '3', PAPER_ENGINE_SNAPSHOT_MAX_AGE_MS: '2000', PAPER_ENGINE_MAX_BACKOFF_MS: '3000', PAPER_ENGINE_MAX_CALLS_PER_HOUR: '2', PAPER_ENGINE_MAX_CALLS_PER_DAY: '5', PAPER_ENGINE_MAX_COST_PER_DAY: '12.5', PAPER_ENGINE_KILL_SWITCH_FILE: 'tmp/stop', PAPER_ENGINE_SCRIPTED_TRADER_FILE: 'tmp/sequence.json', DEMO_CONTROLLED_VERDICT_FILE: 'tmp/controlled.json' }), { intervalMs: 1000, topN: 3, snapshotMaxAgeMs: 2000, maxBackoffMs: 3000, maxCallsPerHour: 2, maxCallsPerDay: 5, maxCostPerDay: 12.5, killSwitchFile: 'tmp/stop', scriptedTraderFile: 'tmp/sequence.json', demoControlledVerdictFile: 'tmp/controlled.json', callPurpose: 'ops', testMaxCallsPerDay: 5, opsMaxCallsPerDay: 0, maxEntryCallsPerDay: 0, entryMinSpacingMs: 900000, preScreenEnabled: true, fingerprintFile: 'data/paper/ai-fingerprints.json', universeRefreshMs: 1800000, minTurnover24hUsd: 50000000 });
});

test('ENGINE_CONFIG: rejects unsafe cadence and an empty kill-switch path', () => {
  assert.throws(() => loadEngineConfig({ PAPER_ENGINE_INTERVAL_MS: '9' }), ConfigError);
  assert.throws(() => loadEngineConfig({ PAPER_ENGINE_KILL_SWITCH_FILE: '  ' }), ConfigError);
});

test('DEMO OPS: purpose, gating and universe keys parse with safe defaults', () => {
  const config = loadEngineConfig({ PAPER_ENGINE_CALL_PURPOSE: 'test', PAPER_ENGINE_PRESCREEN_ENABLED: 'false', PAPER_ENGINE_UNIVERSE_REFRESH_MS: '60000', PAPER_ENGINE_MIN_TURNOVER_24H_USD: '1000', PAPER_ENGINE_FINGERPRINT_FILE: 'tmp/fp.json', PAPER_ENGINE_ENTRY_MIN_SPACING_MS: '0' });
  assert.equal(config.callPurpose, 'test');
  assert.equal(config.preScreenEnabled, false);
  assert.equal(config.universeRefreshMs, 60_000);
  assert.equal(config.minTurnover24hUsd, 1000);
  assert.equal(config.fingerprintFile, 'tmp/fp.json');
  assert.equal(config.entryMinSpacingMs, 0);
});

test('DEMO OPS: budget sub-caps stay inside the global cap; bad splits fail closed', () => {
  // Owner budget v1.3 envelope: 100/day global, 5 test, 95 ops, 80 entry.
  const budget = loadEngineConfig({ PAPER_ENGINE_MAX_CALLS_PER_DAY: '100', PAPER_ENGINE_MAX_CALLS_PER_HOUR: '15', PAPER_ENGINE_MAX_ENTRY_CALLS_PER_DAY: '80', PAPER_ENGINE_TEST_MAX_CALLS_PER_DAY: '5' });
  assert.equal(budget.maxCallsPerDay, 100);
  assert.equal(budget.testMaxCallsPerDay, 5);
  assert.equal(budget.opsMaxCallsPerDay, 95);
  assert.equal(budget.maxEntryCallsPerDay, 80);
  assert.equal(budget.maxCostPerDay, 100_000, 'cost cap is owner-gated; default unchanged');
  // A configured test share larger than the global cap is nonsense: the lanes
  // clamp so their sum never exceeds the global cap (ops 0, test = the total).
  const tight = loadEngineConfig({ PAPER_ENGINE_MAX_CALLS_PER_DAY: '3', PAPER_ENGINE_TEST_MAX_CALLS_PER_DAY: '5' });
  assert.equal(tight.testMaxCallsPerDay, 3);
  assert.equal(tight.opsMaxCallsPerDay, 0);
  // An explicit entry share beyond the ops share fails closed.
  assert.throws(() => loadEngineConfig({ PAPER_ENGINE_MAX_CALLS_PER_DAY: '10', PAPER_ENGINE_TEST_MAX_CALLS_PER_DAY: '2', PAPER_ENGINE_MAX_ENTRY_CALLS_PER_DAY: '9' }), ConfigError);
  // Unknown purposes are refused, not defaulted.
  assert.throws(() => loadEngineConfig({ PAPER_ENGINE_CALL_PURPOSE: 'live' }), ConfigError);
});
