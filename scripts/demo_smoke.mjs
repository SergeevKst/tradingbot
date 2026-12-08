#!/usr/bin/env node
/** One-time adapter-driven Bybit Demo execution smoke check. Never use for LIVE or testnet. */
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { loadDemoConfig, loadDemoCredentials, DEMO_SYMBOL } from '../src/config/demo.mjs';
import { createBybitDemoRestClient } from '../src/demo/rest-client.mjs';
import { createDemoExecutionAdapter } from '../src/execution/demo-adapter.mjs';
import { createDemoSession } from '../src/session/demo-session-v2.mjs';
import { createJournal } from '../src/state/journal.mjs';

const QUANTITY = 0.002;
const POLL_ATTEMPTS = 10;
const POLL_DELAY_MS = 500;
const DEMO_SCOPE = Object.freeze({ settleCoin: 'USDT' });

function line(label, value) {
  console.log(`${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}

function openPosition(result) {
  return (result?.list ?? []).find((position) => position.symbol === DEMO_SYMBOL && Number(position.size) > 0) ?? null;
}

function protectionFor(position) {
  const price = Number(position.avgPrice ?? position.markPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error('Demo position has no usable average price for protection.');
  if (position.side === 'Buy' || position.side === 'LONG') return { stopLoss: (price * 0.99).toFixed(1), takeProfit: (price * 1.01).toFixed(1) };
  if (position.side === 'Sell' || position.side === 'SHORT') return { stopLoss: (price * 1.01).toFixed(1), takeProfit: (price * 0.99).toFixed(1) };
  throw new Error('Demo position has an unknown side.');
}

async function sleep(ms) {
  await new Promise((done) => setTimeout(done, ms));
}

async function waitForPosition(session) {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const position = await session.getPosition(DEMO_SYMBOL);
    if (position) return position;
    await sleep(POLL_DELAY_MS);
  }
  return null;
}

async function waitForFlat(session) {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    if (!(await session.getPosition(DEMO_SYMBOL))) return true;
    await sleep(POLL_DELAY_MS);
  }
  return false;
}

async function referencePrice() {
  const signal = AbortSignal.timeout(15_000);
  const response = await fetch(`https://api-demo.bybit.com/v5/market/tickers?category=linear&symbol=${DEMO_SYMBOL}`, { signal });
  if (!response.ok) throw new Error(`Demo public ticker request failed with HTTP ${response.status}.`);
  const payload = await response.json();
  const price = Number(payload?.result?.list?.[0]?.lastPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error('Demo public ticker response has no usable BTCUSDT price.');
  return price;
}

function printJournalEvents(events) {
  for (const event of events.filter((item) => ['POSITION_PARTIALLY_CLOSED', 'POSITION_CLOSED'].includes(item.eventType))) {
    line('journaled confirmed fill', { eventType: event.eventType, orderId: event.metadata.orderId, orderStatus: event.metadata.orderStatus, quantity: event.quantity, price: event.price });
  }
}

async function main() {
  const config = loadDemoConfig(process.env);
  const credentials = loadDemoCredentials(process.env);
  const client = createBybitDemoRestClient({ demo: true, baseUrl: config.restBaseUrl, apiKey: credentials.apiKey, apiSecret: credentials.apiSecret, category: config.category });
  if (client.baseUrl !== 'https://api-demo.bybit.com') throw new Error('Demo smoke refuses a non-Demo REST endpoint.');
  const journalFile = resolve(process.env.DEMO_SMOKE_JOURNAL_FILE ?? `.runtime/demo-smoke-${Date.now()}.jsonl`);
  await mkdir(dirname(journalFile), { recursive: true });
  const journal = createJournal({ filePath: journalFile });
  const accountProvider = async () => ({ positions: (await client.getPositions({ symbol: DEMO_SYMBOL })).list ?? [] });
  const adapter = createDemoExecutionAdapter({ demo: true, client, accountProvider, journal });
  const session = await createDemoSession({ adapter, journal });

  let entrySubmissionAttempted = false;
  let operationError = null;
  try {
    line('host', client.baseUrl);
    await client.getServerTime();
    const [positions, orders] = await Promise.all([client.getPositions(DEMO_SCOPE), client.getOpenOrders(DEMO_SCOPE)]);
    const openPositions = (positions.list ?? []).filter((position) => Number(position.size) > 0);
    const workingOrders = (orders.list ?? []).filter((order) => ['New', 'PartiallyFilled', 'Untriggered'].includes(order.orderStatus));
    line('startup reconciliation', { openPositions: openPositions.length, workingOrders: workingOrders.length });
    if (openPositions.length > 0 || workingOrders.length > 0) throw new Error('Refusing smoke run: Demo account is not FLAT with zero working orders.');
    const entryPrice = await referencePrice();
    const proposal = { symbol: DEMO_SYMBOL, side: 'LONG', entryPrice, stopLossPrice: Number((entryPrice * 0.99).toFixed(1)), takeProfitPrice: Number((entryPrice * 1.01).toFixed(1)) };

    entrySubmissionAttempted = true;
    const entry = await adapter.openPosition({
      proposal,
      riskResult: { approved: true, estimatedQuantity: QUANTITY },
    });
    if (!entry.ok || !entry.order?.orderId) throw new Error(`Demo entry was not confirmed: ${entry.message ?? 'missing exchange order id'}`);
    line('entry order id', entry.order.orderId);
    const openedPosition = await waitForPosition(session);
    if (!openedPosition) throw new Error('Demo market entry did not produce a position within the reconciliation window.');
    line('entry fill price', String(openedPosition.avgPrice ?? openedPosition.markPrice ?? 'missing'));

    const protection = protectionFor(openedPosition);
    const protectedResult = await session.modifyPositionProtection({ symbol: DEMO_SYMBOL, ...protection });
    if (!protectedResult.ok) throw new Error(`Initial protection was not exchange-verified: ${protectedResult.message}`);
    line('protection re-read', { requested: protection, exchange: { stopLoss: protectedResult.position.stopLoss, takeProfit: protectedResult.position.takeProfit } });

    const revisedProtection = openedPosition.side === 'Buy' || openedPosition.side === 'LONG'
      ? { stopLoss: (Number(protection.stopLoss) * 1.001).toFixed(1), takeProfit: (Number(protection.takeProfit) * 0.999).toFixed(1) }
      : { stopLoss: (Number(protection.stopLoss) * 0.999).toFixed(1), takeProfit: (Number(protection.takeProfit) * 1.001).toFixed(1) };
    const modified = await session.modifyPositionProtection({ symbol: DEMO_SYMBOL, ...revisedProtection });
    if (!modified.ok) throw new Error(`Modified protection was not exchange-verified: ${modified.message}`);
    line('modified protection re-read', { requested: revisedProtection, exchange: { stopLoss: modified.position.stopLoss, takeProfit: modified.position.takeProfit } });

    const partial = await session.reducePosition({ symbol: DEMO_SYMBOL, quantity: Number(openedPosition.size) / 2 });
    if (!partial.ok) throw new Error(`Demo partial close was not confirmed: ${partial.message}`);
    line('partial close order id', partial.order.orderId);
    line('partial remaining size', String(partial.position?.size ?? '0'));

    const closed = await session.closePosition({ symbol: DEMO_SYMBOL });
    if (!closed.ok) throw new Error(`Demo full close was not confirmed: ${closed.message}`);
    line('full close order id', closed.order.orderId);
    if (!(await waitForFlat(session))) throw new Error('Demo full close did not reach FLAT state within the reconciliation window.');
    const [finalPositions, finalOrders] = await Promise.all([client.getPositions(DEMO_SCOPE), client.getOpenOrders(DEMO_SCOPE)]);
    const remainingPositions = (finalPositions.list ?? []).filter((position) => Number(position.size) > 0);
    const remainingOrders = (finalOrders.list ?? []).filter((order) => ['New', 'PartiallyFilled', 'Untriggered'].includes(order.orderStatus));
    if (remainingPositions.length > 0 || remainingOrders.length > 0) throw new Error('Demo smoke close did not restore account-wide FLAT/zero-working-order state.');
    line('flat confirmation', { openPositions: remainingPositions.length, workingOrders: remainingOrders.length });
    printJournalEvents((await journal.read()).events);
    line('result', 'Adapter-driven Demo entry, exchange-verified protection modify, journaled partial/full fills, and FLAT confirmation succeeded.');
  } catch (error) {
    operationError = error;
  } finally {
    try {
      if (entrySubmissionAttempted && await session.getPosition(DEMO_SYMBOL)) {
        const cleanup = await session.closePosition({ symbol: DEMO_SYMBOL });
        line('cleanup close', cleanup.ok ? 'confirmed' : 'unconfirmed');
      }
    } catch (cleanupError) {
      line('cleanup status', 'could not verify');
      if (!operationError) operationError = cleanupError;
    }
  }
  if (operationError) throw operationError;
}

main().catch((error) => {
  console.error(`demo smoke failed: ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error'}`);
  process.exitCode = 1;
});