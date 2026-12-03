/** Configuration for the PAPER-only continuous engine loop. */
import { ConfigError } from './config-error.mjs';
import { parseBoolean, parseEnum, parseNumber } from './parse.mjs';

export const DEFAULT_ENGINE_CONFIG = Object.freeze({
  intervalMs: 60_000,
  topN: 10,
  snapshotMaxAgeMs: 30_000,
  maxBackoffMs: 900_000,
  // Demo budget v1.2 (owner-approved 2026-12-03, supersedes the original card's
  // 30/day): GLOBAL caps, split WITHIN the total as entry 80 / service reserve
  // 15 / test 5. maxCostPerDay is deliberately UNCHANGED (100k estimated
  // tokens) — the owner must approve any cost-cap raise separately; the limit
  // audit in the PR notes states the minimum change for a full 100 calls.
  maxCallsPerDay: 100,
  maxCallsPerHour: 15,
  maxCostPerDay: 100_000,
  killSwitchFile: 'data/paper/KILL_SWITCH',
  scriptedTraderFile: '',
  demoControlledVerdictFile: '',
  // AC7 purpose routing (owner correction 2026-12-03): no total increase —
  // ops + test sub-caps live INSIDE maxCallsPerDay; unused test never transfers.
  callPurpose: 'ops',
  testMaxCallsPerDay: 5,
  opsMaxCallsPerDay: 95,
  // Goal 5 (v1.2): entry-analysis share; the service reserve is the implicit
  // remainder opsMaxCallsPerDay - maxEntryCallsPerDay (100-5-80 = 15).
  maxEntryCallsPerDay: 80,
  // Event-driven throttle: a per-symbol cooldown between entry analyses (the
  // fingerprint skip is the primary reducer; this bounds worst-case bursts).
  entryMinSpacingMs: 900_000,
  // Event-driven AI gating: deterministic pre-screen + per-symbol fingerprint.
  preScreenEnabled: true,
  fingerprintFile: 'data/paper/ai-fingerprints.json',
  // Dynamic TOP-10 universe refresh: 30 minutes between re-rankings, and a
  // deterministic 24h quote-turnover floor that excludes illiquid listings.
  universeRefreshMs: 1_800_000,
  minTurnover24hUsd: 50_000_000,
});

export function loadEngineConfig(env = process.env) {
  const intervalMs = parseNumber(env.PAPER_ENGINE_INTERVAL_MS, { field: 'PAPER_ENGINE_INTERVAL_MS', fallback: DEFAULT_ENGINE_CONFIG.intervalMs, min: 1_000, max: 3_600_000, integer: true });
  const topN = parseNumber(env.PAPER_ENGINE_TOP_N, { field: 'PAPER_ENGINE_TOP_N', fallback: DEFAULT_ENGINE_CONFIG.topN, min: 1, max: 20, integer: true });
  const snapshotMaxAgeMs = parseNumber(env.PAPER_ENGINE_SNAPSHOT_MAX_AGE_MS, { field: 'PAPER_ENGINE_SNAPSHOT_MAX_AGE_MS', fallback: DEFAULT_ENGINE_CONFIG.snapshotMaxAgeMs, min: 1_000, max: 3_600_000, integer: true });
  const maxBackoffMs = parseNumber(env.PAPER_ENGINE_MAX_BACKOFF_MS, { field: 'PAPER_ENGINE_MAX_BACKOFF_MS', fallback: DEFAULT_ENGINE_CONFIG.maxBackoffMs, min: intervalMs, max: 86_400_000, integer: true });
  const maxCallsPerHour = parseNumber(env.PAPER_ENGINE_MAX_CALLS_PER_HOUR, { field: 'PAPER_ENGINE_MAX_CALLS_PER_HOUR', fallback: DEFAULT_ENGINE_CONFIG.maxCallsPerHour, min: 0, max: 10_000, integer: true });
  const maxCallsPerDay = parseNumber(env.PAPER_ENGINE_MAX_CALLS_PER_DAY, { field: 'PAPER_ENGINE_MAX_CALLS_PER_DAY', fallback: DEFAULT_ENGINE_CONFIG.maxCallsPerDay, min: 0, max: 100_000, integer: true });
  const maxCostPerDay = parseNumber(env.PAPER_ENGINE_MAX_COST_PER_DAY, { field: 'PAPER_ENGINE_MAX_COST_PER_DAY', fallback: DEFAULT_ENGINE_CONFIG.maxCostPerDay, min: 0, max: 1_000_000_000 });
  const killSwitchFile = String(env.PAPER_ENGINE_KILL_SWITCH_FILE ?? DEFAULT_ENGINE_CONFIG.killSwitchFile).trim();
  const scriptedTraderFile = String(env.PAPER_ENGINE_SCRIPTED_TRADER_FILE ?? DEFAULT_ENGINE_CONFIG.scriptedTraderFile).trim();
  const demoControlledVerdictFile = String(env.DEMO_CONTROLLED_VERDICT_FILE ?? DEFAULT_ENGINE_CONFIG.demoControlledVerdictFile).trim();
  // Demo-ops v1: purpose routing, event gating and universe refresh. All new
  // keys have safe defaults; the global daily cap above is NOT relaxed.
  const callPurpose = parseEnum(env.PAPER_ENGINE_CALL_PURPOSE, { field: 'PAPER_ENGINE_CALL_PURPOSE', allowed: ['ops', 'test'], fallback: DEFAULT_ENGINE_CONFIG.callPurpose });
  // Sub-caps must fit INSIDE the global cap (no total increase). An explicitly
  // configured inconsistency throws; a default inconsistency (small global cap)
  // clamps, so existing MAX_CALLS_PER_DAY overrides keep working.
  const opsMaxCallsPerDay = Math.max(0, maxCallsPerDay - (env.PAPER_ENGINE_TEST_MAX_CALLS_PER_DAY === undefined ? Math.min(DEFAULT_ENGINE_CONFIG.testMaxCallsPerDay, maxCallsPerDay) : parseNumber(env.PAPER_ENGINE_TEST_MAX_CALLS_PER_DAY, { field: 'PAPER_ENGINE_TEST_MAX_CALLS_PER_DAY', fallback: DEFAULT_ENGINE_CONFIG.testMaxCallsPerDay, min: 0, max: 100_000, integer: true })));
  const testMaxCallsPerDay = maxCallsPerDay - opsMaxCallsPerDay;
  const explicitEntryCap = env.PAPER_ENGINE_MAX_ENTRY_CALLS_PER_DAY !== undefined;
  const maxEntryCallsPerDay = explicitEntryCap
    ? parseNumber(env.PAPER_ENGINE_MAX_ENTRY_CALLS_PER_DAY, { field: 'PAPER_ENGINE_MAX_ENTRY_CALLS_PER_DAY', fallback: DEFAULT_ENGINE_CONFIG.maxEntryCallsPerDay, min: 0, max: 100_000, integer: true })
    : Math.min(DEFAULT_ENGINE_CONFIG.maxEntryCallsPerDay, opsMaxCallsPerDay);
  if (explicitEntryCap && maxEntryCallsPerDay > opsMaxCallsPerDay) throw new ConfigError('PAPER_ENGINE_MAX_ENTRY_CALLS_PER_DAY must not exceed the ops share of the daily cap', { field: 'PAPER_ENGINE_MAX_ENTRY_CALLS_PER_DAY' });
  const entryMinSpacingMs = parseNumber(env.PAPER_ENGINE_ENTRY_MIN_SPACING_MS, { field: 'PAPER_ENGINE_ENTRY_MIN_SPACING_MS', fallback: DEFAULT_ENGINE_CONFIG.entryMinSpacingMs, min: 0, max: 86_400_000, integer: true });
  const preScreenEnabled = parseBoolean(env.PAPER_ENGINE_PRESCREEN_ENABLED, { field: 'PAPER_ENGINE_PRESCREEN_ENABLED', fallback: DEFAULT_ENGINE_CONFIG.preScreenEnabled });
  const fingerprintFile = String(env.PAPER_ENGINE_FINGERPRINT_FILE ?? DEFAULT_ENGINE_CONFIG.fingerprintFile).trim();
  const universeRefreshMs = parseNumber(env.PAPER_ENGINE_UNIVERSE_REFRESH_MS, { field: 'PAPER_ENGINE_UNIVERSE_REFRESH_MS', fallback: DEFAULT_ENGINE_CONFIG.universeRefreshMs, min: 60_000, max: 86_400_000, integer: true });
  const minTurnover24hUsd = parseNumber(env.PAPER_ENGINE_MIN_TURNOVER_24H_USD, { field: 'PAPER_ENGINE_MIN_TURNOVER_24H_USD', fallback: DEFAULT_ENGINE_CONFIG.minTurnover24hUsd, min: 0, max: 1_000_000_000_000_000 });
  if (killSwitchFile === '') throw new ConfigError('PAPER_ENGINE_KILL_SWITCH_FILE must not be empty', { field: 'PAPER_ENGINE_KILL_SWITCH_FILE' });
  if (fingerprintFile === '') throw new ConfigError('PAPER_ENGINE_FINGERPRINT_FILE must not be empty', { field: 'PAPER_ENGINE_FINGERPRINT_FILE' });
  return Object.freeze({
    intervalMs, topN, snapshotMaxAgeMs, maxBackoffMs, maxCallsPerHour, maxCallsPerDay, maxCostPerDay,
    killSwitchFile, scriptedTraderFile, demoControlledVerdictFile,
    callPurpose, testMaxCallsPerDay, opsMaxCallsPerDay, maxEntryCallsPerDay, entryMinSpacingMs,
    preScreenEnabled, fingerprintFile, universeRefreshMs, minTurnover24hUsd,
  });
}
