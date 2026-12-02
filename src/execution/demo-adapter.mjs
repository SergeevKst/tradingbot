import { ConfigError } from '../config/config-error.mjs';
import { DEMO_BUDGET_USD, DEMO_REST_BASE_URL, DEMO_SYMBOL } from '../config/demo.mjs';
import { REASON_CODE } from '../domain/reason-code.mjs';
import { assertExecutionAdapter } from './execution-adapter.mjs';

const RECONCILE_ATTEMPTS = 3;

export function createDemoExecutionAdapter(options) {
  if (!options || options.demo !== true) throw new ConfigError('DemoExecutionAdapter requires explicit demo=true');
  const { client, accountProvider } = options;
  if (!client || client.demo !== true || client.baseUrl !== DEMO_REST_BASE_URL || typeof client.placeOrder !== 'function' || typeof client.setTradingStop !== 'function') throw new ConfigError('DemoExecutionAdapter requires an api-demo.bybit.com Demo client with protection capability');
  if (typeof accountProvider !== 'function') throw new ConfigError('DemoExecutionAdapter requires accountProvider');
  const sleep = options.sleep ?? (async () => {});
  const killSwitch = options.killSwitch;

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
      return { ok: true, order, position: after, reducedQuantity: Number(before.size) - Number(after?.size ?? 0) };
    },
    async closePosition({ symbol, quantity, side }) {
      return this.reducePosition({ symbol, quantity, side });
    },
    async modifyPositionProtection({ symbol, stopLoss, takeProfit }) {
      if (symbol !== DEMO_SYMBOL) return { ok: false, reasonCode: REASON_CODE.UNSUPPORTED_MODE, message: 'Demo symbol whitelist refused.' };
      const result = await client.setTradingStop({ symbol, positionIdx: 0, tpslMode: 'Full', ...(stopLoss != null ? { stopLoss: String(stopLoss), slOrderType: 'Market' } : {}), ...(takeProfit != null ? { takeProfit: String(takeProfit), tpOrderType: 'Market' } : {}) });
      const confirmed = await position(symbol);
      if (!confirmed) return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo protection outcome is ambiguous; position was not found for verification.', result };
      return { ok: true, result, position: confirmed, protection: { stopLoss, takeProfit, exchangeSide: true } };
    },
    getAccountState: async () => accountProvider(),
    getPosition: async (symbol) => position(symbol),
    getOpenPositions: async () => [...((await accountProvider()).positions ?? [])],
    onMarketUpdate: async () => ({ closed: [], updated: 0, errors: [] }),
  };
  return assertExecutionAdapter(Object.freeze(adapter));
}