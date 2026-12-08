#!/usr/bin/env node
/** launchd child supervisor for the DEMO loop; independent from Hermes/AI. */
import { spawn } from 'node:child_process';
import { loadConfig } from '../src/config/env.mjs';
import { createJournal, createJournalEvent, JOURNAL_EVENT } from '../src/state/journal.mjs';

const RESTART_DELAY_MS = 5_000;
const config = loadConfig();
if (config.tradingMode !== 'DEMO') throw new Error('demo supervisor requires TRADING_MODE=DEMO.');
const journal = createJournal({ filePath: `${config.paper.journalFile}.demo` });
let stopping = false;
let child = null;

async function recordExit(reason, metadata = {}) {
  await journal.record(createJournalEvent({ eventType: JOURNAL_EVENT.PROCESS_EXIT, reason, metadata })).catch(() => {});
}

async function run() {
  while (!stopping) {
    child = spawn(process.execPath, ['--env-file=.env', 'scripts/demo_loop.mjs'], { stdio: 'inherit', shell: false });
    const outcome = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    child = null;
    await recordExit(stopping ? 'SUPERVISOR_STOP' : 'DEMO_LOOP_EXIT', outcome);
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
