import { ConfigError } from '../config/config-error.mjs';
import { DEMO_BUDGET_USD, DEMO_REST_BASE_URL, DEMO_SYMBOL } from '../config/demo.mjs';
import { REASON_CODE } from '../domain/reason-code.mjs';
import { assertExecutionAdapter } from './execution-adapter.mjs';
import { createJournalEvent, JOURNAL_EVENT } from '../state/journal.mjs';

const RECONCILE_ATTEMPTS = 3;

export function createDemoExecutionAdapter(options) {
  if (!options || options.demo !== true) throw new ConfigError('DemoExecutionAdapter requires explicit demo=true');
  const { client, accountProvider, journal } = options;
  if (!client || client.demo !== true || client.baseUrl !== DEMO_REST_BASE_URL || typeof client.placeOrder !== 'function' || typeof client.setTradingStop !== 'function') throw new ConfigError('DemoExecutionAdapter requires an api-demo.bybit.com Demo client with protection capability');
  if (typeof accountProvider !== 'function') throw new ConfigError('DemoExecutionAdapter requires accountProvider');
  if (!journal || typeof journal.record !== 'function') throw new ConfigError('DemoExecutionAdapter requires a durable journal');
  const sleep = options.sleep ?? (async () => {});
  const killSwitch = options.killSwitch;
  const protectionTickSize = options.protectionTickSize ?? 0.1;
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
      latest = account.positions?.find((item) => item.symbol === symbol && Number(item.size) > 0) ?? null;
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
    const fillPrice = Number(exchangeOrder.avgPrice ?? after?.avgPrice ?? before.avgPrice);
    const entryPrice = Number(before.avgPrice);
    if (!Number.isFinite(filledQuantity) || filledQuantity <= 0 || !Number.isFinite(fillPrice) || !Number.isFinite(entryPrice)) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo reduce outcome has no canonical exchange fill price or quantity.', order, position: after };
    const closed = after === null || Number(after.size) === 0;
    const pnl = (side === 'LONG' || side === 'Buy' ? fillPrice - entryPrice : entryPrice - fillPrice) * filledQuantity;
    const event = createJournalEvent({ eventType: closed ? JOURNAL_EVENT.POSITION_CLOSED : JOURNAL_EVENT.POSITION_PARTIALLY_CLOSED, symbol, side: side === 'Buy' ? 'LONG' : side === 'Sell' ? 'SHORT' : side, quantity: filledQuantity, price: fillPrice, pnl, reason: 'EXCHANGE_CONFIRMED_REDUCE', metadata: { orderId: order.orderId, orderStatus: exchangeOrder.orderStatus, entryPrice, positionBefore: Number(before.size), positionAfter: Number(after?.size ?? 0) } });
    await journal.record(event);
    return { ok: true, event };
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
      const body = { symbol: proposal.symbol, side: proposal.side === 'LONG' ? 'Buy' : 'Sell', orderType: 'Market', qty: String(riskResult.estimatedQuantity), timeInForce: 'IOC', positionIdx: 0, reduceOnly: false, takeProfit: String(proposal.takeProfitPrice), stopLoss: String(proposal.stopLossPrice), tpslMode: 'Full', tpOrderType: 'Market', slOrderType: 'Market' };
      try {
        const order = await client.placeOrder(body);
        const confirmed = await position(proposal.symbol);
        if (!confirmed) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo entry outcome is ambiguous; exchange position was not confirmed and was not resent.', order };
        return { ok: true, order, position: confirmed, protection: { takeProfit: proposal.takeProfitPrice, stopLoss: proposal.stopLossPrice, exchangeSide: true } };
      } catch {
        const confirmed = await position(proposal.symbol).catch(() => null);
        if (confirmed) return { ok: true, order: null, position: confirmed, reconciled: true, protection: { takeProfit: proposal.takeProfitPrice, stopLoss: proposal.stopLossPrice, exchangeSide: true } };
        return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo entry outcome is unknown; reconcile before a new entry.' };
      }
    },
    async reducePosition({ symbol, quantity, side }) {
      const before = await position(symbol);
      if (symbol !== DEMO_SYMBOL || !before || !Number.isFinite(quantity) || quantity <= 0 || !side) return { ok: false, reasonCode: REASON_CODE.UNREPRESENTABLE_QUANTITY, message: 'Invalid Demo reduce request.' };
      const requested = Math.min(quantity, Number(before.size));
      const order = await client.placeOrder({ symbol, side: side === 'LONG' || side === 'Buy' ? 'Sell' : 'Buy', orderType: 'Market', qty: String(requested), timeInForce: 'IOC', positionIdx: 0, reduceOnly: true });
      const after = await position(symbol, (current) => current === null || Number(current.size) < Number(before.size));
      if (after && Number(after.size) >= Number(before.size)) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo reduce was not confirmed by a smaller exchange position.', order };
      const confirmation = await confirmedExit({ symbol, side, before, order, after });
      if (!confirmation.ok) return confirmation;
      return { ok: true, order, position: after, reducedQuantity: Number(before.size) - Number(after?.size ?? 0), fill: confirmation.event };
    },
    async closePosition({ symbol, quantity, side }) {
      return this.reducePosition({ symbol, quantity, side });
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
    getOpenPositions: async () => [...((await accountProvider()).positions ?? [])],
    onMarketUpdate: async () => ({ closed: [], updated: 0, errors: [] }),
  };
  return assertExecutionAdapter(Object.freeze(adapter));
}