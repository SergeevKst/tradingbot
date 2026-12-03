#!/usr/bin/env node
/** ops:status — read-only DEMO operations snapshot (goal 1, AC4). */
import { loadConfig } from '../src/config/env.mjs';
import { readJournal } from '../src/state/journal.mjs';
import { buildOpsStatus, createOpsControl } from '../src/ops/control.mjs';

const config = loadConfig();
const control = createOpsControl({
  pauseFile: 'data/paper/OPS_PAUSE',
  killSwitchFile: config.engine.killSwitchFile,
  heartbeatFile: 'data/paper/ops-heartbeat.json',
});
const journalPath = `${config.paper.journalFile}.demo`;
const { events } = await readJournal(journalPath);
const status = await buildOpsStatus({ events, control, limit: 10 });
// Explicitly credential-free output: only loop state, controls, budget,
// decisions. Never wallet balances, API state or environment.
process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
