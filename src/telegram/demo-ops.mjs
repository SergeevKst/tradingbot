/** DEMO-only Telegram operations interface. It has no exchange order surface. */
import { readJournal } from '../state/journal.mjs';
import { buildOpsStatus, createOpsControl } from '../ops/control.mjs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const NOTIFIABLE_EVENTS = new Set([
  'ORDER_FILLED', 'PARTIAL_FILL', 'POSITION_OPENED', 'POSITION_UPDATED',
  'POSITION_PARTIALLY_CLOSED', 'STOP_LOSS_FILLED', 'TAKE_PROFIT_FILLED',
  'POSITION_CLOSED', 'TRADE_PLAN_ACTION', 'RUNTIME_ERROR', 'RECOVERY_FAILED',
  'ORDER_SUBMIT_FAILED', 'ORDER_SUBMIT_UNKNOWN', 'MARKET_DATA_ERROR',
  'KILL_SWITCH_ENGAGED', 'KILL_SWITCH_DISENGAGED', 'PROCESS_EXIT',
  'RECOVERY_STARTED', 'RECOVERY_COMPLETED',
]);

function validatedChatId(value, label) {
  if (!Number.isSafeInteger(value)) throw new Error(`${label} must be a Telegram integer chat ID`);
  return value;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]);
}

async function readNotificationCursor(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return Number.isSafeInteger(parsed.nextEventIndex) && parsed.nextEventIndex >= 0 ? parsed.nextEventIndex : 0;
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
}

async function writeNotificationCursor(file, nextEventIndex) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ nextEventIndex })}\n`, 'utf8');
  await rename(temporary, file);
}

export function formatDemoOpsNotification(event) {
  const fields = [
    '<b>DEMO event</b>', `Type: <code>${escapeHtml(event.eventType)}</code>`, `Time: <code>${escapeHtml(event.timestamp)}</code>`,
    event.symbol ? `Symbol: <code>${escapeHtml(event.symbol)}</code>` : null,
    event.side ? `Side: <code>${escapeHtml(event.side)}</code>` : null,
    event.quantity !== null ? `Quantity: <code>${escapeHtml(event.quantity)}</code>` : null,
    event.price !== null ? `Price: <code>${escapeHtml(event.price)}</code>` : null,
    event.reason ? `Reason: <code>${escapeHtml(event.reason)}</code>` : null,
  ];
  return fields.filter(Boolean).join('\n');
}

export function formatDemoOpsStatus(status) {
  const loop = status.loop ?? { status: 'NO_HEARTBEAT' };
  const positions = Array.isArray(loop.positions) ? loop.positions.length : 'unknown';
  return [
    '<b>DEMO operations</b>',
    `Loop: <code>${loop.status}</code>`,
    `Pause: <code>${status.controls.paused ? 'ON' : 'OFF'}</code>`,
    `Kill switch: <code>${status.controls.killArmed ? 'ARMED' : 'clear'}</code>`,
    `Positions: <code>${positions}</code>`,
    `AI calls today: <code>${status.budget.spentCallsToday}</code>`,
  ].join('\n');
}

export async function readDemoOpsStatus({ control, journalFile }) {
  const { events } = await readJournal(journalFile);
  return buildOpsStatus({ events, control, limit: 10 });
}

/**
 * Bind only operational commands to a Grammy-like bot. The commands are
 * deliberately file-backed and cannot submit, close, or modify an exchange
 * order; execution stays solely in the current DEMO loop.
 */
export function createDemoOpsTelegram({ Bot, token, control, journalFile, authorizedChatIds, notificationChatId, notificationCursorFile = `${journalFile}.telegram-cursor.json`, notificationIntervalMs = 30_000, reportIntervalMs = 0 }) {
  if (typeof Bot !== 'function' || typeof token !== 'string' || token === '') throw new Error('DEMO Telegram requires Bot and a token');
  if (!Array.isArray(authorizedChatIds) || authorizedChatIds.length === 0) throw new Error('DEMO Telegram requires at least one explicitly authorized chat ID');
  const authorized = new Set(authorizedChatIds.map((id) => validatedChatId(id, 'authorizedChatIds')));
  const reportChatId = validatedChatId(notificationChatId, 'notificationChatId');
  if (!authorized.has(reportChatId)) throw new Error('notificationChatId must be explicitly authorized');
  const bot = new Bot(token);
  const isAuthorized = (ctx) => authorized.has(ctx.chat?.id);
  const rejectUnauthorized = async (ctx) => { await ctx.reply('Unauthorized DEMO operations chat.'); };
  const replyStatus = async (ctx) => {
    if (!isAuthorized(ctx)) return rejectUnauthorized(ctx);
    const status = await readDemoOpsStatus({ control, journalFile });
    await ctx.reply(formatDemoOpsStatus(status), { parse_mode: 'HTML' });
  };
  bot.command('start', replyStatus);
  bot.command('status', replyStatus);
  bot.command('pause', async (ctx) => {
    if (!isAuthorized(ctx)) return rejectUnauthorized(ctx);
    await control.pause('telegram');
    await ctx.reply('DEMO entries and AI analysis paused; deterministic position protection continues.');
  });
  bot.command('resume', async (ctx) => {
    if (!isAuthorized(ctx)) return rejectUnauthorized(ctx);
    await control.resume();
    await ctx.reply('DEMO pause marker removed.');
  });
  bot.command('kill', async (ctx) => {
    if (!isAuthorized(ctx)) return rejectUnauthorized(ctx);
    await control.kill('telegram');
    await ctx.reply('DEMO kill switch armed. The loop will reconcile and emergency-flatten using its existing path.');
  });
  let sending = false;
  const sendPendingNotifications = async () => {
    if (sending) return;
    sending = true;
    try {
      const { events } = await readJournal(journalFile);
      let cursor = await readNotificationCursor(notificationCursorFile);
      if (cursor > events.length) cursor = 0;
      for (let index = cursor; index < events.length; index += 1) {
        const event = events[index];
        if (NOTIFIABLE_EVENTS.has(event.eventType)) {
          await bot.api.sendMessage(reportChatId, formatDemoOpsNotification(event), { parse_mode: 'HTML' });
        }
        // Advance only after successful delivery: durable at-least-once semantics.
        await writeNotificationCursor(notificationCursorFile, index + 1);
      }
    } catch {
      // Telegram faults must never terminate the DEMO control surface or loop.
    } finally {
      sending = false;
    }
  };
  let notificationTimer = null;
  if (Number.isSafeInteger(notificationIntervalMs) && notificationIntervalMs > 0) {
    notificationTimer = setInterval(() => { void sendPendingNotifications(); }, notificationIntervalMs);
    void sendPendingNotifications();
  }
  let timer = null;
  if (Number.isSafeInteger(reportIntervalMs) && reportIntervalMs > 0) {
    timer = setInterval(async () => {
      try {
        const status = await readDemoOpsStatus({ control, journalFile });
        await bot.api.sendMessage(reportChatId, formatDemoOpsStatus(status), { parse_mode: 'HTML' });
      } catch {
        // Telegram reporting must never terminate operations or the loop.
      }
    }, reportIntervalMs);
  }
  return Object.freeze({ bot, sendPendingNotifications, stopReports: () => {
    if (timer !== null) clearInterval(timer);
    if (notificationTimer !== null) clearInterval(notificationTimer);
  } });
}

export function createDefaultDemoOpsControl({ killSwitchFile }) {
  return createOpsControl({
    pauseFile: 'data/paper/OPS_PAUSE',
    killSwitchFile,
    heartbeatFile: 'data/paper/ops-heartbeat.json',
  });
}
