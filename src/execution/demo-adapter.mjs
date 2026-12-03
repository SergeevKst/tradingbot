import { ConfigError } from '../config/config-error.mjs';
import { DEMO_BUDGET_USD, DEMO_REST_BASE_URL, DEMO_SYMBOL } from '../config/demo.mjs';
import { REASON_CODE } from '../domain/reason-code.mjs';
import { assertExecutionAdapter } from './execution-adapter.mjs';
import { createJournalEvent, JOURNAL_EVENT } from '../state/journal.mjs';
import { createClientOrderId, createIdempotencyKey } from '../reconciliation/idempotency.mjs';

const RECONCILE_ATTEMPTS = 3;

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
  // An orderLinkId is deterministic for an entry intent. Keep its claim until
  // an explicit reconciliation proves the outcome, so a caller retry cannot
  // create a second Demo order while the first result is ambiguous.
  const entryClaims = new Set();
  if (!Number.isFinite(protectionTickSize) || protectionTickSize <= 0) throw new ConfigError('DemoExecutionAdapter protectionTickSize must be a finite number > 0');

  function admit(proposal, riskResult) {
    if (killSwitch?.isEngaged?.()) return { ok: false, reasonCode: REASON_CODE.KILL_SWITCH_ENGAGED, message: 'Demo kill switch is engaged.' };
    if (!riskResult?.approved) return { ok: false, reasonCode: REASON_CODE.EXECUTION_REQUIRES_APPROVAL, message: 'Demo execution requires Risk Engine approval.' };
    if (proposal.symbol !== DEMO_SYMBOL) return { ok: false, reasonCode: REASON_CODE.UNSUPPORTED_MODE, message: `Demo symbol must be ${DEMO_SYMBOL}.` };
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
    const [executionResult, fundingResult, rawAccount] = await Promise.all([
      client.getExecutions({ symbol: DEMO_SYMBOL }), client.getTransactionLog({ accountType: 'UNIFIED', category: 'linear' }), accountProvider(),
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
      const denied = admit(proposal, riskResult);
      if (denied) return denied;
      const orderLinkId = createClientOrderId(createIdempotencyKey({ strategyId: proposal.strategyId, intentId: proposal.intentId ?? proposal.strategyId, symbol: proposal.symbol, side: proposal.side, type: 'MARKET', quantity: riskResult.estimatedQuantity, stopLossPrice: proposal.stopLossPrice, takeProfitPrice: proposal.takeProfitPrice }));
      if (entryClaims.has(orderLinkId)) {
        return { ok: false, duplicate: true, reasonCode: REASON_CODE.DUPLICATE_PROPOSAL, message: 'Demo entry with this orderLinkId is already submitted or reconciling; refusing a duplicate.', orderLinkId };
      }
      entryClaims.add(orderLinkId);
      const body = { symbol: proposal.symbol, side: proposal.side === 'LONG' ? 'Buy' : 'Sell', orderType: 'Market', qty: String(riskResult.estimatedQuantity), timeInForce: 'IOC', positionIdx: 0, reduceOnly: false, orderLinkId, takeProfit: String(proposal.takeProfitPrice), stopLoss: String(proposal.stopLossPrice), tpslMode: 'Full', tpOrderType: 'Market', slOrderType: 'Market' };
      try {
        const order = await client.placeOrder(body);
        const exchangeOrder = await findOrderByLinkId(proposal.symbol, orderLinkId);
        if (exchangeOrder && (!['Filled', 'PartiallyFilled'].includes(exchangeOrder.orderStatus) || Number(exchangeOrder.cumExecQty) <= 0 || Number(exchangeOrder.avgPrice) <= 0)) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo entry fill was not confirmed by exchange quantity and average price.', order, orderLinkId };
        const confirmed = await position(proposal.symbol);
        if (!confirmed) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo entry outcome is ambiguous; exchange position was not confirmed and was not resent.', order, orderLinkId };
        if (exchangeOrder && (!matchesProtection(confirmed.stopLoss, proposal.stopLossPrice) || !matchesProtection(confirmed.takeProfit, proposal.takeProfitPrice))) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo entry protection was not confirmed by exchange read-back.', order, orderLinkId, position: confirmed };
        return { ok: true, order, orderLinkId, fill: exchangeOrder ? { averagePrice: Number(exchangeOrder.avgPrice), cumulativeExecutedQty: Number(exchangeOrder.cumExecQty) } : null, position: confirmed, protection: { takeProfit: proposal.takeProfitPrice, stopLoss: proposal.stopLossPrice, exchangeSide: true } };
      } catch {
        const exchangeOrder = await findOrderByLinkId(proposal.symbol, orderLinkId).catch(() => null);
        const confirmed = await position(proposal.symbol).catch(() => null);
        if (confirmed && exchangeOrder && ['Filled', 'PartiallyFilled'].includes(exchangeOrder.orderStatus) && Number(exchangeOrder.cumExecQty) > 0 && Number(exchangeOrder.avgPrice) > 0) return { ok: true, order: exchangeOrder, orderLinkId, fill: { averagePrice: Number(exchangeOrder.avgPrice), cumulativeExecutedQty: Number(exchangeOrder.cumExecQty) }, position: confirmed, reconciled: true, protection: { takeProfit: proposal.takeProfitPrice, stopLoss: proposal.stopLossPrice, exchangeSide: true } };
        return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo entry outcome is unknown; reconciled by orderLinkId and was not resent.', orderLinkId };
      }
    },
    async reducePosition({ symbol, quantity, side }) {
      const before = await position(symbol);
      if (symbol !== DEMO_SYMBOL || !before || !Number.isFinite(quantity) || quantity <= 0 || !side) return { ok: false, reasonCode: REASON_CODE.UNREPRESENTABLE_QUANTITY, message: 'Invalid Demo reduce request.' };
      const requested = Math.min(quantity, before.quantity);
      const order = await client.placeOrder({ symbol, side: side === 'LONG' || side === 'Buy' ? 'Sell' : 'Buy', orderType: 'Market', qty: String(requested), timeInForce: 'IOC', positionIdx: 0, reduceOnly: true });
      const after = await position(symbol, (current) => current === null || current.quantity < before.quantity);
      if (after && after.quantity >= before.quantity) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo reduce was not confirmed by a smaller exchange position.', order };
      const confirmation = await confirmedExit({ symbol, side, before, order, after });
      if (!confirmation.ok) return confirmation;
      return { ok: true, order, position: after, reducedQuantity: before.quantity - (after?.quantity ?? 0), fill: confirmation.event };
    },
    async closePosition({ symbol, quantity, side }) {
      return this.reducePosition({ symbol, quantity, side });
    },
    /** Emergency-only, reduce-only convergence used by the runtime kill switch. */
    async emergencyFlatten({ symbol = DEMO_SYMBOL } = {}) {
      if (symbol !== DEMO_SYMBOL || typeof client.cancelAllOrders !== 'function') {
        return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo emergency flatten requires cancelAllOrders capability.' };
      }
      await client.cancelAllOrders({ symbol });
      const current = await position(symbol);
      if (current === null) return { ok: true, cancelled: true, position: null };
      const closed = await this.closePosition({ symbol, quantity: current.quantity, side: current.side });
      if (!closed.ok) return { ...closed, cancelled: true };
      const flat = await position(symbol, (value) => value === null);
      if (flat !== null) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo emergency flatten did not confirm FLAT position.', cancelled: true, position: flat };
      return { ok: true, cancelled: true, closed, position: null };
    },
    async modifyPositionProtection({ symbol, stopLoss, takeProfit }) {
      if (symbol !== DEMO_SYMBOL) return { ok: false, reasonCode: REASON_CODE.UNSUPPORTED_MODE, message: 'Demo symbol whitelist refused.' };
      const result = await client.setTradingStop({ symbol, positionIdx: 0, tpslMode: 'Full', ...(stopLoss != null ? { stopLoss: String(stopLoss), slOrderType: 'Market' } : {}), ...(takeProfit != null ? { takeProfit: String(takeProfit), tpOrderType: 'Market' } : {}) });
      const confirmed = await position(symbol, (current) => current !== null && matchesProtection(current.stopLoss, stopLoss) && matchesProtection(current.takeProfit, takeProfit));
      if (!confirmed || !matchesProtection(confirmed.stopLoss, stopLoss) || !matchesProtection(confirmed.takeProfit, takeProfit)) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo protection outcome is ambiguous; requested exchange protection was not verified.', result };
      return { ok: true, result, position: confirmed, protection: { stopLoss, takeProfit, exchangeSide: true } };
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