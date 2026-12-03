#!/usr/bin/env node
/**
 * ops control — pause / resume / kill for the DEMO loop (goal 1, AC4).
 *
 * Every action is a FILE mutation the running loop re-reads each cycle; there
 * is no in-memory-only control state and no second kill switch. `kill` writes
 * the existing KILL_SWITCH file (full parity with createDemoKillSwitchRefresh);
 * releasing a kill stays a deliberate manual removal of that file.
 */
import { loadConfig } from '../src/config/env.mjs';
import { createOpsControl } from '../src/ops/control.mjs';

const action = process.argv[2] ?? '';
const reason = process.argv.slice(3).join(' ').trim() || 'operator';
const config = loadConfig();
const control = createOpsControl({
  pauseFile: 'data/paper/OPS_PAUSE',
  killSwitchFile: config.engine.killSwitchFile,
  heartbeatFile: 'data/paper/ops-heartbeat.json',
});

let result;
if (action === 'pause') result = { action, ...(await control.pause(reason)) };
else if (action === 'resume') result = { action, ...(await control.resume()) };
else if (action === 'kill') result = { action, ...(await control.kill(reason)) };
else {
  process.stderr.write('usage: ops_control.mjs pause|resume|kill [reason]\n');
  process.exit(2);
}
process.stdout.write(`${JSON.stringify({ ok: true, ...result, killArmed: await control.isKillArmed(), paused: await control.isPaused() })}\n`);
