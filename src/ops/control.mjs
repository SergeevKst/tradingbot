/**
 * File-backed DEMO operations surface (Demo-ops v1, goal 1).
 *
 * The Hermes Telegram dispatcher drives the loop through deterministic CLI
 * entry points; every piece of control state is a FILE, so it survives a loop
 * restart and is auditable without touching process memory (owner standing
 * rule from r4: no in-memory-only control state).
 *
 *   data/paper/KILL_SWITCH      existing kill-switch semantics, WRAPPED not
 *                             duplicated: armed = file exists (the DEMO loop
 *                             already re-checks this path every cycle via
 *                             createDemoKillSwitchRefresh).
 *   data/paper/OPS_PAUSE      operator pause: stops new entries and AI calls
 *                             while the deterministic plan protection keeps
 *                             running. Removed by ops:resume.
 *   data/paper/ops-heartbeat.json  the loop's per-cycle snapshot (PID, start,
 *                             universe, positions/orders summary, budget).
 *                             Read-mostly ops:status never contacts the
 *                             exchange; it reports the loop's own durable view.
 *
 * Nothing here writes the journal, places orders, or reads credentials.
 *
 * @module ops/control
 */
import { ConfigError } from '../config/config-error.mjs';
import { ensureDirectory, fileExists, readJson, removeFile, writeJsonAtomic } from '../state/jsonl-file.mjs';

export const OPS_FILES = Object.freeze({
  pauseFile: 'data/paper/OPS_PAUSE',
  heartbeatFile: 'data/paper/ops-heartbeat.json',
});

/** Heartbeat schema tag so a stale/foreign file is ignored, not trusted. */
export const HEARTBEAT_SCHEMA = 'demo-ops-heartbeat-v1';

function jsonNow(now) {
  return new Date(typeof now === 'number' ? now : Date.now()).toISOString();
}

async function writeMarker(filePath, payload, now) {
  await ensureDirectory(`${filePath}.sentinel`);
  await writeJsonAtomic(filePath, JSON.stringify({ at: jsonNow(now), ...payload }));
  return { ok: true, file: filePath };
}

/** @returns {Promise<boolean>} true when the file exists (armed). */
export async function readMarker(filePath) {
  const parsed = await readJson(filePath).catch(() => null);
  return parsed !== null ? parsed : null;
}

export function createOpsControl(options = {}) {
  const pauseFile = typeof options.pauseFile === 'string' && options.pauseFile !== '' ? options.pauseFile : OPS_FILES.pauseFile;
  const killSwitchFile = typeof options.killSwitchFile === 'string' && options.killSwitchFile !== '' ? options.killSwitchFile : 'data/paper/KILL_SWITCH';
  const heartbeatFile = typeof options.heartbeatFile === 'string' && options.heartbeatFile !== '' ? options.heartbeatFile : OPS_FILES.heartbeatFile;
  const now = options.now ?? (() => Date.now());
  if (killSwitchFile === pauseFile) throw new ConfigError('ops control: pause and kill-switch files must differ', { field: 'killSwitchFile' });

  return Object.freeze({
    paths: Object.freeze({ pauseFile, killSwitchFile, heartbeatFile }),

    /** Gate passed to the engine as `paused`: purely a file check. */
    async isPaused() {
      return fileExists(pauseFile);
    },
    async isKillArmed() {
      return fileExists(killSwitchFile);
    },

    async pause(reason = 'operator') {
      return writeMarker(pauseFile, { kind: 'OPS_PAUSE', reason: String(reason).slice(0, 200) }, now());
    },
    async resume() {
      await removeFile(pauseFile);
      return { ok: true, file: pauseFile, removed: true };
    },
    /**
     * Kill parity (AC4): writing the SAME file the existing
     * createDemoKillSwitchRefresh already watches. No second switch is created;
     * releasing a kill stays a manual `rm` of that file, exactly as today.
     */
    async kill(reason = 'operator') {
      return writeMarker(killSwitchFile, { kind: 'KILL_SWITCH', reason: String(reason).slice(0, 200) }, now());
    },

    async heartbeat(payload) {
      await writeJsonAtomic(heartbeatFile, JSON.stringify({ schema: HEARTBEAT_SCHEMA, writtenAt: jsonNow(now()), ...payload }));
      return heartbeatFile;
    },
    /** A corrupt or foreign-version heartbeat yields null: status says LOOP_STALE. */
    async readHeartbeat() {
      const parsed = await readJson(heartbeatFile).catch(() => null);
      if (!parsed || typeof parsed !== 'object' || parsed.schema !== HEARTBEAT_SCHEMA) return null;
      return parsed;
    },
  });
}

/**
 * Assemble the ops:status document from durable local artifacts only:
 * control files + heartbeat + journal tail. The caller injects the journal
 * events so this module stays free of any particular journal instance.
 *
 * Decision labeling (goal 1): 'genuine' = telemetry cost.spent and not a
 * controlled origin; 'controlled' = the controlled DEMO evidence source;
 * 'refused' = locally refused attempt (spent:false, budget/skip reason).
 *
 * @param {{ events: readonly object[], control: ReturnType<typeof createOpsControl>, now?: () => number, limit?: number }} input
 */
export async function buildOpsStatus({ events, control, now = () => Date.now(), limit = 10 }) {
  const heartbeat = await control.readHeartbeat();
  const paused = await control.isPaused();
  const killArmed = await control.isKillArmed();
  const day = new Date(now()).toISOString().slice(0, 10);
  const todays = (events ?? []).filter((event) => typeof event?.timestamp === 'string' && event.timestamp.startsWith(day));
  const spentCalls = todays.filter((event) => event.eventType === 'AI_DECISION_CALL' && event.metadata?.cost?.spent === true);
  const genuine = spentCalls.filter((event) => event.metadata?.origin !== 'controlled' && event.metadata?.controlled_test_decision !== true);
  const controlled = spentCalls.filter((event) => event.metadata?.origin === 'controlled' || event.metadata?.controlled_test_decision === true);
  const dailyCalls = spentCalls.length;
  const label = (event) => (event.metadata?.cost?.spent === true
    ? (event.metadata?.origin === 'controlled' || event.metadata?.controlled_test_decision === true ? 'controlled' : 'genuine')
    : 'refused');
  const decisions = (events ?? [])
    .filter((event) => event.eventType === 'AI_DECISION_CALL' || event.eventType === 'TRADE_PLAN_ACTION' || event.eventType === 'POSITION_CLOSED')
    .slice(-limit)
    .map((event) => ({
      timestamp: event.timestamp,
      eventType: event.eventType,
      symbol: event.symbol ?? null,
      reason: event.reason ?? null,
      label: event.eventType === 'AI_DECISION_CALL' ? label(event) : null,
      purpose: event.metadata?.purpose ?? null,
      call_kind: event.metadata?.call_kind ?? null,
    }));
  const nowMs = now();
  const alive = heartbeat?.pid !== undefined && isPidAlive(heartbeat.pid);
  return Object.freeze({
    ok: true,
    generatedAt: new Date(nowMs).toISOString(),
    loop: heartbeat === null
      ? { status: 'NO_HEARTBEAT' }
      : {
        status: alive ? 'RUNNING' : 'STALE',
        pid: heartbeat.pid ?? null,
        startedAt: heartbeat.startedAt ?? null,
        uptimeMs: typeof heartbeat.startedAt === 'string' ? Math.max(0, nowMs - Date.parse(heartbeat.startedAt)) : null,
        lastCycleAt: heartbeat.lastCycleAt ?? null,
        lastCycleStatus: heartbeat.lastCycleStatus ?? null,
        universe: heartbeat.universe ?? null,
        positions: heartbeat.positions ?? null,
        workingOrders: heartbeat.workingOrders ?? null,
        equity: heartbeat.equity ?? null,
        trader: heartbeat.trader ?? null,
      },
    controls: { paused, killArmed },
    budget: {
      dateUtc: day,
      spentCallsToday: dailyCalls,
      genuineCallsToday: genuine.length,
      controlledEntriesToday: controlled.length,
      dailyCostTokens: spentCalls.reduce((sum, event) => sum + Number(event.metadata?.cost?.input ?? 0) + Number(event.metadata?.cost?.output ?? 0), 0),
    },
    decisions,
  });
}

/** Same liveness probe the control store uses: signal 0, EPERM counts as alive. */
function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}
