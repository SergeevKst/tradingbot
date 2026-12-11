#!/usr/bin/env node
/** launchd child supervisor for the DEMO loop; independent from Hermes/AI. */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { loadConfig } from '../src/config/env.mjs';
import { createJournal, createJournalEvent, JOURNAL_EVENT } from '../src/state/journal.mjs';
import { isDemoLoopHeartbeatFresh, isDemoLoopStartupGraceActive } from '../src/ops/demo-watchdog.mjs';

const RESTART_DELAY_MS = 5_000;
const WATCHDOG_POLL_MS = 15_000;
const WATCHDOG_GRACE_MS = 15_000;
const config = loadConfig();
if (config.tradingMode !== 'DEMO') throw new Error('demo supervisor requires TRADING_MODE=DEMO.');
const journal = createJournal({ filePath: `${config.paper.journalFile}.demo` });
let stopping = false;
let child = null;

async function recordExit(reason, metadata = {}) {
  await journal.record(createJournalEvent({ eventType: JOURNAL_EVENT.PROCESS_EXIT, reason, metadata })).catch(() => {});
}

async function readHeartbeat() {
  try { return JSON.parse(await readFile('data/paper/ops-heartbeat.json', 'utf8')); } catch { return null; }
}

async function run() {
  while (!stopping) {
    child = spawn(process.execPath, ['--env-file=.env', 'scripts/demo_loop.mjs'], { stdio: 'inherit', shell: false });
    const childPid = child.pid;
    const startedAt = Date.now();
    const maxAgeMs = Math.max(config.engine.maxBackoffMs + config.engine.intervalMs + 30_000, 120_000);
    let watchdogBusy = false;
    let watchdogTriggered = false;
    const watchdog = setInterval(() => {
      void (async () => {
        if (watchdogBusy || watchdogTriggered || stopping || child === null || child.pid !== childPid) return;
        watchdogBusy = true;
        try {
          const heartbeat = await readHeartbeat();
          const now = Date.now();
          if (isDemoLoopStartupGraceActive(heartbeat, { pid: childPid, startedAt, now, maxAgeMs })) return;
          if (isDemoLoopHeartbeatFresh(heartbeat, { pid: childPid, now, maxAgeMs })) return;
          watchdogTriggered = true;
          const ageMs = heartbeat ? Date.now() - Date.parse(heartbeat.lastCycleAt) : null;
          console.error('[demo-supervisor] child heartbeat stale; terminating hung child', { childPid, ageMs, maxAgeMs });
          await recordExit('DEMO_LOOP_HUNG', { childPid, ageMs, maxAgeMs });
          child.kill('SIGTERM');
          setTimeout(() => { if (child !== null && child.pid === childPid) child.kill('SIGKILL'); }, WATCHDOG_GRACE_MS).unref();
        } finally { watchdogBusy = false; }
      })();
    }, WATCHDOG_POLL_MS);
    watchdog.unref();
    const outcome = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    clearInterval(watchdog);
    child = null;
    await recordExit(stopping ? 'SUPERVISOR_STOP' : 'DEMO_LOOP_EXIT', outcome);
    if (!stopping && outcome.code !== 0) {
      const heartbeat = await readHeartbeat();
      if (heartbeat?.pid !== childPid) {
        console.error('[demo-supervisor] child exited without owning heartbeat; stopping to avoid an unsafe restart loop', { childPid, outcome });
        await recordExit('DEMO_LOCK_OR_STARTUP_BLOCKED', { childPid, ...outcome });
        stopping = true;
        break;
      }
    }
    if (!stopping) await new Promise((resolve) => setTimeout(resolve, RESTART_DELAY_MS));
  }
}

async function stop(signal) {
  stopping = true;
  if (child !== null) child.kill(signal);
  await recordExit('SUPERVISOR_SIGNAL', { signal });
}
process.once('SIGTERM', () => { void stop('SIGTERM'); });
process.once('SIGINT', () => { void stop('SIGINT'); });
await run();
