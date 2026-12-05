/** DEMO-only Telegram operations interface. It has no exchange order surface. */
import { readJournal } from '../state/journal.mjs';
import { buildOpsStatus, createOpsControl } from '../ops/control.mjs';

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
export function createDemoOpsTelegram({ Bot, token, control, journalFile, reportIntervalMs = 0 }) {
  if (typeof Bot !== 'function' || typeof token !== 'string' || token === '') throw new Error('DEMO Telegram requires Bot and a token');
  const bot = new Bot(token);
  let chatId = null;
  const replyStatus = async (ctx) => {
    chatId = ctx.chat?.id ?? chatId;
    const status = await readDemoOpsStatus({ control, journalFile });
    await ctx.reply(formatDemoOpsStatus(status), { parse_mode: 'HTML' });
  };
  bot.command('start', replyStatus);
  bot.command('status', replyStatus);
  bot.command('pause', async (ctx) => {
    chatId = ctx.chat?.id ?? chatId;
    await control.pause('telegram');
    await ctx.reply('DEMO entries and AI analysis paused; deterministic position protection continues.');
  });
  bot.command('resume', async (ctx) => {
    chatId = ctx.chat?.id ?? chatId;
    await control.resume();
    await ctx.reply('DEMO pause marker removed.');
  });
  bot.command('kill', async (ctx) => {
    chatId = ctx.chat?.id ?? chatId;
    await control.kill('telegram');
    await ctx.reply('DEMO kill switch armed. The loop will reconcile and emergency-flatten using its existing path.');
  });
  let timer = null;
  if (Number.isSafeInteger(reportIntervalMs) && reportIntervalMs > 0) {
    timer = setInterval(async () => {
      if (chatId === null) return;
      try {
        const status = await readDemoOpsStatus({ control, journalFile });
        await bot.api.sendMessage(chatId, formatDemoOpsStatus(status), { parse_mode: 'HTML' });
      } catch {
        // Telegram reporting must never terminate operations or the loop.
      }
    }, reportIntervalMs);
  }
  return Object.freeze({ bot, stopReports: () => { if (timer !== null) clearInterval(timer); } });
}

export function createDefaultDemoOpsControl({ killSwitchFile }) {
  return createOpsControl({
    pauseFile: 'data/paper/OPS_PAUSE',
    killSwitchFile,
    heartbeatFile: 'data/paper/ops-heartbeat.json',
  });
}
