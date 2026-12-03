/**
 * Item-11 regression coverage for the DEMO iteration's remaining unbounded await.
 * The old client cleared its abort timer when headers resolved, so a stalled JSON
 * body could freeze the loop before the Codex child was ever spawned.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { NetworkError } from '../src/errors/taxonomy.mjs';
import { createBybitRestClient } from '../src/adapters/bybit/rest-client.mjs';

test('REST: a response body that stalls after headers is aborted as a NetworkError', async () => {
  const client = createBybitRestClient({
    baseUrl: 'https://api-demo.bybit.com',
    timeoutMs: 20,
    retry: { attempts: 1 },
    fetchImpl: async (_url, init) => ({
      ok: true,
      status: 200,
      json: async () => {
        await new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        });
      },
    }),
  });

  await assert.rejects(() => client.request('/v5/market/tickers', { category: 'linear' }), NetworkError);
});

test('REST: a body slower than the request deadline is bounded after headers', async () => {
  const started = Date.now();
  const client = createBybitRestClient({
    baseUrl: 'https://api-demo.bybit.com',
    timeoutMs: 50,
    retry: { attempts: 1 },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        await delay(200);
        return { retCode: 0, result: {} };
      },
    }),
  });

  await assert.rejects(() => client.request('/v5/market/tickers'), NetworkError);
  assert.ok(Date.now() - started < 120, 'the body timeout must not wait for the stalled response');
});
