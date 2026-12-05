import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createDemoOpsTelegram, formatDemoOpsStatus } from '../src/telegram/demo-ops.mjs';
import { createOpsControl } from '../src/ops/control.mjs';

class FakeBot {
  constructor(token) { this.token = token; this.commands = new Map(); this.api = { sendMessage: async () => {} }; }
  command(name, handler) { this.commands.set(name, handler); }
}

function context() {
  const replies = [];
  return { chat: { id: 42 }, replies, reply: async (text) => { replies.push(text); } };
}

test('DEMO Telegram operations bind only status/pause/resume/kill and mutate durable DEMO controls', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-telegram-'));
  const control = createOpsControl({
    pauseFile: path.join(dir, 'OPS_PAUSE'),
    killSwitchFile: path.join(dir, 'KILL_SWITCH'),
    heartbeatFile: path.join(dir, 'heartbeat.json'),
  });
  const { bot } = createDemoOpsTelegram({ Bot: FakeBot, token: 'test-token', control, journalFile: path.join(dir, 'journal.jsonl') });
  assert.deepEqual([...bot.commands.keys()].sort(), ['kill', 'pause', 'resume', 'start', 'status']);
  assert.equal([...bot.commands.keys()].some((name) => /trade|order|close/i.test(name)), false);

  const ctx = context();
  await bot.commands.get('pause')(ctx);
  assert.equal(await control.isPaused(), true);
  await bot.commands.get('resume')(ctx);
  assert.equal(await control.isPaused(), false);
  await bot.commands.get('kill')(ctx);
  assert.equal(await control.isKillArmed(), true);
  await bot.commands.get('status')(ctx);
  assert.match(ctx.replies.at(-1), /DEMO operations/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('DEMO Telegram status formatting is credential-free', () => {
  const output = formatDemoOpsStatus({
    loop: { status: 'RUNNING', positions: [] },
    controls: { paused: false, killArmed: false },
    budget: { spentCallsToday: 0 },
  });
  assert.match(output, /RUNNING/);
  assert.doesNotMatch(output, /api[_-]?key|secret|authorization/i);
});
