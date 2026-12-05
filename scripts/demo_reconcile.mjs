#!/usr/bin/env node
/** Read-only account-wide Bybit Demo reconciliation evidence. */
import { loadDemoConfig, loadDemoCredentials } from '../src/config/demo.mjs';
import { createBybitDemoRestClient } from '../src/demo/rest-client.mjs';

const config = loadDemoConfig(process.env);
const credentials = loadDemoCredentials(process.env);
const client = createBybitDemoRestClient({
  demo: true,
  baseUrl: config.restBaseUrl,
  apiKey: credentials.apiKey,
  apiSecret: credentials.apiSecret,
  category: config.category,
});
if (client.baseUrl !== 'https://api-demo.bybit.com') throw new Error('Demo reconciliation refuses a non-Demo REST endpoint.');

const scope = Object.freeze({ settleCoin: 'USDT' });
const [serverTime, positions, orders] = await Promise.all([
  client.getServerTime(),
  client.getPositions(scope),
  client.getOpenOrders(scope),
]);
const openPositions = (positions.list ?? [])
  .filter((position) => Number(position.size) > 0)
  .map((position) => ({ symbol: position.symbol, side: position.side, size: position.size, stopLoss: position.stopLoss || null, takeProfit: position.takeProfit || null }));
const workingOrders = (orders.list ?? [])
  .filter((order) => ['New', 'PartiallyFilled', 'Untriggered'].includes(order.orderStatus))
  .map((order) => ({ symbol: order.symbol, status: order.orderStatus, qty: order.qty, reduceOnly: Boolean(order.reduceOnly) }));
process.stdout.write(`${JSON.stringify({
  mode: 'DEMO',
  host: client.baseUrl,
  serverTime: serverTime.timeSecond ?? null,
  openPositions,
  workingOrders,
  flat: openPositions.length === 0 && workingOrders.length === 0,
}, null, 2)}\n`);
