import { AuthenticationError, ConfigurationError, DataError, NetworkError, OrderError } from '../errors/taxonomy.mjs';
import { buildAuthHeaders } from '../testnet/auth.mjs';
import { assertDemoRestBaseUrl } from '../config/demo.mjs';
import { DEMO_PATHS, assertDemoMode, isAllowedDemoPath, isDemoWritePath } from './endpoints.mjs';

export function createBybitDemoRestClient(options = {}) {
  const baseUrl = assertDemoRestBaseUrl(options.baseUrl);
  assertDemoMode(options);
  if (typeof options.apiKey !== 'string' || !options.apiKey || typeof options.apiSecret !== 'string' || !options.apiSecret) throw new ConfigurationError('Demo client requires dedicated credentials', { details: { field: 'BYBIT_DEMO_API_KEY/BYBIT_DEMO_API_SECRET' } });
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ConfigurationError('Demo client requires fetch');
  const category = options.category ?? 'linear'; const now = options.now ?? Date.now; const recvWindow = options.recvWindow ?? 5000;
  async function request(path, input = {}) {
    if (!isAllowedDemoPath(path)) throw new ConfigurationError('Demo client refuses non-allowlisted path', { details: { path } });
    const method = (input.method ?? (input.body === undefined ? 'GET' : 'POST')).toUpperCase();
    const write = isDemoWritePath(path) || method === 'POST';
    const query = method === 'GET' ? new URLSearchParams(Object.entries(input.params ?? {}).map(([k, v]) => [k, String(v)])).toString() : '';
    const body = method === 'GET' ? '' : JSON.stringify(input.body ?? {});
    const headers = buildAuthHeaders({ apiKey: options.apiKey, apiSecret: options.apiSecret, method, queryString: query, body, timestamp: now(), recvWindow });
    let response; try { response = await fetchImpl(`${baseUrl}${path}${query ? `?${query}` : ''}`, { method, headers, body: method === 'GET' ? undefined : body }); } catch (error) { throw new NetworkError(`Bybit Demo request failed on ${path}`, { cause: error, details: { path } }); }
    if (response.status === 401 || response.status === 403) throw new AuthenticationError(`Bybit Demo rejected credentials on ${path}`, { details: { path } });
    if (!response.ok) throw new (write ? OrderError : DataError)(`Bybit Demo HTTP ${response.status} on ${path}`, { details: { path } });
    const payload = await response.json();
    if (!payload || typeof payload !== 'object') throw new DataError(`Bybit Demo returned malformed JSON on ${path}`, { details: { path } });
    if (payload.retCode !== 0) throw new (write ? OrderError : DataError)(`Bybit Demo error retCode=${payload.retCode} on ${path}`, { details: { path, retCode: payload.retCode } });
    return payload.result ?? {};
  }
  return Object.freeze({ baseUrl, demo: true, request,
    placeOrder: (body) => request(DEMO_PATHS.orderCreate, { method: 'POST', body: { category, ...body } }),
    cancelOrder: ({ symbol, orderId, orderLinkId }) => { if (!symbol || (!orderId && !orderLinkId)) throw new ConfigurationError('cancelOrder requires symbol and order id'); return request(DEMO_PATHS.orderCancel, { method: 'POST', body: { category, symbol, ...(orderId ? { orderId } : { orderLinkId }) } }); },
    cancelAllOrders: ({ symbol }) => request(DEMO_PATHS.orderCancelAll, { method: 'POST', body: { category, symbol } }),
    getPositions: (params = {}) => request(DEMO_PATHS.positionList, { params: { category, ...params } }),
    getOpenOrders: (params = {}) => request(DEMO_PATHS.orderRealtime, { params: { category, ...params } }),
    getWalletBalance: (params = {}) => request(DEMO_PATHS.walletBalance, { params: { accountType: 'UNIFIED', ...params } }),
    getServerTime: () => request(DEMO_PATHS.serverTime),
    setTradingStop: (body) => request(DEMO_PATHS.tradingStop, { method: 'POST', body: { category, ...body } }),
  });
}
