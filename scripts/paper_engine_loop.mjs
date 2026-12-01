#!/usr/bin/env node
/** PAPER-only continuous protection loop. It deliberately has no provider transport:
 * this command protects/reconciles persisted PAPER plans, but cannot infer or enter.
 */
import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { loadConfig } from '../src/config/env.mjs';
import { createRateFeeModel } from '../src/state/fee-model.mjs';
import { createPaperSession } from '../src/session/paper-session.mjs';
import { createRestMarketDataAdapter } from '../src/market/rest-market-data-adapter.mjs';
import { createTopUniverseMarketData } from '../src/market/top-universe.mjs';
import { createTradingEngine } from '../src/ai/trading-engine.mjs';
import { createScriptedTrader } from '../src/ai/scripted-trader.mjs';
import { createLogger } from '../src/util/logger.mjs';

const logger = createLogger('PAPER_LOOP');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function exists(path) { try { await access(path, constants.F_OK); return true; } catch { return false; } }

const config = loadConfig();
if (config.tradingMode !== 'PAPER') throw new Error('paper:loop only supports TRADING_MODE=PAPER');
const session = await createPaperSession({
  riskConfig: config.risk,
  feeModel: createRateFeeModel({ entryRate: config.paper.takerFeeRate, exitRate: config.paper.exitFeeRate }),
  paths: { stateFile: config.paper.stateFile, journalFile: config.paper.journalFile, initialEquityUsd: config.risk.initialCapitalUsd, persist: config.paper.persist },
  logger,
});
const publicAdapter = createRestMarketDataAdapter({ baseUrl: config.bybitBaseUrl, category: config.paper.market.category, timeoutMs: config.paper.market.requestTimeoutMs });
const trader = config.engine.scriptedTraderFile === ''
  ? { decide: async () => ({ ok: false, status: 'DISABLED' }) }
  : createScriptedTrader(JSON.parse(await readFile(config.engine.scriptedTraderFile, 'utf8')));
const engine = createTradingEngine({
  session,
  marketData: createTopUniverseMarketData({ adapter: publicAdapter, limit: config.engine.topN, candleLimit: config.paper.market.defaultCandleLimit }),
  trader,
  fees: { entryRate: config.paper.takerFeeRate, exitRate: config.paper.exitFeeRate },
  maxSnapshotAgeMs: config.engine.snapshotMaxAgeMs,
  minSnapshots: config.engine.topN,
  logger,
});
await engine.recover();
let running = true;
async function shutdown(signal) { running = false; await session.persist(); await session.flushJournal(); logger.info('paper loop stopped', { signal }); }
process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
logger.info('paper loop started', { topN: config.engine.topN, intervalMs: config.engine.intervalMs, trader: config.engine.scriptedTraderFile === '' ? 'disabled' : 'scripted', realOrdersPlaced: 0 });
while (running) {
  if (await exists(config.engine.killSwitchFile) && !session.killSwitchState().engaged) await session.engageKillSwitch('KILL_SWITCH_FILE');
  try { logger.info('paper loop cycle', await engine.cycle()); } catch (error) { logger.warn('paper loop cycle failed; deterministic protection retries next cadence', { error: error instanceof Error ? error.message : String(error) }); }
  if (running) await sleep(config.engine.intervalMs);
}
