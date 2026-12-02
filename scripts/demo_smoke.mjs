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

const QUANTITY = '0.002';
const POLL_ATTEMPTS = 10;
const POLL_DELAY_MS = 500;

function line(label, value) {
  console.log(`${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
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

async function waitForFlat(client) {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    if (!openPosition(await client.getPositions({ symbol: DEMO_SYMBOL }))) return true;
    await sleep(POLL_DELAY_MS);
  }
  return false;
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
    line('key loaded', 'yes');
    line('server time', await client.getServerTime());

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
    line('entry accepted', entryOrderId ? 'yes' : 'no');
    line('entry order id', entryOrderId ?? 'missing');

    openedPosition = await waitForPosition(client);
    if (!openedPosition) throw new Error('Demo market entry did not produce a position within the cleanup window.');
    line('entry fill price', String(openedPosition.avgPrice ?? openedPosition.markPrice ?? 'missing'));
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

    const revisedProtection = openedPosition.side === 'Buy'
      ? { stopLoss: (Number(protection.stopLoss) * 1.001).toFixed(1), takeProfit: (Number(protection.takeProfit) * 0.999).toFixed(1) }
      : { stopLoss: (Number(protection.stopLoss) * 0.999).toFixed(1), takeProfit: (Number(protection.takeProfit) * 1.001).toFixed(1) };
    await client.setTradingStop({ symbol: DEMO_SYMBOL, positionIdx: 0, tpslMode: 'Full', stopLoss: revisedProtection.stopLoss, takeProfit: revisedProtection.takeProfit, slOrderType: 'Market', tpOrderType: 'Market' });
    line('exchange-side protection modified', revisedProtection);
    const partial = await client.placeOrder({ symbol: DEMO_SYMBOL, side: openedPosition.side === 'Buy' ? 'Sell' : 'Buy', orderType: 'Market', qty: (Number(openedPosition.size) / 2).toFixed(3), timeInForce: 'IOC', positionIdx: 0, reduceOnly: true, orderLinkId: `demo-smoke-partial-${Date.now()}` });
    const partialPosition = await waitForPosition(client);
    if (!partialPosition || Number(partialPosition.size) >= Number(openedPosition.size)) throw new Error('Demo partial close was not confirmed by a smaller position.');
    line('partial close accepted', partial.orderId ?? 'missing');
    line('partial remaining size', String(partialPosition.size));

    const close = await client.placeOrder({
      symbol: DEMO_SYMBOL,
      side: openedPosition.side === 'Buy' ? 'Sell' : 'Buy',
      orderType: 'Market',
      qty: String(partialPosition.size),
      timeInForce: 'IOC',
      positionIdx: 0,
      reduceOnly: true,
      orderLinkId: `demo-smoke-close-${Date.now()}`,
    });
    if (!(await waitForFlat(client))) throw new Error('Demo full close did not reach FLAT state within the reconciliation window.');
    line('close accepted', close.orderId ?? 'missing');
    line('flat confirmation', 'verified');
    openedPosition = null;
    line('result', 'Demo entry, protection update, partial close, full close, and FLAT confirmation succeeded.');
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
        line('cleanup close accepted', cleanup.orderId ? 'yes' : 'no');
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
