import { ConfigurationError } from '../errors/taxonomy.mjs';
export const DEMO_PATHS = Object.freeze({ orderCreate: '/v5/order/create', orderCancel: '/v5/order/cancel', orderCancelAll: '/v5/order/cancel-all', orderRealtime: '/v5/order/realtime', executionList: '/v5/execution/list', transactionLog: '/v5/account/transaction-log', positionList: '/v5/position/list', tradingStop: '/v5/position/trading-stop', walletBalance: '/v5/account/wallet-balance', serverTime: '/v5/market/time', instrumentsInfo: '/v5/market/instruments-info' });
export const DEMO_WRITE_PATHS = Object.freeze([DEMO_PATHS.orderCreate, DEMO_PATHS.orderCancel, DEMO_PATHS.orderCancelAll, DEMO_PATHS.tradingStop]);
const paths = new Set(Object.values(DEMO_PATHS));
export function isAllowedDemoPath(path) { return typeof path === 'string' && paths.has(path); }
export function isDemoWritePath(path) { return DEMO_WRITE_PATHS.includes(path); }
export function assertDemoMode(options = {}) { if (options.demo !== true) throw new ConfigurationError('Demo client requires explicit demo=true', { details: { field: 'demo' } }); }
