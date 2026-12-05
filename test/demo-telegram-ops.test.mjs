import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createDemoOpsTelegram, formatDemoOpsNotification, formatDemoOpsStatus } from '../src/telegram/demo-ops.mjs';
import { createOpsControl } from '../src/ops/control.mjs';

class FakeBot {
  constructor(token) {
    this.token = token;
    this.commands = new Map();
    this.sent = [];
    this.api = { sendMessage: async (...args) => { this.sent.push(args); } };
  }

  command(name, handler) { this.commands.set(name, handler); }
}

function context(chatId = 42) {
  const replies = [];
  return { chat: { id: chatId }, replies, reply: async (text) => { replies.push(text); } };
}

test('DEMO Telegram operations bind only status/pause/resume/kill and mutate durable DEMO controls', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-telegram-'));
  const control = createOpsControl({
    pauseFile: path.join(dir, 'OPS_PAUSE'),
    killSwitchFile: path.join(dir, 'KILL_SWITCH'),
    heartbeatFile: path.join(dir, 'heartbeat.json'),
  });
  const { bot } = createDemoOpsTelegram({
    Bot: FakeBot, token: 'test-token', control, journalFile: path.join(dir, 'journal.jsonl'),
    authorizedChatIds: [42], notificationChatId: 42, notificationIntervalMs: 0,
  });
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

test('DEMO Telegram rejects unauthorized control and delivers each durable event only once after restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-telegram-events-'));
  const journalFile = path.join(dir, 'journal.jsonl');
  const control = createOpsControl({
    pauseFile: path.join(dir, 'OPS_PAUSE'),
    killSwitchFile: path.join(dir, 'KILL_SWITCH'),
    heartbeatFile: path.join(dir, 'heartbeat.json'),
  });
  await fs.writeFile(journalFile, [
    JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', eventType: 'POSITION_OPENED', symbol: 'BTCUSDT', side: 'Buy', quantity: 0.001, price: 100000, pnl: null, fee: null, reason: null, metadata: {} }),
    JSON.stringify({ timestamp: '2026-01-01T00:01:00.000Z', eventType: 'RUNTIME_ERROR', symbol: null, side: null, quantity: null, price: null, pnl: null, fee: null, reason: 'NETWORK_TIMEOUT', metadata: {} }),
    JSON.stringify({ timestamp: '2026-01-01T00:02:00.000Z', eventType: 'AI_DECISION_CALL', symbol: null, side: null, quantity: null, price: null, pnl: null, fee: null, reason: null, metadata: {} }),
  ].join('\n') + '\n');
  const options = {
    Bot: FakeBot, token: 'test-token', control, journalFile,
    authorizedChatIds: [42], notificationChatId: 42, notificationIntervalMs: 0,
  };
  const first = createDemoOpsTelegram(options);
  const unauthorized = context(999);
  await first.bot.commands.get('pause')(unauthorized);
  assert.equal(await control.isPaused(), false);
  assert.deepEqual(unauthorized.replies, ['Unauthorized DEMO operations chat.']);
  await first.sendPendingNotifications();
  assert.equal(first.bot.sent.length, 2);
  assert.equal(first.bot.sent.every(([chatId]) => chatId === 42), true);
  const second = createDemoOpsTelegram(options);
  await second.sendPendingNotifications();
  assert.equal(second.bot.sent.length, 0, 'cursor prevents duplicate replay after restart');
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

test('DEMO Telegram event notifications escape journal text before HTML delivery', () => {
  const output = formatDemoOpsNotification({
    eventType: 'RUNTIME_ERROR', timestamp: '2026-01-01T00:00:00.000Z',
    symbol: '<BTC&USDT>', side: null, quantity: null, price: null, pnl: null, fee: null,
    reason: 'network <timeout> & retry', metadata: {},
  });
  assert.match(output, /&lt;BTC&amp;USDT&gt;/);
  assert.match(output, /network &lt;timeout&gt; &amp; retry/);
});
