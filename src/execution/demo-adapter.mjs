import { ConfigError } from '../config/config-error.mjs';
import { DEMO_BUDGET_USD, DEMO_REST_BASE_URL, DEMO_SYMBOL } from '../config/demo.mjs';
import { REASON_CODE } from '../domain/reason-code.mjs';
import { assertExecutionAdapter } from './execution-adapter.mjs';
import { createJournalEvent, JOURNAL_EVENT } from '../state/journal.mjs';
import { createClientOrderId, createIdempotencyKey } from '../reconciliation/idempotency.mjs';

const RECONCILE_ATTEMPTS = 3;
const MAX_EMERGENCY_ORDER_PAGES = 20;
const WORKING_ORDER_STATUSES = new Set(['New', 'PartiallyFilled', 'Untriggered']);

const DEFAULT_INSTRUMENT_SPEC = Object.freeze({ qtyStep: 0.001, minOrderQty: 0.001, tickSize: 0.1 });

function parseInstrumentSpec(result, symbol) {
  const row = (result?.list ?? []).find((item) => item?.symbol === symbol);
  const lot = row?.lotSizeFilter ?? {};
  const price = row?.priceFilter ?? {};
  const numeric = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return Object.freeze({
    qtyStep: numeric(lot.qtyStep, DEFAULT_INSTRUMENT_SPEC.qtyStep),
    minOrderQty: numeric(lot.minOrderQty, DEFAULT_INSTRUMENT_SPEC.minOrderQty),
    tickSize: numeric(price.tickSize, DEFAULT_INSTRUMENT_SPEC.tickSize),
  });
}

function floorQuantity(quantity, spec) {
  const units = Math.floor((quantity / spec.qtyStep) + 1e-9);
  return Number((units * spec.qtyStep).toFixed(12));
}

function roundPrice(price, spec) {
  return Number((Math.round(price / spec.tickSize) * spec.tickSize).toFixed(12));
}

function decimalString(value) {
  const number = Number(value);
  return Number.isInteger(number) ? String(number) : String(Number(number.toPrecision(15)));
}

function normalizePrice(price, spec) {
  return decimalString(roundPrice(Number(price), spec));
}

function normalizeQuantity(quantity, spec) {
  return decimalString(floorQuantity(Number(quantity), spec));
}

function errorExchangeDetail(error) {
  const retCode = error?.details?.retCode;
  if (retCode == null || retCode === 0) return '';
  const retMsg = error?.details?.retMsg ?? error?.message ?? '';
  return ` exchange retCode=${retCode}${retMsg ? ` retMsg=${retMsg}` : ''}`;
}

/** Translate a raw Bybit V5 row into TradingEngine's position shape. */
export function normalizeDemoPosition(raw) {
  if (raw === null || typeof raw !== 'object') return null;
  const side = raw.side === 'Buy' ? 'LONG' : raw.side === 'Sell' ? 'SHORT' : null;
  const quantity = Number(raw.size);
  const entryPrice = Number(raw.entryPrice ?? raw.avgPrice);
  if (typeof raw.symbol !== 'string' || raw.symbol === '' || side === null || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(entryPrice) || entryPrice <= 0) return null;
  const optionalNumber = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };
  const positionIdx = Number(raw.positionIdx);
  const riskId = Number(raw.riskId);
  return Object.freeze({
    symbol: raw.symbol,
    side,
    quantity,
    entryPrice,
    leverage: optionalNumber(raw.leverage) ?? 1,
    stopLoss: optionalNumber(raw.stopLoss),
    takeProfit: optionalNumber(raw.takeProfit),
    markPrice: optionalNumber(raw.markPrice),
    unrealizedPnlUsd: Number.isFinite(Number(raw.unrealisedPnl)) ? Number(raw.unrealisedPnl) : 0,
    positionIdx: Number.isSafeInteger(positionIdx) ? positionIdx : 0,
    riskId: Number.isSafeInteger(riskId) ? riskId : undefined,
  });
}

export function createDemoExecutionAdapter(options) {
  if (!options || options.demo !== true) throw new ConfigError('DemoExecutionAdapter requires explicit demo=true');
  const { client, accountProvider, journal } = options;
  if (!client || client.demo !== true || client.baseUrl !== DEMO_REST_BASE_URL || typeof client.placeOrder !== 'function' || typeof client.setTradingStop !== 'function') throw new ConfigError('DemoExecutionAdapter requires an api-demo.bybit.com Demo client with protection capability');
  if (typeof accountProvider !== 'function') throw new ConfigError('DemoExecutionAdapter requires accountProvider');
  if (!journal || typeof journal.record !== 'function') throw new ConfigError('DemoExecutionAdapter requires a durable journal');
  const sleep = options.sleep ?? (async () => {});
  const killSwitch = options.killSwitch;
  const protectionTickSize = options.protectionTickSize ?? 0.1;
  // Demo-ops v1 (goal 2): the executable symbol set is DEMO_SYMBOL plus an
  // operator-supplied allowlist. In the Demo loop, that provider retains every
  // live position through TOP-N displacement. Default entries remain
  // BTCUSDT-only; widening never changes DEMO_BUDGET_USD or the Risk Engine's
  // per-symbol cap.
  const staticSymbols = new Set([DEMO_SYMBOL]);
  for (const symbol of Array.isArray(options.symbolAllowlist) ? options.symbolAllowlist : []) {
    if (typeof symbol === 'string' && /^[A-Z0-9]{2,20}$/.test(symbol.trim().toUpperCase())) staticSymbols.add(symbol.trim().toUpperCase());
  }
  if (options.symbolAllowlistProvider !== undefined && options.symbolAllowlistProvider !== null && typeof options.symbolAllowlistProvider !== 'function') {
    throw new ConfigError('DemoExecutionAdapter symbolAllowlistProvider must be a function');
  }
  const allowlistProvider = typeof options.symbolAllowlistProvider === 'function' ? options.symbolAllowlistProvider : null;
  async function allowedSymbols() {
    const set = new Set(staticSymbols);
    if (allowlistProvider !== null) {
      let dynamic;
      try { dynamic = await allowlistProvider(); } catch { dynamic = []; }
      for (const symbol of dynamic ?? []) {
        if (typeof symbol === 'string' && /^[A-Z0-9]{2,20}$/.test(symbol.trim().toUpperCase())) set.add(symbol.trim().toUpperCase());
      }
    }
    return set;
  }
  const isAllowedSymbol = async (symbol) => typeof symbol === 'string' && (await allowedSymbols()).has(symbol.trim().toUpperCase());
  const instrumentSpecProvider = options.instrumentSpecProvider;
  if (instrumentSpecProvider !== undefined && typeof instrumentSpecProvider !== 'function') throw new ConfigError('DemoExecutionAdapter instrumentSpecProvider must be a function');
  // Per-symbol: a TOP-N universe must never reuse BTCUSDT's tick/lot for
  // another instrument. The cache key is the normalized symbol.
  const instrumentSpecs = new Map();
  // An orderLinkId is deterministic for an entry intent. Keep its claim until
  // an explicit reconciliation proves the outcome, so a caller retry cannot
  // create a second Demo order while the first result is ambiguous.
  const entryClaims = new Set();
  if (!Number.isFinite(protectionTickSize) || protectionTickSize <= 0) throw new ConfigError('DemoExecutionAdapter protectionTickSize must be a finite number > 0');

  async function instrumentSpecFor(symbol) {
    const key = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
    const cached = instrumentSpecs.get(key);
    if (cached) return cached;
    let spec;
    if (typeof instrumentSpecProvider === 'function') {
      spec = Object.freeze({ ...DEFAULT_INSTRUMENT_SPEC, ...instrumentSpecProvider(symbol) });
    } else if (typeof client.getInstrumentsInfo !== 'function') {
      spec = DEFAULT_INSTRUMENT_SPEC;
    } else {
      spec = parseInstrumentSpec(await client.getInstrumentsInfo({ symbol }), symbol);
    }
    instrumentSpecs.set(key, spec);
    return spec;
  }

  async function admit(proposal, riskResult) {
    if (killSwitch?.isEngaged?.()) return { ok: false, reasonCode: REASON_CODE.KILL_SWITCH_ENGAGED, message: 'Demo kill switch is engaged.' };
    if (!riskResult?.approved) return { ok: false, reasonCode: REASON_CODE.EXECUTION_REQUIRES_APPROVAL, message: 'Demo execution requires Risk Engine approval.' };
    if (!await isAllowedSymbol(proposal.symbol)) return { ok: false, reasonCode: REASON_CODE.UNSUPPORTED_MODE, message: `Demo symbol ${proposal.symbol} is outside the executable whitelist (${DEMO_SYMBOL} plus the operator allowlist).` };
    const notional = Number(proposal.entryPrice) * Number(riskResult.estimatedQuantity);
    if (!Number.isFinite(notional) || notional <= 0 || notional > DEMO_BUDGET_USD) return { ok: false, reasonCode: REASON_CODE.RISK_LIMIT_EXCEEDED, message: `Demo notional must be > 0 and <= ${DEMO_BUDGET_USD} USDT.` };
    return null;
  }

  async function position(symbol, predicate = (value) => Boolean(value)) {
    let latest = null;
    for (let attempt = 0; attempt < RECONCILE_ATTEMPTS; attempt += 1) {
      const account = await accountProvider();
      latest = (account.positions ?? []).map(normalizeDemoPosition).find((item) => item?.symbol === symbol) ?? null;
      if (predicate(latest)) return latest;
      if (attempt + 1 < RECONCILE_ATTEMPTS) await sleep(50 * (2 ** attempt));
    }
    return latest;
  }

  /**
   * Read the account-wide state used to prove an emergency flatten. A malformed
   * or incomplete response is unknown exchange state, never evidence of FLAT.
   */
  async function emergencySnapshot() {
    const account = await accountProvider();
    if (!account || !Array.isArray(account.positions)) throw new Error('Demo emergency reconciliation received no positions array.');
    const positions = [];
    for (const raw of account.positions) {
      const normalized = normalizeDemoPosition(raw);
      if (normalized) positions.push(normalized);
      else if (Number(raw?.size) > 0) throw new Error('Demo emergency reconciliation received an unparseable open position.');
    }
    if (typeof client.getOpenOrders !== 'function') throw new Error('Demo emergency reconciliation requires getOpenOrders capability.');
    const workingOrders = [];
    let cursor;
    for (let page = 0; page < MAX_EMERGENCY_ORDER_PAGES; page += 1) {
      const result = await client.getOpenOrders({ settleCoin: 'USDT', ...(cursor ? { cursor } : {}) });
      if (!result || !Array.isArray(result.list)) throw new Error('Demo emergency reconciliation received no open-orders list.');
      for (const order of result.list) {
        if (!WORKING_ORDER_STATUSES.has(order?.orderStatus)) continue;
        if (typeof order.symbol !== 'string' || !/^[A-Z0-9]{2,20}$/.test(order.symbol)) throw new Error('Demo emergency reconciliation received a working order without a valid symbol.');
        workingOrders.push(order);
      }
      cursor = result.nextPageCursor;
      if (!cursor) return { positions, workingOrders };
    }
    throw new Error('Demo emergency reconciliation exceeded the open-order page limit.');
  }

  async function confirmedExit({ symbol, side, before, order, after }) {
    const orderStatus = await client.getOpenOrders({ symbol, orderId: order.orderId });
    const exchangeOrder = (orderStatus.list ?? []).find((item) => item.orderId === order.orderId) ?? null;
    if (!exchangeOrder || !['Filled', 'PartiallyFilled'].includes(exchangeOrder.orderStatus)) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo reduce outcome is ambiguous; exchange order fill status was not confirmed.', order, position: after };
    const filledQuantity = Number(exchangeOrder.cumExecQty ?? exchangeOrder.qty);
    const fillPrice = Number(exchangeOrder.avgPrice ?? after?.entryPrice ?? before.entryPrice);
    const entryPrice = Number(before.entryPrice);
    if (!Number.isFinite(filledQuantity) || filledQuantity <= 0 || !Number.isFinite(fillPrice) || !Number.isFinite(entryPrice)) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo reduce outcome has no canonical exchange fill price or quantity.', order, position: after };
    const closed = after === null || after.quantity === 0;
    const pnl = (side === 'LONG' || side === 'Buy' ? fillPrice - entryPrice : entryPrice - fillPrice) * filledQuantity;
    const event = createJournalEvent({ eventType: closed ? JOURNAL_EVENT.POSITION_CLOSED : JOURNAL_EVENT.POSITION_PARTIALLY_CLOSED, symbol, side: side === 'Buy' ? 'LONG' : side === 'Sell' ? 'SHORT' : side, quantity: filledQuantity, price: fillPrice, pnl, reason: 'EXCHANGE_CONFIRMED_REDUCE', metadata: { orderId: order.orderId, orderStatus: exchangeOrder.orderStatus, entryPrice, positionBefore: before.quantity, positionAfter: after?.quantity ?? 0 } });
    await journal.record(event);
    return { ok: true, event };
  }

  async function findOrderByLinkId(symbol, orderLinkId) {
    if (typeof client.getOpenOrders !== 'function') return null;
    let latest = null;
    for (let attempt = 0; attempt < RECONCILE_ATTEMPTS; attempt += 1) {
      const result = await client.getOpenOrders({ symbol, orderLinkId });
      latest = (result?.list ?? []).find((item) => item.orderLinkId === orderLinkId) ?? null;
      if (latest) return latest;
      if (attempt + 1 < RECONCILE_ATTEMPTS) await sleep(50 * (2 ** attempt));
    }
    return latest;
  }

  async function readVirtualLedger() {
    if (typeof client.getExecutions !== 'function' || typeof client.getTransactionLog !== 'function') return null;
    // With the historical single-symbol whitelist keep the exact old query;
    // a TOP-N universe reads executions for the whole linear category so the
    // virtual ledger folds every tracked symbol.
    const symbols = await allowedSymbols();
    const executionParams = symbols.size === 1 && symbols.has(DEMO_SYMBOL) ? { symbol: DEMO_SYMBOL } : {};
    const [executionResult, fundingResult, rawAccount] = await Promise.all([
      client.getExecutions(executionParams), client.getTransactionLog({ accountType: 'UNIFIED', category: 'linear' }), accountProvider(),
    ]);
    const { buildDemoVirtualLedger } = await import('../session/demo-session-v2.mjs');
    const funding = (fundingResult?.list ?? []).filter((record) => /funding/i.test(String(record?.type ?? record?.transactionType ?? '')));
    return buildDemoVirtualLedger({ executions: executionResult?.list ?? [], funding, positions: (rawAccount?.positions ?? []).map(normalizeDemoPosition).filter(Boolean) });
  }

  function matchesProtection(positionValue, requestedValue) {
    if (requestedValue == null) return true;
    const actual = Number(positionValue);
    const requested = Number(requestedValue);
    return Number.isFinite(actual) && Number.isFinite(requested) && Math.abs(actual - requested) <= protectionTickSize;
  }

  const adapter = {
    kind: () => 'DEMO',
    canPlaceRealOrders: false,
    async openPosition({ proposal, riskResult }) {
      const denied = await admit(proposal, riskResult);
      if (denied) return denied;
      let spec;
      let normalizedQuantity;
      let normalizedStopLoss;
      let normalizedTakeProfit;
      try {
        spec = await instrumentSpecFor(proposal.symbol);
        normalizedQuantity = normalizeQuantity(riskResult.estimatedQuantity, spec);
        normalizedStopLoss = normalizePrice(proposal.stopLossPrice, spec);
        normalizedTakeProfit = normalizePrice(proposal.takeProfitPrice, spec);
      } catch (error) {
        return { ok: false, reasonCode: REASON_CODE.INVALID_MARKET_STATE, message: `Demo instrument spec could not be resolved.${errorExchangeDetail(error)}`, proposal: { symbol: proposal.symbol } };
      }
      const normalizedQuantityNumber = Number(normalizedQuantity);
      if (!Number.isFinite(normalizedQuantityNumber) || normalizedQuantityNumber < spec.minOrderQty) return { ok: false, reasonCode: REASON_CODE.UNREPRESENTABLE_QUANTITY, message: `Normalized Demo quantity ${normalizedQuantityNumber} is below instrument minOrderQty ${spec.minOrderQty}.` };
      const normalizedNotional = normalizedQuantityNumber * Number(proposal.entryPrice);
      if (!Number.isFinite(normalizedNotional) || normalizedNotional <= 0 || normalizedNotional > DEMO_BUDGET_USD) return { ok: false, reasonCode: REASON_CODE.RISK_LIMIT_EXCEEDED, message: `Normalized Demo notional must be > 0 and <= ${DEMO_BUDGET_USD} USDT.` };
      const orderLinkId = createClientOrderId(createIdempotencyKey({ strategyId: proposal.strategyId, intentId: proposal.intentId ?? proposal.strategyId, symbol: proposal.symbol, side: proposal.side, type: 'MARKET', quantity: riskResult.estimatedQuantity, stopLossPrice: proposal.stopLossPrice, takeProfitPrice: proposal.takeProfitPrice }));
      if (entryClaims.has(orderLinkId)) {
        return { ok: false, duplicate: true, reasonCode: REASON_CODE.DUPLICATE_PROPOSAL, message: 'Demo entry with this orderLinkId is already submitted or reconciling; refusing a duplicate.', orderLinkId };
      }
      entryClaims.add(orderLinkId);
      const body = { symbol: proposal.symbol, side: proposal.side === 'LONG' ? 'Buy' : 'Sell', orderType: 'Market', qty: normalizedQuantity, timeInForce: 'IOC', positionIdx: 0, reduceOnly: false, orderLinkId, takeProfit: normalizedTakeProfit, stopLoss: normalizedStopLoss, tpslMode: 'Full', tpOrderType: 'Market', slOrderType: 'Market' };
      try {
        const order = await client.placeOrder(body);
        const exchangeOrder = await findOrderByLinkId(proposal.symbol, orderLinkId);
        if (exchangeOrder && (!['Filled', 'PartiallyFilled'].includes(exchangeOrder.orderStatus) || Number(exchangeOrder.cumExecQty) <= 0 || Number(exchangeOrder.avgPrice) <= 0)) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo entry fill was not confirmed by exchange quantity and average price.', order, orderLinkId, normalized: { qty: normalizedQuantity, stopLoss: normalizedStopLoss, takeProfit: normalizedTakeProfit, instrument: spec } };
        const confirmed = await position(proposal.symbol);
        if (!confirmed) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo entry outcome is ambiguous; exchange position was not confirmed and was not resent.', order, orderLinkId, normalized: { qty: normalizedQuantity, stopLoss: normalizedStopLoss, takeProfit: normalizedTakeProfit, instrument: spec } };
        if (exchangeOrder && (!matchesProtection(confirmed.stopLoss, normalizedStopLoss) || !matchesProtection(confirmed.takeProfit, normalizedTakeProfit))) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo entry protection was not confirmed by exchange read-back.', order, orderLinkId, position: confirmed, normalized: { qty: normalizedQuantity, stopLoss: normalizedStopLoss, takeProfit: normalizedTakeProfit, instrument: spec } };
        return { ok: true, order, orderLinkId, fill: exchangeOrder ? { averagePrice: Number(exchangeOrder.avgPrice), cumulativeExecutedQty: Number(exchangeOrder.cumExecQty) } : null, position: confirmed, protection: { takeProfit: normalizedTakeProfit, stopLoss: normalizedStopLoss, exchangeSide: true }, normalized: { qty: normalizedQuantity, stopLoss: normalizedStopLoss, takeProfit: normalizedTakeProfit, instrument: spec } };
      } catch (error) {
        const exchangeOrder = await findOrderByLinkId(proposal.symbol, orderLinkId).catch(() => null);
        const confirmed = await position(proposal.symbol).catch(() => null);
        if (confirmed && exchangeOrder && ['Filled', 'PartiallyFilled'].includes(exchangeOrder.orderStatus) && Number(exchangeOrder.cumExecQty) > 0 && Number(exchangeOrder.avgPrice) > 0) return { ok: true, order: exchangeOrder, orderLinkId, fill: { averagePrice: Number(exchangeOrder.avgPrice), cumulativeExecutedQty: Number(exchangeOrder.cumExecQty) }, position: confirmed, reconciled: true, protection: { takeProfit: normalizedTakeProfit, stopLoss: normalizedStopLoss, exchangeSide: true }, normalized: { qty: normalizedQuantity, stopLoss: normalizedStopLoss, takeProfit: normalizedTakeProfit, instrument: spec } };
        return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: `Demo entry outcome is unknown; reconciled by orderLinkId and was not resent.${errorExchangeDetail(error)}`, orderLinkId, normalized: { qty: normalizedQuantity, stopLoss: normalizedStopLoss, takeProfit: normalizedTakeProfit, instrument: spec } };
      }
    },
    async reducePosition({ symbol, quantity, side, emergency = false }) {
      const before = await position(symbol);
      if ((!emergency && !await isAllowedSymbol(symbol)) || !before || !Number.isFinite(quantity) || quantity <= 0 || !side) return { ok: false, reasonCode: REASON_CODE.UNREPRESENTABLE_QUANTITY, message: 'Invalid Demo reduce request.' };
      const requested = Math.min(quantity, before.quantity);
      const order = await client.placeOrder({ symbol, side: side === 'LONG' || side === 'Buy' ? 'Sell' : 'Buy', orderType: 'Market', qty: String(requested), timeInForce: 'IOC', positionIdx: 0, reduceOnly: true });
      const after = await position(symbol, (current) => current === null || current.quantity < before.quantity);
      if (after && after.quantity >= before.quantity) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo reduce was not confirmed by a smaller exchange position.', order };
      const confirmation = await confirmedExit({ symbol, side, before, order, after });
      if (!confirmation.ok) return confirmation;
      return { ok: true, order, position: after, reducedQuantity: before.quantity - (after?.quantity ?? 0), fill: confirmation.event };
    },
    async closePosition({ symbol, quantity, side, emergency = false }) {
      return this.reducePosition({ symbol, quantity, side, emergency });
    },
    /**
     * Emergency-only, reduce-only convergence used by the runtime kill switch.
     * The no-symbol path discovers account-wide positions AND working orders,
     * including symbols displaced from the current universe. It reports FLAT
     * only after a fresh account-wide reconciliation proves both are absent.
     */
    async emergencyFlatten({ symbol } = {}) {
      if (typeof client.cancelAllOrders !== 'function' || typeof client.getOpenOrders !== 'function') {
        return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo emergency flatten requires order cancellation and account-wide order reconciliation capabilities.' };
      }
      let before;
      try {
        before = await emergencySnapshot();
      } catch (error) {
        return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: `Demo emergency flatten refused because exchange state is unknown.${errorExchangeDetail(error)}` };
      }
      const discoveredSymbols = [...before.positions.map((item) => item.symbol), ...before.workingOrders.map((item) => item.symbol)];
      const targets = symbol !== undefined ? [symbol] : [...new Set([...(await allowedSymbols()), ...discoveredSymbols])];
      const results = [];
      for (const target of targets) {
        try {
          await client.cancelAllOrders({ symbol: target });
          const current = await position(target);
          if (current === null) { results.push({ symbol: target, ok: true, cancelled: true, position: null }); continue; }
          const closed = await this.closePosition({ symbol: target, quantity: current.quantity, side: current.side, emergency: true });
          if (!closed.ok) { results.push({ symbol: target, ...closed, cancelled: true }); continue; }
          const flat = await position(target, (value) => value === null);
          if (flat !== null) results.push({ symbol: target, ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo emergency flatten did not confirm FLAT position.', cancelled: true, position: flat });
          else results.push({ symbol: target, ok: true, cancelled: true, closed, position: null });
        } catch (error) {
          results.push({ symbol: target, ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: `Demo emergency flatten target outcome is unknown and was not retried.${errorExchangeDetail(error)}` });
        }
      }
      let after;
      try {
        after = await emergencySnapshot();
      } catch (error) {
        return { ok: false, cancelled: true, results, reasonCode: REASON_CODE.INTERNAL_ERROR, message: `Demo emergency flatten cannot prove FLAT because final exchange reconciliation is unknown.${errorExchangeDetail(error)}` };
      }
      const allOk = results.every((result) => result.ok === true) && after.positions.length === 0 && after.workingOrders.length === 0;
      return { ok: allOk, cancelled: true, results, position: null, reconciliation: { openPositions: after.positions, workingOrders: after.workingOrders } };
    },
    async modifyPositionProtection({ symbol, stopLoss, takeProfit }) {
      if (!await isAllowedSymbol(symbol)) return { ok: false, reasonCode: REASON_CODE.UNSUPPORTED_MODE, message: 'Demo symbol whitelist refused.' };
      let normalizedStopLoss; let normalizedTakeProfit;
      try {
        const spec = await instrumentSpecFor(symbol);
        normalizedStopLoss = stopLoss != null ? normalizePrice(stopLoss, spec) : undefined;
        normalizedTakeProfit = takeProfit != null ? normalizePrice(takeProfit, spec) : undefined;
      } catch (error) {
        return { ok: false, reasonCode: REASON_CODE.INVALID_MARKET_STATE, message: `Demo instrument spec could not be resolved.${errorExchangeDetail(error)}`, symbol };
      }
      const result = await client.setTradingStop({ symbol, positionIdx: 0, tpslMode: 'Full', ...(normalizedStopLoss != null ? { stopLoss: normalizedStopLoss, slOrderType: 'Market' } : {}), ...(normalizedTakeProfit != null ? { takeProfit: normalizedTakeProfit, tpOrderType: 'Market' } : {}) });
      const confirmed = await position(symbol, (current) => current !== null && matchesProtection(current.stopLoss, normalizedStopLoss) && matchesProtection(current.takeProfit, normalizedTakeProfit));
      if (!confirmed || !matchesProtection(confirmed.stopLoss, normalizedStopLoss) || !matchesProtection(confirmed.takeProfit, normalizedTakeProfit)) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo protection outcome is ambiguous; requested exchange protection was not verified.', result, normalized: { stopLoss: normalizedStopLoss, takeProfit: normalizedTakeProfit } };
      return { ok: true, result, position: confirmed, protection: { stopLoss: normalizedStopLoss, takeProfit: normalizedTakeProfit, exchangeSide: true }, normalized: { stopLoss: normalizedStopLoss, takeProfit: normalizedTakeProfit } };
    },
    getAccountState: async () => accountProvider(),
    getPosition: async (symbol) => position(symbol),
    getOpenPositions: async () => {
      const rows = (await accountProvider())?.positions;
      return (Array.isArray(rows) ? rows : []).map(normalizeDemoPosition).filter((item) => item !== null);
    },
    getVirtualLedger: readVirtualLedger,
    onMarketUpdate: async () => ({ closed: [], updated: 0, errors: [] }),
  };
  return assertExecutionAdapter(Object.freeze(adapter));
}