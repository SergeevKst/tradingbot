import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const childFile = join(testDir, 'fixtures', 'paper-engine-crash-child.mjs');
const directory = await mkdtemp(join(tmpdir(), 'paper-engine-crash-'));
after(async () => { await rm(directory, { recursive: true, force: true }); });

function start(mode) {
  const child = spawn(process.execPath, [childFile], {
    env: {
      ...process.env,
      CRASH_MODE: mode,
      CRASH_STATE_FILE: join(directory, 'state.json'),
      CRASH_JOURNAL_FILE: join(directory, 'journal.jsonl'),
      CRASH_REPORT_FILE: join(directory, `${mode}.json`),
      CRASH_KILL_SWITCH_FILE: join(directory, 'KILL_SWITCH'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderr = [];
  child.stderr.on('data', (chunk) => stderr.push(String(chunk)));
  const ready = new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += String(chunk);
      if (output.includes('"ready":true')) resolve();
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(`child exited before ready: code=${code} signal=${signal}; ${stderr.join('')}`)));
  });
  return { child, ready, stderr };
}

async function report(mode) {
  return JSON.parse(await readFile(join(directory, `${mode}.json`), 'utf8'));
}

test('PAPER crash smoke: SIGKILL recovery keeps protection, dedupe, budget and kill switch', { timeout: 15_000 }, async () => {
  const initial = start('initial');
  await initial.ready;
  const beforeCrash = await report('initial');
  assert.equal(beforeCrash.cycle.entry.status, 'ENTERED');
  assert.equal(beforeCrash.positions.length, 1, 'the real child persisted its mid-position PAPER session');
  assert.equal(beforeCrash.positions[0].stopLoss, 99);

  const killed = once(initial.child, 'exit');
  assert.equal(initial.child.kill('SIGKILL'), true, 'the process must be terminated without a graceful handler');
  const [, signal] = await killed;
  assert.equal(signal, 'SIGKILL');

  await writeFile(join(directory, 'KILL_SWITCH'), 'engaged\n', 'utf8');
  const restarted = start('restart');
  await restarted.ready;
  const afterRestart = await report('restart');
  restarted.child.kill('SIGKILL');
  await once(restarted.child, 'exit');

  assert.equal(afterRestart.restored, true, 'a new OS process restored state from disk');
  assert.equal(afterRestart.recovery.entries, 1, 'journal replay restored the entry-dedupe key');
  assert.equal(afterRestart.recovery.budget.hourlyCalls, 1, 'journal replay restores purpose lanes without inflating any counter');
  assert.equal(afterRestart.recovery.budget.dailyCalls, 1);
  assert.equal(afterRestart.recovery.budget.dailyCost, 1);
  assert.equal(afterRestart.recovery.budget.opsCalls, 1, 'an unlabeled legacy call replays into the ops lane');
  assert.equal(afterRestart.recovery.budget.testCalls, 0);
  assert.equal(afterRestart.killSwitch.engaged, true, 'the restart honored the on-disk kill switch');
  assert.equal(afterRestart.positions.length, 1, 'recovery did not flatten or duplicate the mid-position trade');
  assert.ok(afterRestart.positions[0].stopLoss >= 100, 'the first restart cycle actively refreshed fee-aware protection');
  assert.equal(afterRestart.cycle.entry.status, 'BUDGET_REFUSED', 'persisted spent cost prevents another provider attempt after restart');
  assert.equal(afterRestart.cycle.entry.reason, 'DAILY_COST_CAP');

  const entrySignals = afterRestart.journal.events.filter((event) => event.eventType === 'SIGNAL_RECEIVED');
  assert.equal(entrySignals.length, 1, 'no duplicate entry reached the Risk Engine after a real SIGKILL/restart');
});
