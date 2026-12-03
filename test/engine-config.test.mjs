import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError } from '../src/config/config-error.mjs';
import { DEFAULT_ENGINE_CONFIG, loadEngineConfig } from '../src/config/engine.mjs';

test('ENGINE_CONFIG: defaults are bounded and operator overrides are parsed', () => {
  assert.deepEqual(loadEngineConfig({}), DEFAULT_ENGINE_CONFIG);
  assert.deepEqual(loadEngineConfig({ PAPER_ENGINE_INTERVAL_MS: '1000', PAPER_ENGINE_TOP_N: '3', PAPER_ENGINE_SNAPSHOT_MAX_AGE_MS: '2000', PAPER_ENGINE_MAX_BACKOFF_MS: '3000', PAPER_ENGINE_MAX_CALLS_PER_HOUR: '2', PAPER_ENGINE_MAX_CALLS_PER_DAY: '5', PAPER_ENGINE_MAX_COST_PER_DAY: '12.5', PAPER_ENGINE_KILL_SWITCH_FILE: 'tmp/stop', PAPER_ENGINE_SCRIPTED_TRADER_FILE: 'tmp/sequence.json', DEMO_CONTROLLED_VERDICT_FILE: 'tmp/controlled.json' }), { intervalMs: 1000, topN: 3, snapshotMaxAgeMs: 2000, maxBackoffMs: 3000, maxCallsPerHour: 2, maxCallsPerDay: 5, maxCostPerDay: 12.5, killSwitchFile: 'tmp/stop', scriptedTraderFile: 'tmp/sequence.json', demoControlledVerdictFile: 'tmp/controlled.json' });
});

test('ENGINE_CONFIG: rejects unsafe cadence and an empty kill-switch path', () => {
  assert.throws(() => loadEngineConfig({ PAPER_ENGINE_INTERVAL_MS: '9' }), ConfigError);
  assert.throws(() => loadEngineConfig({ PAPER_ENGINE_KILL_SWITCH_FILE: '  ' }), ConfigError);
});
