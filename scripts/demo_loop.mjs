#!/usr/bin/env node
/** DEMO-only continuous Trader composition. It never falls back to another host. */
import { access, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/config/env.mjs';
import { loadDemoCredentials, DEMO_SYMBOL } from '../src/config/demo.mjs';
import { createBybitDemoRestClient } from '../src/demo/rest-client.mjs';
import { createDemoExecutionAdapter } from '../src/execution/demo-adapter.mjs';
import { createDemoSession } from '../src/session/demo-session-v2.mjs';
import { createJournal, createJournalEvent, JOURNAL_EVENT } from '../src/state/journal.mjs';
import { createRestMarketDataAdapter } from '../src/market/rest-market-data-adapter.mjs';
import { createTopUniverseMarketData, ENGINE_TIMEFRAMES } from '../src/market/top-universe.mjs';
import { createTradingEngine } from '../src/ai/trading-engine.mjs';
import { createMarketGate, createFingerprintStore } from '../src/ai/market-gate.mjs';
import { createOpsControl } from '../src/ops/control.mjs';
import { createCodexCliTransport } from '../src/providers/codex/codex-cli-transport.mjs';
import { loadTraderProviderConfig } from '../src/config/codex.mjs';
import { createTraderDecisionServiceFromConfig } from '../src/ai/trader-decision-service.mjs';
import { loadTraderSkills } from '../src/ai/trader-skills.mjs';
import { createControlledDemoTrader } from '../src/ai/controlled-demo-trader.mjs';
import { createKillSwitch } from '../src/risk/kill-switch.mjs';
import { createLogger } from '../src/util/logger.mjs';
import { NetworkError } from '../src/errors/taxonomy.mjs';

export const DEMO_MARKET_STEP_TIMEOUT_MS = 75_000;

/**
 * Build the only cost model the Demo Trader may rely on. Fees come from the
 * existing explicit simulation configuration; slippage is unavailable until an
 * operator supplies PAPER_SLIPPAGE_BPS. This makes no claim about actual costs.
 */
export function createDemoCostModel(paper) {
  if (!paper?.costAssumptionsExplicit) {
    return Object.freeze({ reason: 'PAPER_TAKER_FEE_RATE, PAPER_EXIT_FEE_RATE, and PAPER_SLIPPAGE_BPS must all be explicitly configured; synthetic simulator defaults are not decision-cost assumptions.' });
  }
  if (!Number.isFinite(paper.takerFeeRate) || !Number.isFinite(paper.exitFeeRate) || !Number.isFinite(paper.slippageBps)) {
    return Object.freeze({ reason: 'Explicit Demo cost assumptions are incomplete or invalid.' });
  }
  return Object.freeze({
    entryFeeRate: paper.takerFeeRate,
    exitFeeRate: paper.exitFeeRate,
    slippageBps: paper.slippageBps,
    source: 'PAPER_TAKER_FEE_RATE, PAPER_EXIT_FEE_RATE, PAPER_SLIPPAGE_BPS (explicit Demo assumptions)',
  });
}

/** Resolve the only permitted controlled source without changing the default Codex path. */
export async function createDemoTrader({ config, providerConfig, transport, journal, logger, readArtifact = readFile, createCodexTrader = createTraderDecisionServiceFromConfig, loadSkills = loadTraderSkills }) {
  const controlledFile = config.engine.demoControlledVerdictFile;
  if (controlledFile === '') {
    const skills = await loadSkills();
    return { trader: createCodexTrader({ config: providerConfig, transport, journal, logger, skills, callPurpose: config.engine.callPurpose }), name: `codex:${providerConfig.model}` };
  }
  if (config.tradingMode !== 'DEMO') throw new Error('DEMO_CONTROLLED_VERDICT_FILE is DEMO-only; refusing non-DEMO execution.');
  const artifact = JSON.parse(await readArtifact(controlledFile, 'utf8'));
  return { trader: createControlledDemoTrader(artifact, journal), name: 'controlled-demo-verdict' };
}

/**
 * Preserve deterministic reconciliation and exchange-side protection when the
 * optional model is disabled or temporarily unavailable.  This has no order
 * surface: it is intentionally a non-decision that the engine retries on its
 * normal cadence once provider access returns.
 */
export function createUnavailableDemoTrader(reason = 'AI_UNAVAILABLE') {
  return Object.freeze({
    async decide() {
      return {
        ok: false,
        status: reason,
        telemetry: { cost: { estimated: false, spent: false, input: 0, output: 0, unit: 'tokens' } },
      };
    },
  });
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

/**
 * Let an operator-initiated graceful stop unwind `runDemoLoop` so its `finally`
 * releases the single-loop lock. Without this bridge, Node's default SIGTERM
 * exit leaves the lock behind and the supervisor correctly refuses every
 * replacement child as a possible concurrent trader.
 */
export function installDemoLoopSignalHandlers({ engine, processRef = process }) {
  if (!engine || typeof engine.stop !== 'function') throw new TypeError('demo loop signal handlers require an engine with stop()');
  let stopping = false;
  const requestStop = () => {
    if (stopping) return;
    stopping = true;
    engine.stop();
  };
  processRef.once('SIGTERM', requestStop);
  processRef.once('SIGINT', requestStop);
  return () => {
    processRef.off('SIGTERM', requestStop);
    processRef.off('SIGINT', requestStop);
  };
}

/** Keep servicing symbols executable until a successful read proves them FLAT. */
export function createDemoPositionAwareAllowlistProvider({ getScannedUniverse, getOpenPositions, startupPositionSymbols = [] }) {
  const protectedSymbols = new Set(startupPositionSymbols.filter((symbol) => typeof symbol === 'string'));
  return async () => {
    try {
      const openSymbols = new Set((await getOpenPositions())
        .filter((position) => Number(position?.size) > 0 && typeof position.symbol === 'string')
        .map((position) => position.symbol));
      for (const symbol of protectedSymbols) if (!openSymbols.has(symbol)) protectedSymbols.delete(symbol);
      for (const symbol of openSymbols) protectedSymbols.add(symbol);
    } catch {
      // Preserve the last confirmed open set if a reconciliation read fails.
    }
    return [...new Set([...(getScannedUniverse() ?? []), ...protectedSymbols])];
  };
}

/** A recovered position may retain exchange-native reduce-only SL/TP orders. */
export function hasNonProtectiveWorkingOrders(openPositions, workingOrders) {
  const positionSymbols = new Set((openPositions ?? []).map((position) => position.symbol));
  return (workingOrders ?? []).some((order) => order.reduceOnly !== true || !positionSymbols.has(order.symbol));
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

/**
 * Acquire the DEMO single-loop guard without stale-lock takeover.
 *
 * Node has no portable compare-and-swap or advisory-file-lock primitive. An
 * unlink/recreate "reclaim" lets competing supervisors erase a newly created
 * lock after both observed one stale PID, creating two loops. Refusing every
 * existing lock is fail-closed: an operator must inspect and remove an orphan
 * explicitly rather than risking duplicate DEMO orders.
 */
async function lockOwnerIsLive(owner, isProcessLive) {
  return Number.isSafeInteger(owner?.pid) && owner.pid > 0 && await isProcessLive(owner.pid);
}

/**
 * Take over only an orphaned lock while a second exclusive recovery guard keeps
 * normal executors out of the brief archive/create window.  The original lock
 * is renamed, never deleted, so recovery remains auditable.
 */
export async function recoverStaleLock(file, { isProcessLive = async (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error?.code === 'ESRCH') return false; if (error?.code === 'EPERM') return true; throw error; }
}, now = () => new Date().toISOString(), token = randomUUID() } = {}) {
  const recoveryFile = `${file}.recovery`;
  let recovery;
  try {
    recovery = await open(recoveryFile, 'wx');
  } catch (error) {
    if (error?.code === 'EEXIST') return { recovered: false, reason: 'RECOVERY_IN_PROGRESS' };
    throw error;
  }
  try {
    const raw = await readFile(file, 'utf8').catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error));
    if (raw === null) return { recovered: false, reason: 'LOCK_GONE' };
    let owner;
    try { owner = JSON.parse(raw); } catch { return { recovered: false, reason: 'LOCK_OWNER_UNPARSEABLE' }; }
    if (await lockOwnerIsLive(owner, isProcessLive)) return { recovered: false, reason: 'LIVE_OWNER', owner: { pid: owner.pid } };
    const archive = `${file}.stale-${owner.pid}-${now().replace(/[:.]/g, '-')}-${token}`;
    await rename(file, archive);
    return { recovered: true, archive, owner: { pid: owner.pid } };
  } finally {
    await recovery.close();
    await rm(recoveryFile, { force: true });
  }
}

export async function acquireLock(file, { pid = process.pid, token = randomUUID(), recoverStale = false, isProcessLive, onRecovery } = {}) {
  await mkdir(dirname(file), { recursive: true });
  let handle;
  try {
    await access(`${file}.recovery`, constants.F_OK).then(() => { throw new Error(`DEMO loop lock recovery is in progress at ${file}; refusing concurrent execution.`); }).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
    handle = await open(file, 'wx');
  } catch (error) {
    if (error?.code === 'EEXIST') {
      if (recoverStale) {
        const recovery = await recoverStaleLock(file, { isProcessLive });
        if (recovery.recovered) {
          await onRecovery?.(recovery);
          return acquireLock(file, { pid, token, recoverStale: false, isProcessLive, onRecovery });
        }
        throw new Error(`DEMO loop lock exists at ${file}; stale recovery refused: ${recovery.reason}.`);
      }
      throw new Error(`DEMO loop lock exists at ${file}; refusing concurrent execution (automatic stale-lock takeover is disabled).`);
    }
    throw error;
  }
  const owner = JSON.stringify({ pid, token });
  await handle.writeFile(owner, 'utf8');
  return async () => {
    await handle.close();
    // Do not erase a lock that explicit operator recovery may have replaced.
    const current = await readFile(file, 'utf8').catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error));
    if (current === owner) await rm(file, { force: true });
  };
}

export async function runDemoLoop(dependencies = {}) {
  const config = dependencies.config ?? loadConfig();
  if (config.tradingMode !== 'DEMO') throw new Error('demo:loop requires TRADING_MODE=DEMO; no PAPER, TESTNET, or LIVE fallback exists.');
  const credentials = dependencies.credentials ?? loadDemoCredentials();
  const logger = dependencies.logger ?? createLogger('DEMO_LOOP');
  const trace = (step, fields = {}) => logger.info('demo iteration trace', { timestamp: new Date().toISOString(), step, ...fields });
  const stateFile = `${config.paper.stateFile}.demo`;
  const journalFile = `${config.paper.journalFile}.demo`;
  const journal = createJournal({ filePath: journalFile });
  const releaseLock = await (dependencies.acquireLock ?? acquireLock)(`${stateFile}.lock`, {
    recoverStale: true,
    onRecovery: async (recovery) => {
      await journal.record(createJournalEvent({
        eventType: JOURNAL_EVENT.RUNTIME_ERROR,
        reason: 'STALE_LOCK_RECOVERED',
        metadata: { staleLockArchive: recovery.archive, staleOwnerPid: recovery.owner?.pid ?? null },
      }));
      logger.warn('recovered stale DEMO loop lock', { archive: recovery.archive, staleOwnerPid: recovery.owner?.pid ?? null });
    },
  });
  const startedAt = new Date().toISOString();
  try {
    const client = dependencies.client ?? createBybitDemoRestClient({ demo: true, baseUrl: config.bybitBaseUrl, apiKey: credentials['apiKey'], apiSecret: credentials['apiSecret'], category: 'linear' });
    if (client.baseUrl !== 'https://api-demo.bybit.com') throw new Error('DEMO loop refuses a non-Demo REST endpoint.');
    await bounded('startup server-time', () => client.getServerTime());
    // Goal 2: startup reconciliation covers the WHOLE linear USDT perp scope.
    // api-demo refuses unfiltered /position/list and /order/realtime (retCode
    // 10001) but accepts settleCoin=USDT, which is exactly the tradeable Demo
    // scope (the instruments layer pins every order to USDT settlement).
    const SCOPE = { settleCoin: 'USDT' };
    const [positions, orders] = await bounded('startup reconciliation', () => Promise.all([client.getPositions(SCOPE), client.getOpenOrders(SCOPE)]));
    const openPositions = (positions.list ?? []).filter((position) => Number(position.size) > 0);
    const workingOrders = (orders.list ?? []).filter((order) => ['New', 'PartiallyFilled', 'Untriggered'].includes(order.orderStatus));
    // Exchange-native SL/TP orders are reduce-only and must not prevent an
    // existing protected position from recovering into deterministic servicing.
    // Any other working order remains an unknown execution state and fails
    // closed before the loop can consider a new entry.
    if (hasNonProtectiveWorkingOrders(openPositions, workingOrders)) throw new Error('DEMO startup reconciliation found non-protective working orders; refusing a new entry until they are reconciled.');
    logger.info('demo startup reconciled', { host: client.baseUrl, openPositions: openPositions.length, workingOrders: workingOrders.length });

    const killSwitch = dependencies.killSwitch ?? createKillSwitch();
    // Goal 1: the file-backed ops control (pause marker, heartbeat, kill wrap).
    const opsControl = dependencies.opsControl ?? createOpsControl({
      pauseFile: 'data/paper/OPS_PAUSE',
      killSwitchFile: config.engine.killSwitchFile,
      heartbeatFile: 'data/paper/ops-heartbeat.json',
    });
    // The execution whitelist follows the universe the loop actually scans,
    // plus every symbol whose latest reconciliation shows it open. A displaced
    // symbol remains protected until a later read proves it FLAT.
    let scannedUniverse = [DEMO_SYMBOL];
    const startupPositionSymbols = openPositions.map((position) => position.symbol).filter((symbol) => typeof symbol === 'string');
    const getOpenPositions = async () => (await bounded('account position reconciliation', () => client.getPositions(SCOPE))).list ?? [];
    const symbolAllowlistProvider = createDemoPositionAwareAllowlistProvider({
      getScannedUniverse: () => scannedUniverse,
      getOpenPositions,
      startupPositionSymbols,
    });
    const session = await createDemoSession({ adapter: createDemoExecutionAdapter({
      demo: true, client,
      accountProvider: async () => ({ positions: await getOpenPositions() }),
      journal, killSwitch,
      symbolAllowlistProvider,
    }), riskConfig: config.risk, journal, stateFile, killSwitch });
    const refreshKillSwitch = createDemoKillSwitchRefresh({ session, killSwitchFile: config.engine.killSwitchFile, exists: dependencies.exists });
    const providerConfig = (dependencies.loadTraderProviderConfig ?? loadTraderProviderConfig)();
    const traderSource = providerConfig.enabled
      ? await createDemoTrader({
        config,
        providerConfig,
        transport: (dependencies.createCodexCliTransport ?? createCodexCliTransport)({ command: providerConfig.command, timeoutMs: providerConfig.timeoutMs, maxCallsPerHour: providerConfig.maxCallsPerHour, env: providerConfig.childEnv, logger }),
        journal: session.journal,
        logger,
        readArtifact: dependencies.readArtifact ?? readFile,
        createCodexTrader: dependencies.createTraderDecisionServiceFromConfig ?? createTraderDecisionServiceFromConfig,
      })
      : { trader: createUnavailableDemoTrader('AI_DISABLED'), name: 'ai-unavailable' };
    const trader = traderSource.trader;
    const publicAdapter = dependencies.publicAdapter ?? createRestMarketDataAdapter({ baseUrl: config.bybitBaseUrl, category: 'linear', timeoutMs: config.paper.market.requestTimeoutMs });
    // Goal 2: the TOP-10 scan replaces the BTCUSDT-only snapshot path. The
    // universe re-ranks at most every universeRefreshMs; each cycle fetches
    // multi-timeframe data for every ranked symbol (all-or-nothing fail-closed,
    // the same contract paper:loop already enforces).
    const marketData = dependencies.marketData ?? createTopUniverseMarketData({
      adapter: publicAdapter,
      limit: config.engine.topN,
      timeframes: ENGINE_TIMEFRAMES,
      candleLimit: config.paper.market.defaultCandleLimit,
      minTurnover24hUsd: config.engine.minTurnover24hUsd,
      universeRefreshMs: config.engine.universeRefreshMs,
      now: dependencies.now,
    });
    const tracingMarketData = {
      getSnapshots: async () => {
        trace('market_data_fetch_start');
        const scanned = await marketData.getSnapshots();
        scannedUniverse = scanned.map((snapshot) => snapshot.symbol);
        await symbolAllowlistProvider();
        trace('market_data_fetch_end', { symbols: scannedUniverse.length });
        return scanned;
      },
      getSnapshot: (symbol) => marketData.getSnapshot(symbol),
    };
    // Goals 3-5: the deterministic gate decides WHETHER the Trader is called.
    // Disabling it (PAPER_ENGINE_PRESCREEN_ENABLED=false) restores per-cycle
    // scan behavior but never bypasses the budget gate.
    const gate = config.engine.preScreenEnabled === false ? null : (dependencies.gate ?? createMarketGate({
      store: createFingerprintStore(resolve(config.engine.fingerprintFile)),
      limits: { entryMinSpacingMs: config.engine.entryMinSpacingMs, entryTimeframes: ['1', '3', '5'] },
    }));
    const engine = createTradingEngine({
      session,
      marketData: tracingMarketData,
      trader,
      gate,
      purpose: config.engine.callPurpose,
      paused: () => opsControl.isPaused(),
      maxSnapshotAgeMs: config.engine.snapshotMaxAgeMs,
      // Align deterministic break-even math with the fee assumptions supplied
      // in the Trader context. Slippage remains decision-time only.
      fees: { entryRate: config.paper.takerFeeRate, exitRate: config.paper.exitFeeRate },
      costModel: createDemoCostModel(config.paper),
      budget: {
        maxCallsPerHour: config.engine.maxCallsPerHour,
        maxCallsPerDay: config.engine.maxCallsPerDay,
        maxCostPerDay: config.engine.maxCostPerDay,
        testMaxCallsPerDay: config.engine.testMaxCallsPerDay,
        opsMaxCallsPerDay: config.engine.opsMaxCallsPerDay,
        maxEntryCallsPerDay: config.engine.maxEntryCallsPerDay,
      },
      logger,
      now: dependencies.now,
      sleep: dependencies.sleep,
      random: dependencies.random,
      beforeCycle: refreshKillSwitch,
      beforeSubmit: refreshKillSwitch,
      // Goal 1: a durable per-cycle heartbeat for ops:status. The engine
      // swallows observer errors by design — status must never break trading.
      afterCycle: async (result) => {
        const account = await session.getAccountState().catch(() => null);
        // Working-order count via a bounded private read: a stall here must
        // never hold the trading loop (10s cap, failure ⇒ null, not hang).
        let workingOrders = null;
        let orderTimer;
        try {
          const orders = await Promise.race([
            client.getOpenOrders(SCOPE),
            new Promise((_, reject) => { orderTimer = setTimeout(() => reject(new Error('heartbeat order read timeout')), 10_000); }),
          ]);
          workingOrders = (orders?.list ?? []).filter((order) => ['New', 'PartiallyFilled', 'Untriggered'].includes(order.orderStatus)).map((order) => ({ symbol: order.symbol, status: order.orderStatus, qty: order.qty }));
        } catch {
          workingOrders = null;
        } finally {
          clearTimeout(orderTimer);
        }
        await opsControl.heartbeat({
          pid: process.pid,
          startedAt,
          lastCycleAt: new Date().toISOString(),
          lastCycleStatus: result?.status ?? null,
          entryStatus: result?.entry?.status ?? null,
          universe: scannedUniverse,
          positions: (account?.positions ?? []).map((position) => ({ symbol: position.symbol, side: position.side, quantity: position.quantity, entryPrice: position.entryPrice, stopLoss: position.stopLoss ?? null, takeProfit: position.takeProfit ?? null })),
          workingOrders,
          equity: account?.equityUsd ?? null,
          trader: traderSource.name,
          virtualEquityUsd: 300,
        });
      },
    });
    const removeSignalHandlers = installDemoLoopSignalHandlers({ engine });
    try {
      await engine.recover();
      logger.info('demo loop started', { host: client.baseUrl, topN: config.engine.topN, trader: traderSource.name, purpose: config.engine.callPurpose, gate: gate !== null, virtualEquityUsd: 300 });
      await engine.run({ intervalMs: config.engine.intervalMs, maxBackoffMs: config.engine.maxBackoffMs, jitterRatio: 0 });
    } finally {
      removeSignalHandlers();
    }
    return engine;
  } finally {
    await releaseLock();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runDemoLoop();
