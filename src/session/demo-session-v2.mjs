import { ConfigError } from '../config/config-error.mjs';
import { REASON_CODE } from '../domain/reason-code.mjs';
import { normalizeSymbol } from '../domain/proposal.mjs';
import { evaluateTrade } from '../risk/risk-engine.mjs';
import { assertKillSwitch, createKillSwitch } from '../risk/kill-switch.mjs';
import { toRiskInstrumentView } from '../market/instrument-info.mjs';
import { toRiskAccountView } from '../state/paper-account.mjs';
import { assertExecutionAdapter } from '../execution/execution-adapter.mjs';
import { readJson, writeJsonAtomic } from '../state/jsonl-file.mjs';

const REALIZED_FILL_EVENTS = new Set(['POSITION_PARTIALLY_CLOSED', 'POSITION_CLOSED']);

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function utcDay(value) {
  const at = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : null;
}

/**
 * Fold exchange-confirmed executions, funding records and current positions into
 * the Demo virtual account.  Exchange identifiers are deduplicated because
 * Bybit execution pages may overlap while a process is restarted.
 */
export function buildDemoVirtualLedger({ executions = [], funding = [], positions = [], timestamp = Date.now(), virtualEquityUsd = 300 } = {}) {
  const today = utcDay(timestamp);
  const seenExecutions = new Set();
  const seenFunding = new Set();
  let realizedPnlUsd = 0;
  let feesUsd = 0;
  let fundingUsd = 0;
  let dailyRealizedPnlUsd = 0;
  let tradesToday = 0;
  for (const fill of executions) {
    const id = fill?.execId ?? fill?.executionId ?? fill?.orderId;
    if (typeof id === 'string' && id !== '') {
      if (seenExecutions.has(id)) continue;
      seenExecutions.add(id);
    }
    const pnl = number(fill?.execPnl ?? fill?.closedPnl ?? fill?.pnl);
    const fee = Math.abs(number(fill?.execFee ?? fill?.fee));
    realizedPnlUsd += pnl;
    feesUsd += fee;
    const day = utcDay(fill?.execTime ?? fill?.createdTime ?? fill?.timestamp);
    if (day === today) {
      dailyRealizedPnlUsd += pnl - fee;
      if ((fill?.execType === 'Trade' || fill?.execType == null) && (fill?.isMaker === false || fill?.isMaker === '0') && number(fill?.execQty ?? fill?.qty) > 0 && number(fill?.execPnl ?? fill?.closedPnl ?? fill?.pnl) === 0) tradesToday += 1;
    }
  }
  for (const record of funding) {
    const id = record?.id ?? record?.transactionId ?? record?.execId;
    if (typeof id === 'string' && id !== '') {
      if (seenFunding.has(id)) continue;
      seenFunding.add(id);
    }
    const amount = number(record?.change ?? record?.cashFlow ?? record?.funding ?? record?.amount);
    fundingUsd += amount;
    if (utcDay(record?.transactionTime ?? record?.execTime ?? record?.createdTime ?? record?.timestamp) === today) dailyRealizedPnlUsd += amount;
  }
  const unrealizedPnlUsd = positions.reduce((sum, position) => sum + number(position?.unrealizedPnlUsd ?? position?.unrealisedPnl), 0);
  const equityUsd = virtualEquityUsd + realizedPnlUsd - feesUsd + fundingUsd + unrealizedPnlUsd;
  return Object.freeze({ equityUsd, availableBalanceUsd: equityUsd, realizedPnlUsd, unrealizedPnlUsd, feesUsd, fundingUsd, dailyRealizedPnlUsd, tradesToday, peakEquityUsd: equityUsd });
}

/** Derive the current UTC day's realized result from canonical exit fills. */
export function deriveDailyRealizedPnlFromJournal(events, timestamp = Date.now()) {
  const tradingDay = new Date(timestamp).toISOString().slice(0, 10);
  return (events ?? []).reduce((total, event) => {
    if (!REALIZED_FILL_EVENTS.has(event?.eventType) || typeof event?.timestamp !== 'string' || event.timestamp.slice(0, 10) !== tradingDay) return total;
    const pnl = Number(event.pnl);
    return Number.isFinite(pnl) ? total + pnl : total;
  }, 0);
}

/** Replay the virtual ledger entirely from append-only canonical exit fills. */
export function replayDemoVirtualAccount(events, timestamp = Date.now(), virtualEquityUsd = 300) {
  const tradingDay = new Date(timestamp).toISOString().slice(0, 10);
  let dailyRealizedPnlUsd = 0;
  let peakEquityUsd = virtualEquityUsd;
  for (const event of events ?? []) {
    if (!REALIZED_FILL_EVENTS.has(event?.eventType) || event?.timestamp?.slice(0, 10) !== tradingDay) continue;
    const pnl = Number(event.pnl);
    if (!Number.isFinite(pnl)) continue;
    dailyRealizedPnlUsd += pnl;
    peakEquityUsd = Math.max(peakEquityUsd, virtualEquityUsd + dailyRealizedPnlUsd);
  }
  return { dailyRealizedPnlUsd, peakEquityUsd };
}

/** DEMO port parity: submit/reducePosition/account/position/kill-switch. */
export async function createDemoSession(options) {
  if (!options?.adapter) throw new ConfigError('createDemoSession requires a DEMO ExecutionAdapter');
  const adapter = assertExecutionAdapter(options.adapter);
  if (adapter.kind() !== 'DEMO') throw new ConfigError('createDemoSession requires a DEMO adapter');
  // Demo entries are exchange orders. The engine must be able to reserve and
  // replay their dedupe identities before an order can be submitted; accepting
  // an in-memory-only DEMO session would lose that safety boundary on restart.
  const journal = options.journal;
  if (!journal || typeof journal.record !== 'function' || typeof journal.read !== 'function') {
    throw new ConfigError('createDemoSession requires a durable journal with record() and read()');
  }
  const killSwitch = assertKillSwitch(options.killSwitch ?? createKillSwitch());
  // Demo exchange wallet equity is deliberately never read for sizing. The
  // session owns a small virtual ledger; operational PnL reconciliation is
  // performed from fills rather than the Demo wallet's seeded balance.
  const virtualEquityUsd = options.virtualEquityUsd ?? 300;
  if (!Number.isFinite(virtualEquityUsd) || virtualEquityUsd !== 300) throw new ConfigError('DEMO virtual equity is fixed at 300 USDT');
  const stateFile = options.stateFile ?? null;
  let persisted = null;
  if (stateFile) {
    try {
      persisted = await readJson(stateFile);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new ConfigError('DEMO virtual-account state is unreadable; refusing to reset limits implicitly');
    }
  }
  if (persisted !== null && (persisted.virtualEquityUsd !== 300 || !Number.isFinite(persisted.tradesToday) || !Number.isFinite(persisted.dailyRealizedPnlUsd) || !Number.isFinite(persisted.peakEquityUsd))) {
    throw new ConfigError('DEMO virtual-account state is invalid; refusing to reset limits implicitly');
  }
  let tradesToday = persisted?.tradesToday ?? 0;
  let dailyRealizedPnlUsd = persisted?.dailyRealizedPnlUsd ?? 0;
  let peakEquityUsd = persisted?.peakEquityUsd ?? virtualEquityUsd;
  async function refreshVirtualLedger() {
    if (typeof adapter.getVirtualLedger === 'function') {
      const current = await adapter.getVirtualLedger();
      if (current !== null) {
        virtualLedger = current;
        tradesToday = current.tradesToday;
        dailyRealizedPnlUsd = current.dailyRealizedPnlUsd;
        peakEquityUsd = Math.max(peakEquityUsd, current.peakEquityUsd);
        return current;
      }
    }
    const { events } = await journal.read();
    const replay = replayDemoVirtualAccount(events, Date.now(), virtualEquityUsd);
    dailyRealizedPnlUsd = replay.dailyRealizedPnlUsd;
    peakEquityUsd = replay.peakEquityUsd;
    virtualLedger = { equityUsd: virtualEquityUsd, availableBalanceUsd: virtualEquityUsd, realizedPnlUsd: dailyRealizedPnlUsd, unrealizedPnlUsd: 0, feesUsd: 0, fundingUsd: 0, ...replay, tradesToday };
    return virtualLedger;
  }
  let virtualLedger = { equityUsd: virtualEquityUsd, availableBalanceUsd: virtualEquityUsd, realizedPnlUsd: 0, unrealizedPnlUsd: 0, feesUsd: 0, fundingUsd: 0, dailyRealizedPnlUsd, peakEquityUsd, tradesToday };
  async function persist() {
    if (!stateFile) return;
    await writeJsonAtomic(stateFile, JSON.stringify({ virtualEquityUsd, tradesToday, dailyRealizedPnlUsd, peakEquityUsd }));
  }
  const view = (market) => ({ markPrice: market.markPrice, bestBid: market.bid, bestAsk: market.ask, instrument: market.instrument ? toRiskInstrumentView(market.instrument) : undefined });
  async function account() {
    // The journal is the fill source of truth. Never infer realized PnL from
    // the seeded Demo wallet or an open position's unrealized mark.
    await refreshVirtualLedger();
    const positions = await adapter.getOpenPositions();
    // `toRiskAccountView` consumes the canonical `positions` collection. Keep
    // the legacy `openPositions` alias for existing session observers, but do
    // not hand the Risk Engine an account shape that cannot be projected.
    return { ...virtualLedger, dailyRealizedPnlUsd, peakEquityUsd, tradesToday, tradedSymbolsToday: [], positions, openPositions: positions, openOrders: [] };
  }
  return Object.freeze({ mode: 'DEMO', adapterKind: 'DEMO', journal, getAccountState: account, getOpenPositions: () => adapter.getOpenPositions(), async getPosition(symbol) { const normalized = normalizeSymbol(symbol); return normalized.ok ? adapter.getPosition(normalized.value) : null; },
    async submit({ proposal, market } = {}) { const riskResult = evaluateTrade({ proposal, account: toRiskAccountView(await account()), market: view(market), riskConfig: options.riskConfig, killSwitchEngaged: killSwitch.isEngaged() }); if (!riskResult.approved) return { approved: false, executed: false, riskResult, reasonCode: riskResult.reasonCode, message: riskResult.message }; const executionResult = await adapter.openPosition({ proposal, riskResult, market }); if (!executionResult.ok) return { approved: true, executed: false, riskResult, executionResult, reasonCode: executionResult.reasonCode, message: executionResult.message }; tradesToday += 1; await persist(); return { approved: true, executed: true, riskResult, executionResult }; },
    async reducePosition(input) { const position = await adapter.getPosition(input?.symbol); const result = await adapter.reducePosition({ ...input, side: position?.side }); if (result.ok) await refreshVirtualLedger(); await persist(); return result; }, async closePosition(input) { const position = await adapter.getPosition(input?.symbol); const result = await adapter.closePosition({ ...input, quantity: input?.quantity ?? Number(position?.quantity ?? position?.size), side: position?.side }); if (result.ok) await refreshVirtualLedger(); await persist(); return result; }, modifyPositionProtection: (input) => adapter.modifyPositionProtection(input), onMarketUpdate: (market) => adapter.onMarketUpdate(market), async engageKillSwitch(reason) { const state = killSwitch.engage(reason); if (typeof adapter.emergencyFlatten !== 'function') return { ...state, flattened: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'DEMO adapter cannot prove emergency flatten capability.' }; try { const flatten = await adapter.emergencyFlatten(); return { ...state, flattened: flatten?.ok === true, flatten }; } catch { return { ...state, flattened: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'DEMO emergency flatten outcome is unknown; kill switch remains engaged.' }; } }, async disengageKillSwitch() { return killSwitch.disengage(); }, killSwitchState: () => killSwitch.snapshot(), persist,
  });
}
