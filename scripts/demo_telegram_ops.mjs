#!/usr/bin/env node
/** Start the isolated DEMO-only Telegram operations interface. */
import { Bot } from 'grammy';
import { loadConfig } from '../src/config/env.mjs';
import { createDefaultDemoOpsControl, createDemoOpsTelegram } from '../src/telegram/demo-ops.mjs';

const config = loadConfig();
if (config.tradingMode !== 'DEMO') throw new Error('demo:telegram requires TRADING_MODE=DEMO; legacy Telegram execution is prohibited.');
const token = String(process.env.DEMO_TELEGRAM_BOT_TOKEN ?? '').trim();
if (token === '') throw new Error('DEMO_TELEGRAM_BOT_TOKEN is required for the DEMO-only operations interface.');
const authorizedChatIds = String(process.env.DEMO_TELEGRAM_AUTHORIZED_CHAT_IDS ?? '').split(',').filter(Boolean).map((value) => Number(value.trim()));
const notificationChatId = Number(process.env.DEMO_TELEGRAM_REPORT_CHAT_ID);
const intervalMinutes = Number(process.env.DEMO_TELEGRAM_REPORT_INTERVAL_MINUTES ?? 60);
const reportIntervalMs = Number.isFinite(intervalMinutes) && intervalMinutes > 0 ? Math.round(intervalMinutes * 60_000) : 0;
const control = createDefaultDemoOpsControl({ killSwitchFile: config.engine.killSwitchFile });
const { bot, stopReports } = createDemoOpsTelegram({
  Bot,
  token,
  control,
  journalFile: `${config.paper.journalFile}.demo`,
  authorizedChatIds,
  notificationChatId,
  reportIntervalMs,
});
process.once('SIGTERM', () => { stopReports(); bot.stop(); });
process.once('SIGINT', () => { stopReports(); bot.stop(); });
await bot.start({ drop_pending_updates: false });
