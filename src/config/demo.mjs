/** Bybit Demo Trading configuration. Never falls back to testnet or live. */
import { ConfigError } from './config-error.mjs';
import { isAbsent, parseBoolean } from './parse.mjs';

export const DEMO_REST_BASE_URL = 'https://api-demo.bybit.com';
export const DEMO_PRIVATE_WS_URL = 'wss://stream-demo.bybit.com/v5/private';
export const DEMO_BUDGET_USD = 300;
export const DEMO_SYMBOL = 'BTCUSDT';

function assertNoLiveSettings(env) {
  if (parseBoolean(env.BYBIT_LIVE_ENABLED, { field: 'BYBIT_LIVE_ENABLED', fallback: false })) throw new ConfigError('Bybit Demo refuses BYBIT_LIVE_ENABLED=true. LIVE trading is permanently disabled.', { field: 'BYBIT_LIVE_ENABLED' });
  for (const [field, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    for (const match of value.matchAll(/(?:https?|wss?):\/\/([^/:\s]+)/gi)) {
      const host = match[1].toLowerCase();
      if (host.endsWith('.bybit.com') && host !== 'api-demo.bybit.com' && host !== 'stream-demo.bybit.com') {
        throw new ConfigError('Bybit Demo refuses non-demo Bybit hostnames in configuration.', { field });
      }
    }
  }
}

export function loadDemoCredentials(env = process.env) {
  if (isAbsent(env.BYBIT_DEMO_API_KEY) || isAbsent(env.BYBIT_DEMO_API_SECRET)) throw new ConfigError('Dedicated BYBIT_DEMO_API_KEY and BYBIT_DEMO_API_SECRET are required; no other credential pair is used.', { field: 'BYBIT_DEMO_API_KEY/BYBIT_DEMO_API_SECRET' });
  return Object.freeze({ apiKey: env.BYBIT_DEMO_API_KEY, apiSecret: env.BYBIT_DEMO_API_SECRET });
}

export function loadDemoConfig(env = process.env) {
  assertNoLiveSettings(env);
  if (!parseBoolean(env.BYBIT_DEMO, { field: 'BYBIT_DEMO', fallback: false })) throw new ConfigError('DEMO mode requires BYBIT_DEMO=true. Refusing unauthenticated or non-demo exchange execution.', { field: 'BYBIT_DEMO' });
  loadDemoCredentials(env);
  return Object.freeze({ enabled: true, demo: true, restBaseUrl: DEMO_REST_BASE_URL, privateWsUrl: DEMO_PRIVATE_WS_URL, category: 'linear', budgetUsd: DEMO_BUDGET_USD, symbol: DEMO_SYMBOL });
}

export function assertDemoRestBaseUrl(baseUrl) {
  const normalized = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  if (normalized !== DEMO_REST_BASE_URL) throw new ConfigError(`Demo REST base URL must be ${DEMO_REST_BASE_URL}; mainnet and testnet are refused.`, { field: 'baseUrl', value: baseUrl });
  return normalized;
}
