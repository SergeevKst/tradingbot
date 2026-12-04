import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createTradingEngine } from '../src/ai/trading-engine.mjs';
import { buildDemoVirtualLedger, createDemoSession, deriveDailyRealizedPnlFromJournal, replayDemoVirtualAccount } from '../src/session/demo-session-v2.mjs';

test('DEMO realized daily PnL is derived from current-day canonical journal fills', () => {
  const now = Date.parse('2026-01-02T12:00:00.000Z');
  const events = [
    { eventType: 'POSITION_PARTIALLY_CLOSED', timestamp: '2026-01-02T01:00:00.000Z', pnl: 2.5 },
    { eventType: 'STOP_LOSS_FILLED', timestamp: '2026-01-02T02:00:00.000Z', pnl: -99 },
    { eventType: 'POSITION_CLOSED', timestamp: '2026-01-02T02:00:00.000Z', pnl: -1.25 },
    { eventType: 'POSITION_CLOSED', timestamp: '2026-01-01T23:59:59.000Z', pnl: 8 },
  ];
  assert.equal(deriveDailyRealizedPnlFromJournal(events, now), 1.25);
});

test('DEMO virtual PnL and high-water mark replay identically after restart from exit-fill journal alone', () => {
  const timestamp = Date.parse('2026-01-02T12:00:00.000Z');
  const journal = [
    { eventType: 'POSITION_PARTIALLY_CLOSED', timestamp: '2026-01-02T01:00:00.000Z', pnl: 4 },
    { eventType: 'POSITION_CLOSED', timestamp: '2026-01-02T02:00:00.000Z', pnl: -2 },
    { eventType: 'POSITION_CLOSED', timestamp: '2026-01-02T03:00:00.000Z', pnl: 8 },
  ];
  const beforeRestart = replayDemoVirtualAccount(journal, timestamp);
  const afterRestart = replayDemoVirtualAccount(JSON.parse(JSON.stringify(journal)), timestamp);
  assert.deepEqual(beforeRestart, { dailyRealizedPnlUsd: 10, peakEquityUsd: 310 });
  assert.deepEqual(afterRestart, beforeRestart);
});

test('DEMO session exposes canonical positions for the Risk Engine account projection', async () => {
  const adapter = {
    kind: () => 'DEMO', canPlaceRealOrders: false,
    getAccountState: async () => ({}), getOpenPositions: async () => [], getPosition: async () => null,
    openPosition: async () => ({ ok: false }), closePosition: async () => ({ ok: false }), modifyPositionProtection: async () => ({ ok: false }), onMarketUpdate: async () => ({ closed: [], updated: 0 }),
  };
  const session = await createDemoSession({ adapter, journal: { async record() {}, async read() { return { events: [] }; } } });
  const account = await session.getAccountState();
  assert.deepEqual(account.positions, []);
  assert.equal(account.openPositions, account.positions, 'the observer alias must refer to the Risk Engine collection');
});

test('DEMO adapter projects an absent exchange positions collection as an empty array', async () => {
  const { createDemoExecutionAdapter } = await import('../src/execution/demo-adapter.mjs');
  const client = {
    demo: true, baseUrl: 'https://api-demo.bybit.com', placeOrder: async () => ({}), setTradingStop: async () => ({}),
  };
  const adapter = createDemoExecutionAdapter({
    demo: true,
    client,
    accountProvider: async () => ({}),
    journal: { async record() {} },
  });
  assert.deepEqual(await adapter.getOpenPositions(), []);
});

test('DEMO exchange virtual ledger accumulates multi-fill fees, funding, unrealized PnL and resets UTC daily counters', () => {
  const ledger = buildDemoVirtualLedger({
    timestamp: Date.parse('2026-01-02T00:00:01.000Z'),
    executions: [
      { execId: 'entry', execTime: '2026-01-01T23:59:00.000Z', execPnl: '0', execFee: '0.10', execQty: '0.001', execType: 'Trade', isMaker: '0' },
      { execId: 'close-a', execTime: '2026-01-02T00:00:00.000Z', execPnl: '2.0', execFee: '0.20', execQty: '0.001', execType: 'Trade', isMaker: '0' },
      { execId: 'close-a', execTime: '2026-01-02T00:00:00.000Z', execPnl: '2.0', execFee: '0.20', execQty: '0.001', execType: 'Trade', isMaker: '0' },
    ],
    funding: [{ id: 'funding', transactionTime: '2026-01-02T00:00:01.000Z', change: '-0.05' }],
    positions: [{ unrealizedPnlUsd: 1.25 }],
  });
  assert.deepEqual(ledger, { equityUsd: 302.9, availableBalanceUsd: 302.9, realizedPnlUsd: 2, unrealizedPnlUsd: 1.25, feesUsd: 0.30000000000000004, fundingUsd: -0.05, dailyRealizedPnlUsd: 1.75, tradesToday: 0, peakEquityUsd: 302.9 });
});

test('DEMO engine journals an entry reservation before submit and releases it when the kill switch races', async () => {
  const events = [];
  let submitted = 0;
  let session;
  const journal = {
    async record(event) {
      events.push(event);
      if (event.metadata.kind === 'ENTRY_DEDUPE') await session.engageKillSwitch('race');
    },
    async read() { return { events }; },
  };
  const adapter = {
    kind: () => 'DEMO', canPlaceRealOrders: false,
    openPosition: async () => { submitted += 1; return { ok: true }; },
    closePosition: async () => ({ ok: true }), modifyPositionProtection: async () => ({ ok: true }),
    getAccountState: async () => ({ equityUsd: 340, availableBalanceUsd: 340, dailyRealizedPnlUsd: 0, peakEquityUsd: 340, openPositions: [], openOrders: [], tradesToday: 0, tradedSymbolsToday: [] }),
    getPosition: async () => null, getOpenPositions: async () => [], onMarketUpdate: async () => ({ closed: [], updated: 0 }),
  };
  session = await createDemoSession({ adapter, journal });
  const decision = { decision_id: 'demo-race', symbol: 'BTCUSDT', hypothesis: 'journal-before-submit', action: 'ENTER_LONG', entry_price: 100, stop_loss: 99, take_profit: 104, confidence: 0.8, trade_plan: { breakeven: { enabled: false }, trailing: { enabled: false }, partial_close: { enabled: false }, max_hold_minutes: 1 }, invalidation_conditions: [], reevaluation_triggers: [] };
  const snapshot = { symbol: 'BTCUSDT', timestamp: new Date(1_767_225_600_000).toISOString(), markPrice: 100, lastPrice: 100 };
  const engine = createTradingEngine({ session, marketData: { getSnapshots: async () => [snapshot] }, trader: { decide: async () => ({ ok: true, decision }) }, now: () => 1_767_225_600_000, costModel: { entryFeeRate: 0.001, exitFeeRate: 0.001, slippageBps: 1 } });

  await engine.recover();
  assert.equal((await engine.cycle()).entry.status, 'KILL_SWITCH');
  assert.equal(submitted, 0, 'no Demo order may cross the admission boundary after the reservation await');
  assert.deepEqual(events.map((event) => [event.reason, event.metadata.kind]), [
    ['ENTRY_DEDUPE', 'ENTRY_DEDUPE'],
    ['KILL_SWITCH', 'ENTRY_DEDUPE_RELEASED'],
  ]);
  const restarted = createTradingEngine({ session, marketData: { getSnapshots: async () => [snapshot] }, trader: { decide: async () => ({ ok: true, decision }) }, now: () => 1_767_225_600_000 });
  assert.equal((await restarted.recover()).entries, 0, 'the durable release leaves no phantom reservation after restart');
});

test('DEMO session and engine fail closed without a durable journal', async () => {
  const adapter = { kind: () => 'DEMO', canPlaceRealOrders: false, openPosition: async () => ({ ok: false }), closePosition: async () => ({ ok: false }), modifyPositionProtection: async () => ({ ok: false }), getAccountState: async () => ({}), getPosition: async () => null, getOpenPositions: async () => [] };
  await assert.rejects(createDemoSession({ adapter }), /durable journal/);
  assert.throws(() => createTradingEngine({ session: { mode: 'DEMO' }, marketData: {}, trader: {} }), /durable journal/);
});
