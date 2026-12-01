#!/usr/bin/env node
/**
 * One-time Bybit Demo execution smoke check. It is deliberately not part of
 * npm test: the caller must supply BYBIT_DEMO=true and dedicated Demo keys.
 *
 * Run from the approved repository only:
 * node --env-file='/Users/konstantinsergeev/Documents/AI projects/tradingbot/.env' scripts/demo_smoke.mjs
 */
import { loadDemoConfig, loadDemoCredentials, DEMO_SYMBOL } from '../src/config/demo.mjs';
import { createBybitDemoRestClient } from '../src/demo/rest-client.mjs';

const QUANTITY = '0.001';
const POLL_ATTEMPTS = 10;
const POLL_DELAY_MS = 500;

function line(label, value) {
  console.log(`${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}

function mask(value) {
  return `${value.slice(0, 4)}…len=${value.length}`;
}

function openPosition(result) {
  const positions = Array.isArray(result?.list) ? result.list : [];
  return positions.find((position) => position.symbol === DEMO_SYMBOL && Number(position.size) > 0) ?? null;
}

function protectionFor(position) {
  const price = Number(position.avgPrice ?? position.markPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error('Demo position has no usable average price for protection.');
  const long = position.side === 'Buy';
  if (!long && position.side !== 'Sell') throw new Error('Demo position has an unknown side.');
  return long
    ? { stopLoss: (price * 0.99).toFixed(1), takeProfit: (price * 1.01).toFixed(1) }
    : { stopLoss: (price * 1.01).toFixed(1), takeProfit: (price * 0.99).toFixed(1) };
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPosition(client) {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const position = openPosition(await client.getPositions({ symbol: DEMO_SYMBOL }));
    if (position) return position;
    await sleep(POLL_DELAY_MS);
  }
  return null;
}

async function main() {
  const config = loadDemoConfig(process.env);
  const credentials = loadDemoCredentials(process.env);
  const client = createBybitDemoRestClient({
    demo: true,
    baseUrl: config.restBaseUrl,
    apiKey: credentials.apiKey,
    apiSecret: credentials.apiSecret,
    category: config.category,
  });

  let openedPosition = null;
  let entryOrderId = null;
  let entrySubmissionAttempted = false;
  let operationError = null;
  try {
    line('host', client.baseUrl);
    line('auth key id', mask(credentials.apiKey));
    line('server time', await client.getServerTime());
    const wallet = await client.getWalletBalance();
    const coins = wallet.list?.[0]?.coin ?? [];
    line('wallet coins', coins.map((coin) => `${coin.coin}:${coin.walletBalance}`));

    const existing = openPosition(await client.getPositions({ symbol: DEMO_SYMBOL }));
    if (existing) throw new Error(`Refusing smoke run: ${DEMO_SYMBOL} already has an open Demo position.`);

    entrySubmissionAttempted = true;
    const entry = await client.placeOrder({
      symbol: DEMO_SYMBOL,
      side: 'Buy',
      orderType: 'Market',
      qty: QUANTITY,
      timeInForce: 'IOC',
      positionIdx: 0,
      reduceOnly: false,
      orderLinkId: `demo-smoke-${Date.now()}`,
    });
    entryOrderId = entry.orderId;
    line('entry order id', entryOrderId ? mask(entryOrderId) : 'unavailable');

    openedPosition = await waitForPosition(client);
    if (!openedPosition) throw new Error('Demo market entry did not produce a position within the cleanup window.');
    const protection = protectionFor(openedPosition);
    await client.setTradingStop({
      symbol: DEMO_SYMBOL,
      positionIdx: 0,
      tpslMode: 'Full',
      stopLoss: protection.stopLoss,
      takeProfit: protection.takeProfit,
      slOrderType: 'Market',
      tpOrderType: 'Market',
    });
    line('exchange-side protection', protection);

    const close = await client.placeOrder({
      symbol: DEMO_SYMBOL,
      side: openedPosition.side === 'Buy' ? 'Sell' : 'Buy',
      orderType: 'Market',
      qty: String(openedPosition.size),
      timeInForce: 'IOC',
      positionIdx: 0,
      reduceOnly: true,
      orderLinkId: `demo-smoke-close-${Date.now()}`,
    });
    line('close order id', close.orderId ? mask(close.orderId) : 'unavailable');
    openedPosition = null;
    line('result', 'Demo entry, exchange-side SL/TP attachment, and immediate close succeeded.');
  } catch (error) {
    operationError = error;
  } finally {
    try {
      if (entrySubmissionAttempted) {
      // A successful close removes attached Full-position TP/SL. If execution
      // failed after the entry, close only the position this run observed.
      const residual = openPosition(await client.getPositions({ symbol: DEMO_SYMBOL }));
      if (residual) {
        const cleanup = await client.placeOrder({
          symbol: DEMO_SYMBOL,
          side: residual.side === 'Buy' ? 'Sell' : 'Buy',
          orderType: 'Market',
          qty: String(residual.size),
          timeInForce: 'IOC',
          positionIdx: 0,
          reduceOnly: true,
          orderLinkId: `demo-smoke-cleanup-${Date.now()}`,
        });
        line('cleanup close order id', cleanup.orderId ? mask(cleanup.orderId) : 'unavailable');
      }
      // Market orders normally fill immediately. A best-effort cancel is scoped
      // to this run's entry only and never cancels unrelated user orders.
      if (entryOrderId) {
        try {
          await client.cancelOrder({ symbol: DEMO_SYMBOL, orderId: entryOrderId });
          line('entry residual cancellation', 'requested');
        } catch {
          line('entry residual cancellation', 'not needed');
        }
      }
      }
    } catch (cleanupError) {
      line('cleanup status', 'could not verify; no additional cancellation was attempted');
      if (!operationError) operationError = cleanupError;
    }
  }
  if (operationError) throw operationError;
}

main().catch((error) => {
  console.error(`demo smoke failed: ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error'}`);
  process.exitCode = 1;
});
