#!/usr/bin/env node
/** PAPER-only continuous protection loop. */
import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config/env.mjs';
import { createRateFeeModel } from '../src/state/fee-model.mjs';
import { createPaperSession } from '../src/session/paper-session.mjs';
import { createRestMarketDataAdapter } from '../src/market/rest-market-data-adapter.mjs';
import { createTopUniverseMarketData } from '../src/market/top-universe.mjs';
import { createTradingEngine } from '../src/ai/trading-engine.mjs';
import { createScriptedTrader } from '../src/ai/scripted-trader.mjs';
import { createCodexCliTransport } from '../src/providers/codex/codex-cli-transport.mjs';
import { loadTraderProviderConfig } from '../src/config/codex.mjs';
import { createTraderDecisionServiceFromConfig } from '../src/ai/trader-decision-service.mjs';
import { createLogger } from '../src/util/logger.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function exists(path) { try { await access(path, constants.F_OK); return true; } catch { return false; } }

/**
 * Start the actual PAPER operator composition root. Dependencies are injectable
 * only to make this command's scheduling, budget and kill-switch wiring testable.
 */
export async function runPaperEngineLoop(dependencies = {}) {
  const config = dependencies.config ?? loadConfig();
  if (config.tradingMode !== 'PAPER') throw new Error('paper:loop only supports TRADING_MODE=PAPER');
  const logger = dependencies.logger ?? createLogger('PAPER_LOOP');
  const session = dependencies.session ?? await (dependencies.createPaperSession ?? createPaperSession)({
    riskConfig: config.risk,
    feeModel: createRateFeeModel({ entryRate: config.paper.takerFeeRate, exitRate: config.paper.exitFeeRate }),
    paths: { stateFile: config.paper.stateFile, journalFile: config.paper.journalFile, initialEquityUsd: config.risk.initialCapitalUsd, persist: config.paper.persist },
    logger,
  });
  const publicAdapter = dependencies.publicAdapter ?? createRestMarketDataAdapter({ baseUrl: config.bybitBaseUrl, category: config.paper.market.category, timeoutMs: config.paper.market.requestTimeoutMs });
  const marketData = dependencies.marketData ?? createTopUniverseMarketData({ adapter: publicAdapter, limit: config.engine.topN, candleLimit: config.paper.market.defaultCandleLimit });
  let trader = dependencies.trader;
  let traderName = 'injected';
  if (!trader && config.engine.scriptedTraderFile !== '') {
    trader = createScriptedTrader(JSON.parse(await readFile(config.engine.scriptedTraderFile, 'utf8')));
    traderName = 'scripted';
  }
  if (!trader) {
    const traderConfig = (dependencies.loadTraderProviderConfig ?? loadTraderProviderConfig)();
    if (!traderConfig.enabled) {
      throw new Error('paper:loop requires AI_TRADER_ENABLED=true or ENGINE_SCRIPTED_TRADER_FILE; refusing to run a disabled Trader.');
    }
    const transport = (dependencies.createCodexCliTransport ?? createCodexCliTransport)({
      command: traderConfig.command ?? 'codex',
      timeoutMs: traderConfig.timeoutMs,
      maxCallsPerHour: traderConfig.maxCallsPerHour,
      logger,
    });
    trader = (dependencies.createTraderDecisionServiceFromConfig ?? createTraderDecisionServiceFromConfig)({
      config: traderConfig,
      transport,
      journal: session.journal,
      logger,
    });
    traderName = `codex:${traderConfig.model}`;
  }

  // This hook is called at cycle start and again directly before submit, closing
  // the race where the operator creates the file during provider evaluation.
  async function refreshKillSwitch() {
    if (await (dependencies.exists ?? exists)(config.engine.killSwitchFile) && !session.killSwitchState().engaged) {
      await session.engageKillSwitch('KILL_SWITCH_FILE');
    }
  }

  const engine = (dependencies.createTradingEngine ?? createTradingEngine)({
    session,
    marketData,
    trader,
    fees: { entryRate: config.paper.takerFeeRate, exitRate: config.paper.exitFeeRate },
    maxSnapshotAgeMs: config.engine.snapshotMaxAgeMs,
    minSnapshots: config.engine.topN,
    budget: {
      maxCallsPerHour: config.engine.maxCallsPerHour,
      maxCallsPerDay: config.engine.maxCallsPerDay,
      maxCostPerDay: config.engine.maxCostPerDay,
    },
    beforeCycle: refreshKillSwitch,
    beforeSubmit: refreshKillSwitch,
    now: dependencies.now,
    logger,
    sleep: dependencies.sleep ?? sleep,
    random: dependencies.random,
  });
  await engine.recover();

  async function shutdown(signal) {
    engine.stop();
    await session.persist();
    await session.flushJournal();
    logger.info('paper loop stopped', { signal });
  }
  if (dependencies.installSignalHandlers !== false) {
    process.once('SIGINT', () => { void shutdown('SIGINT'); });
    process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  }
  logger.info('paper loop started', { topN: config.engine.topN, intervalMs: config.engine.intervalMs, maxBackoffMs: config.engine.maxBackoffMs, trader: traderName, realOrdersPlaced: 0 });
  await engine.run({ intervalMs: config.engine.intervalMs, maxBackoffMs: config.engine.maxBackoffMs, jitterRatio: 0 });
  return engine;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runPaperEngineLoop();
}
