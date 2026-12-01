/** Configuration for the PAPER-only continuous engine loop. */
import { ConfigError } from './config-error.mjs';
import { parseNumber } from './parse.mjs';

export const DEFAULT_ENGINE_CONFIG = Object.freeze({
  intervalMs: 60_000,
  topN: 10,
  snapshotMaxAgeMs: 30_000,
  maxBackoffMs: 900_000,
  killSwitchFile: 'data/paper/KILL_SWITCH',
  scriptedTraderFile: '',
});

export function loadEngineConfig(env = process.env) {
  const intervalMs = parseNumber(env.PAPER_ENGINE_INTERVAL_MS, { field: 'PAPER_ENGINE_INTERVAL_MS', fallback: DEFAULT_ENGINE_CONFIG.intervalMs, min: 1_000, max: 3_600_000, integer: true });
  const topN = parseNumber(env.PAPER_ENGINE_TOP_N, { field: 'PAPER_ENGINE_TOP_N', fallback: DEFAULT_ENGINE_CONFIG.topN, min: 1, max: 20, integer: true });
  const snapshotMaxAgeMs = parseNumber(env.PAPER_ENGINE_SNAPSHOT_MAX_AGE_MS, { field: 'PAPER_ENGINE_SNAPSHOT_MAX_AGE_MS', fallback: DEFAULT_ENGINE_CONFIG.snapshotMaxAgeMs, min: 1_000, max: 3_600_000, integer: true });
  const maxBackoffMs = parseNumber(env.PAPER_ENGINE_MAX_BACKOFF_MS, { field: 'PAPER_ENGINE_MAX_BACKOFF_MS', fallback: DEFAULT_ENGINE_CONFIG.maxBackoffMs, min: intervalMs, max: 86_400_000, integer: true });
  const killSwitchFile = String(env.PAPER_ENGINE_KILL_SWITCH_FILE ?? DEFAULT_ENGINE_CONFIG.killSwitchFile).trim();
  const scriptedTraderFile = String(env.PAPER_ENGINE_SCRIPTED_TRADER_FILE ?? DEFAULT_ENGINE_CONFIG.scriptedTraderFile).trim();
  if (killSwitchFile === '') throw new ConfigError('PAPER_ENGINE_KILL_SWITCH_FILE must not be empty', { field: 'PAPER_ENGINE_KILL_SWITCH_FILE' });
  return Object.freeze({ intervalMs, topN, snapshotMaxAgeMs, maxBackoffMs, killSwitchFile, scriptedTraderFile });
}
