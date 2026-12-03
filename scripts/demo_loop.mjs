#!/usr/bin/env node
/** DEMO-only continuous Trader composition. It never falls back to another host. */
import { access, mkdir, open, readFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config/env.mjs';
import { loadDemoCredentials, DEMO_SYMBOL } from '../src/config/demo.mjs';
import { createBybitDemoRestClient } from '../src/demo/rest-client.mjs';
import { createDemoExecutionAdapter } from '../src/execution/demo-adapter.mjs';
import { createDemoSession } from '../src/session/demo-session-v2.mjs';
import { createJournal } from '../src/state/journal.mjs';
import { createRestMarketDataAdapter } from '../src/market/rest-market-data-adapter.mjs';
import { createTradingEngine } from '../src/ai/trading-engine.mjs';
import { createCodexCliTransport } from '../src/providers/codex/codex-cli-transport.mjs';
import { loadTraderProviderConfig } from '../src/config/codex.mjs';
import { createTraderDecisionServiceFromConfig } from '../src/ai/trader-decision-service.mjs';
import { createControlledDemoTrader } from '../src/ai/controlled-demo-trader.mjs';
import { createKillSwitch } from '../src/risk/kill-switch.mjs';
import { createLogger } from '../src/util/logger.mjs';
import { NetworkError } from '../src/errors/taxonomy.mjs';

export const DEMO_MARKET_STEP_TIMEOUT_MS = 75_000;

/** Resolve the only permitted controlled source without changing the default Codex path. */
export async function createDemoTrader({ config, providerConfig, transport, journal, logger, readArtifact = readFile, createCodexTrader = createTraderDecisionServiceFromConfig }) {
  const controlledFile = config.engine.demoControlledVerdictFile;
  if (controlledFile === '') {
    return { trader: createCodexTrader({ config: providerConfig, transport, journal, logger }), name: `codex:${providerConfig.model}` };
  }
  if (config.tradingMode !== 'DEMO') throw new Error('DEMO_CONTROLLED_VERDICT_FILE is DEMO-only; refusing non-DEMO execution.');
  const artifact = JSON.parse(await readArtifact(controlledFile, 'utf8'));
  return { trader: createControlledDemoTrader(artifact, journal), name: 'controlled-demo-verdict' };
}

/** Bind the standard DEMO loop to its explicit file-backed emergency control. */
export function createDemoKillSwitchRefresh({ session, killSwitchFile, exists = async (file) => {
  try { await access(file, constants.F_OK); return true; } catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
} }) {
  return async () => {
    const armed = await exists(killSwitchFile);
    const state = session.killSwitchState();
    if (armed && !state.engaged) return session.engageKillSwitch('KILL_SWITCH_FILE');
    if (!armed && state.engaged && state.reason === 'KILL_SWITCH_FILE') return session.disengageKillSwitch();
    return state;
  };
}

async function bounded(step, operation) {
  let timer;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new NetworkError(`DEMO iteration timed out at ${step} after ${DEMO_MARKET_STEP_TIMEOUT_MS} ms`, { details: { step } })), DEMO_MARKET_STEP_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function snapshots(adapter, candleLimit, trace) {
  trace('market_data_fetch_start');
  const base = await bounded('market-data snapshot', () => adapter.getSnapshot(DEMO_SYMBOL, { includeCandles: false }));
  const frames = ['1', '3', '5', '15', '60', '240'];
  const sets = await bounded('market-data candles', () => Promise.all(frames.map(async (frame) => [frame, await adapter.getCandles(DEMO_SYMBOL, frame, candleLimit)])));
  if (sets.some(([, candles]) => !Array.isArray(candles) || candles.length === 0)) throw new Error('DEMO loop refuses incomplete BTCUSDT multi-timeframe data.');
  trace('market_data_fetch_end');
  return [{ ...base, candlesByTimeframe: Object.freeze(Object.fromEntries(sets)), candleTimeframe: '1', candles: sets[0][1] }];
}

async function acquireLock(file) {
  await mkdir(dirname(file), { recursive: true });
  try {
    const handle = await open(file, 'wx');
    await handle.writeFile(String(process.pid));
    return async () => { await handle.close(); await rm(file, { force: true }); };
  } catch (error) {
    if (error?.code === 'EEXIST') throw new Error(`DEMO loop lock exists at ${file}; refusing concurrent execution.`);
    throw error;
  }
}

export async function runDemoLoop(dependencies = {}) {
  const config = dependencies.config ?? loadConfig();
  if (config.tradingMode !== 'DEMO') throw new Error('demo:loop requires TRADING_MODE=DEMO; no PAPER, TESTNET, or LIVE fallback exists.');
  const credentials = dependencies.credentials ?? loadDemoCredentials();
  const logger = dependencies.logger ?? createLogger('DEMO_LOOP');
  const trace = (step, fields = {}) => logger.info('demo iteration trace', { timestamp: new Date().toISOString(), step, ...fields });
  const stateFile = `${config.paper.stateFile}.demo`;
  const journalFile = `${config.paper.journalFile}.demo`;
  const releaseLock = await (dependencies.acquireLock ?? acquireLock)(`${stateFile}.lock`);
  try {
    const client = dependencies.client ?? createBybitDemoRestClient({ demo: true, baseUrl: config.bybitBaseUrl, apiKey: credentials.apiKey, apiSecret: credentials.apiSecret, category: 'linear' });
    if (client.baseUrl !== 'https://api-demo.bybit.com') throw new Error('DEMO loop refuses a non-Demo REST endpoint.');
    await bounded('startup server-time', () => client.getServerTime());
    const accountProvider = async () => ({ positions: (await bounded('account position reconciliation', () => client.getPositions({ symbol: DEMO_SYMBOL }))).list ?? [] });
    const [positions, orders] = await bounded('startup reconciliation', () => Promise.all([client.getPositions({ symbol: DEMO_SYMBOL }), client.getOpenOrders({ symbol: DEMO_SYMBOL })]));
    const openPositions = (positions.list ?? []).filter((position) => Number(position.size) > 0);
    const workingOrders = (orders.list ?? []).filter((order) => ['New', 'PartiallyFilled', 'Untriggered'].includes(order.orderStatus));
    if (workingOrders.length > 0) throw new Error('DEMO startup reconciliation found working orders; refusing a new entry until they are reconciled.');
    logger.info('demo startup reconciled', { host: client.baseUrl, symbol: DEMO_SYMBOL, openPositions: openPositions.length, workingOrders: workingOrders.length });
    const journal = createJournal({ filePath: journalFile });
    const killSwitch = dependencies.killSwitch ?? createKillSwitch();
    const session = await createDemoSession({ adapter: createDemoExecutionAdapter({ demo: true, client, accountProvider, journal, killSwitch }), riskConfig: config.risk, journal, stateFile, killSwitch });
    const refreshKillSwitch = createDemoKillSwitchRefresh({ session, killSwitchFile: config.engine.killSwitchFile, exists: dependencies.exists });
    const providerConfig = (dependencies.loadTraderProviderConfig ?? loadTraderProviderConfig)();
    if (!providerConfig.enabled) throw new Error('demo:loop requires AI_TRADER_ENABLED=true; refusing a disabled Trader.');
    const traderSource = await createDemoTrader({
      config,
      providerConfig,
      transport: (dependencies.createCodexCliTransport ?? createCodexCliTransport)({ command: providerConfig.command, timeoutMs: providerConfig.timeoutMs, maxCallsPerHour: providerConfig.maxCallsPerHour, env: providerConfig.childEnv, logger }),
      journal: session.journal,
      logger,
      readArtifact: dependencies.readArtifact ?? readFile,
      createCodexTrader: dependencies.createTraderDecisionServiceFromConfig ?? createTraderDecisionServiceFromConfig,
    });
    const trader = traderSource.trader;
    const publicAdapter = dependencies.publicAdapter ?? createRestMarketDataAdapter({ baseUrl: config.bybitBaseUrl, category: 'linear', timeoutMs: config.paper.market.requestTimeoutMs });
    const engine = createTradingEngine({ session, marketData: { getSnapshots: () => snapshots(publicAdapter, config.paper.market.defaultCandleLimit, trace) }, trader, maxSnapshotAgeMs: config.engine.snapshotMaxAgeMs, fees: { entryRate: 0, exitRate: 0 }, budget: { maxCallsPerHour: config.engine.maxCallsPerHour, maxCallsPerDay: config.engine.maxCallsPerDay, maxCostPerDay: config.engine.maxCostPerDay }, logger, beforeCycle: refreshKillSwitch, beforeSubmit: refreshKillSwitch });
    await engine.recover();
    logger.info('demo loop started', { host: client.baseUrl, symbol: DEMO_SYMBOL, trader: traderSource.name, virtualEquityUsd: 300 });
    await engine.run({ intervalMs: config.engine.intervalMs, maxBackoffMs: config.engine.maxBackoffMs, jitterRatio: 0 });
    return engine;
  } finally {
    await releaseLock();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runDemoLoop();
