#!/usr/bin/env node
/** Real-process fixture for the PAPER engine crash/restart acceptance test. */
import { access, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';

import { createTradingEngine } from '../../src/ai/trading-engine.mjs';
import { createScriptedTrader } from '../../src/ai/scripted-trader.mjs';
import { DEFAULT_RISK_LIMITS } from '../../src/config/risk.mjs';
import { createStaticMarketDataAdapter } from '../../src/market/static-market-data-adapter.mjs';
import { createPaperSession } from '../../src/session/paper-session.mjs';
import { createRateFeeModel } from '../../src/state/fee-model.mjs';
import { createJournalEvent, JOURNAL_EVENT } from '../../src/state/journal.mjs';
import { BTC_INSTRUMENT, quietLogger } from '../paper-fixtures.mjs';

const required = ['CRASH_STATE_FILE', 'CRASH_JOURNAL_FILE', 'CRASH_REPORT_FILE', 'CRASH_KILL_SWITCH_FILE', 'CRASH_MODE'];
for (const name of required) {
  if (!process.env[name]) throw new Error(`Missing ${name}`);
}

const paths = {
  stateFile: process.env.CRASH_STATE_FILE,
  journalFile: process.env.CRASH_JOURNAL_FILE,
  initialEquityUsd: 340,
  persist: true,
};
const restarted = process.env.CRASH_MODE === 'restart';
const price = restarted ? 101.2 : 100;
const snapshotTime = () => new Date().toISOString();
const market = createStaticMarketDataAdapter({
  instrument: BTC_INSTRUMENT,
  ticker: { lastPrice: price, markPrice: price, bid: price - 0.1, ask: price + 0.1, volume: 1_000 },
});
const decision = {
  decision_id: 'crash-entry-1',
  symbol: 'BTCUSDT',
  action: 'ENTER_LONG',
  hypothesis: 'crash-recovery',
  confidence: 0.8,
  entry_price: 100,
  stop_loss: 99,
  take_profit: 104,
  trade_plan: {
    breakeven: { enabled: true, trigger_r: 1, buffer_pct: 0 },
    trailing: { enabled: false, activation_r: null, distance_pct: null },
    partial_close: { enabled: false, trigger_r: null, size_pct: null },
    max_hold_minutes: 60,
  },
  invalidation_conditions: [],
  reevaluation_triggers: [],
};
const session = await createPaperSession({
  riskConfig: DEFAULT_RISK_LIMITS,
  feeModel: createRateFeeModel({ entryRate: 0.001, exitRate: 0.001 }),
  paths,
  logger: quietLogger,
});
if (restarted) {
  try {
    await access(process.env.CRASH_KILL_SWITCH_FILE, constants.F_OK);
    await session.engageKillSwitch('KILL_SWITCH_FILE');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}
const engine = createTradingEngine({
  session,
  marketData: { getSnapshots: async () => [{ ...(await market.getSnapshot('BTCUSDT')), timestamp: snapshotTime() }] },
  trader: createScriptedTrader([{ ok: true, decision }]),
  fees: { entryRate: 0.001, exitRate: 0.001 },
  costModel: { entryFeeRate: 0.001, exitFeeRate: 0.001, slippageBps: 1 },
  budget: restarted ? { maxCostPerDay: 1 } : undefined,
  logger: quietLogger,
});
const recovery = await engine.recover();
const cycle = await engine.cycle();

// The first process records a spent call after admitting its position. This is
// the persisted billing fact which the restarted engine must enforce locally.
if (!restarted) {
  await session.journal.record(createJournalEvent({
    eventType: JOURNAL_EVENT.AI_DECISION_CALL,
    timestamp: new Date().toISOString(),
    metadata: { cost: { spent: true, estimated: false, input: 1, output: 0, unit: 'tokens' } },
  }));
}
await session.persist();
await session.flushJournal();
const account = await session.getAccountState();
const report = {
  pid: process.pid,
  restarted,
  restored: session.restored,
  recovery,
  cycle,
  killSwitch: session.killSwitchState(),
  positions: account.positions,
  journal: await session.journal.read(),
};
await writeFile(process.env.CRASH_REPORT_FILE, `${JSON.stringify(report)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify({ ready: true, restarted, pid: process.pid })}\n`);

// Deliberately leave the process running so the parent uses a real SIGKILL.
setInterval(async () => {
  try { await engine.cycle(); } catch { /* the next cadence retries */ }
}, 50);
