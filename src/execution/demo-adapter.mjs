import { ConfigError } from '../config/config-error.mjs';
import { DEMO_BUDGET_USD, DEMO_REST_BASE_URL, DEMO_SYMBOL } from '../config/demo.mjs';
import { REASON_CODE } from '../domain/reason-code.mjs';
import { assertExecutionAdapter } from './execution-adapter.mjs';

export function createDemoExecutionAdapter(options) {
  if (!options || options.demo !== true) throw new ConfigError('DemoExecutionAdapter requires explicit demo=true');
  const { client, accountProvider } = options;
  if (!client || client.demo !== true || client.baseUrl !== DEMO_REST_BASE_URL || typeof client.placeOrder !== 'function' || typeof client.setTradingStop !== 'function') throw new ConfigError('DemoExecutionAdapter requires an api-demo.bybit.com Demo client with protection capability');
  if (typeof accountProvider !== 'function') throw new ConfigError('DemoExecutionAdapter requires accountProvider');
  const killSwitch = options.killSwitch;
  function admit(proposal, riskResult) {
    if (killSwitch?.isEngaged?.()) return { ok: false, reasonCode: REASON_CODE.KILL_SWITCH_ENGAGED, message: 'Demo kill switch is engaged.' };
    if (!riskResult?.approved) return { ok: false, reasonCode: REASON_CODE.EXECUTION_REQUIRES_APPROVAL, message: 'Demo execution requires Risk Engine approval.' };
    if (proposal.symbol !== DEMO_SYMBOL) return { ok: false, reasonCode: REASON_CODE.UNSUPPORTED_MODE, message: `Demo symbol must be ${DEMO_SYMBOL}.` };
    const notional = Number(proposal.entryPrice) * Number(riskResult.estimatedQuantity);
    if (!Number.isFinite(notional) || notional <= 0 || notional > DEMO_BUDGET_USD) return { ok: false, reasonCode: REASON_CODE.RISK_LIMIT_EXCEEDED, message: `Demo notional must be > 0 and <= ${DEMO_BUDGET_USD} USDT.` };
    return null;
  }
  const adapter = { kind: () => 'DEMO', canPlaceRealOrders: false,
    async openPosition({ proposal, riskResult }) { const denied = admit(proposal, riskResult); if (denied) return denied; const side = proposal.side === 'LONG' ? 'Buy' : 'Sell'; const body = { symbol: proposal.symbol, side, orderType: 'Market', qty: String(riskResult.estimatedQuantity), timeInForce: 'IOC', positionIdx: 0, reduceOnly: false, takeProfit: String(proposal.takeProfitPrice), stopLoss: String(proposal.stopLossPrice), tpslMode: 'Full', tpOrderType: 'Market', slOrderType: 'Market' }; try { const order = await client.placeOrder(body); return { ok: true, order, protection: { takeProfit: proposal.takeProfitPrice, stopLoss: proposal.stopLossPrice, exchangeSide: true } }; } catch (error) { return { ok: false, reasonCode: REASON_CODE.INTERNAL_ERROR, message: 'Demo entry failed closed.' }; } },
    async reducePosition({ symbol, quantity, side }) { if (symbol !== DEMO_SYMBOL || !Number.isFinite(quantity) || quantity <= 0) return { ok: false, reasonCode: REASON_CODE.UNREPRESENTABLE_QUANTITY, message: 'Invalid Demo reduce request.' }; const order = await client.placeOrder({ symbol, side: side === 'LONG' ? 'Sell' : 'Buy', orderType: 'Market', qty: String(quantity), timeInForce: 'IOC', positionIdx: 0, reduceOnly: true }); return { ok: true, order }; },
    async closePosition({ symbol, quantity, side }) { return this.reducePosition({ symbol, quantity, side }); },
    async modifyPositionProtection({ symbol, stopLoss, takeProfit }) { if (symbol !== DEMO_SYMBOL) return { ok: false, reasonCode: REASON_CODE.UNSUPPORTED_MODE, message: 'Demo symbol whitelist refused.' }; const result = await client.setTradingStop({ symbol, positionIdx: 0, tpslMode: 'Full', ...(stopLoss != null ? { stopLoss: String(stopLoss), slOrderType: 'Market' } : {}), ...(takeProfit != null ? { takeProfit: String(takeProfit), tpOrderType: 'Market' } : {}) }); return { ok: true, result, protection: { stopLoss, takeProfit, exchangeSide: true } }; },
    getAccountState: async () => accountProvider(),
    getPosition: async (symbol) => (await accountProvider()).positions?.find((p) => p.symbol === symbol) ?? null,
    getOpenPositions: async () => [...((await accountProvider()).positions ?? [])],
    onMarketUpdate: async () => ({ closed: [], updated: 0, errors: [] }),
  };
  return assertExecutionAdapter(Object.freeze(adapter));
}
