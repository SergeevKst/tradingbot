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
  const category = options.category ?? 'linear'; const now = options.now ?? Date.now; const recvWindow = options.recvWindow ?? 5000; const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new ConfigurationError('Demo client timeoutMs must be a positive integer');
  async function request(path, input = {}) {
    if (!isAllowedDemoPath(path)) throw new ConfigurationError('Demo client refuses non-allowlisted path', { details: { path } });
    const method = (input.method ?? (input.body === undefined ? 'GET' : 'POST')).toUpperCase();
    const write = isDemoWritePath(path) || method === 'POST';
    const query = method === 'GET' ? new URLSearchParams(Object.entries(input.params ?? {}).map(([k, v]) => [k, String(v)])).toString() : '';
    const body = method === 'GET' ? '' : JSON.stringify(input.body ?? {});
    const headers = buildAuthHeaders({ apiKey: options.apiKey, apiSecret: options.apiSecret, method, queryString: query, body, timestamp: now(), recvWindow });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timeout at ${path}`)), timeoutMs);
    let response;
    try { response = await fetchImpl(`${baseUrl}${path}${query ? `?${query}` : ''}`, { method, headers, body: method === 'GET' ? undefined : body, signal: controller.signal }); } catch (error) { clearTimeout(timer); throw new NetworkError(`Bybit Demo request failed on ${path}`, { cause: error, details: { path } }); }
    if (response.status === 401 || response.status === 403) { clearTimeout(timer); throw new AuthenticationError(`Bybit Demo rejected credentials on ${path}`, { details: { path } }); }
    if (!response.ok) { clearTimeout(timer); throw new (write ? OrderError : DataError)(`Bybit Demo HTTP ${response.status} on ${path}`, { details: { path } }); }
    let payload;
    try {
      payload = await Promise.race([response.json(), new Promise((_resolve, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }))]);
    } catch (error) {
      if (controller.signal.aborted) throw new NetworkError(`Bybit Demo request timed out on ${path}`, { cause: error, details: { path } });
      throw new DataError(`Bybit Demo returned malformed JSON on ${path}`, { cause: error, details: { path } });
    } finally { clearTimeout(timer); }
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
    getExecutions: (params = {}) => request(DEMO_PATHS.executionList, { params: { category, ...params } }),
    getTransactionLog: (params = {}) => request(DEMO_PATHS.transactionLog, { params: { category, ...params } }),
    getWalletBalance: (params = {}) => request(DEMO_PATHS.walletBalance, { params: { accountType: 'UNIFIED', ...params } }),
    getServerTime: () => request(DEMO_PATHS.serverTime),
    getInstrumentsInfo: (params = {}) => request(DEMO_PATHS.instrumentsInfo, { params: { category, ...params } }),
    setTradingStop: (body) => request(DEMO_PATHS.tradingStop, { method: 'POST', body: { category, ...body } }),
  });
}
