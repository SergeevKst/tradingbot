/**
 * PaperDecisionSink — the AI → PAPER bridge (B3/B5, review round 3 R3-1/R3-2).
 *
 * Three kinds of test live here:
 *   - unit tests against a recording double, which pin the refusal rules
 *     (staleness, duplicates, budget, neutral bias, unusable outcome);
 *   - identity tests (R3-1), which prove the sink refuses anything that is not the
 *     canonical PAPER session — a TESTNET / TESTNET_ONCE session, a
 *     `submit()`-shaped object, and an object merely claiming `mode: 'PAPER'` —
 *     without ever calling `submit()` and without any exchange request;
 *   - concurrency tests (R3-2), which prove admission is atomic: simultaneous
 *     identical decisions produce at most one submission and simultaneous
 *     distinct decisions cannot exceed the hourly budget;
 *   - end-to-end tests against the real PAPER session, which prove the bridge
 *     lands in the deterministic Risk Engine and produces a virtual fill — with
 *     no exchange module anywhere in the path.
 *
 * THE DOUBLE. A recording double is *derived* from a genuine PAPER session with
 * `Object.create(genuineSession, { submit })`, so it inherits the identity brand
 * that `createPaperSession()` mints (R3-1). That is deliberate: the sink's
 * invariant is not weakened for tests, and a double cannot be built at all
 * without first holding a genuine PAPER session.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPaperDecisionSink, SINK_REASON, buildProposalFromAnalysis, computeStopDistance } from '../src/ai/paper-decision-sink.mjs';
import { createMarketSnapshot } from '../src/market/market-snapshot.mjs';
import { createTradingSession } from '../src/session/trading-session.mjs';
import { createTestnetSession } from '../src/session/testnet-session.mjs';
import { createTestnetExecutionAdapter } from '../src/execution/testnet-execution-adapter.mjs';
import { isCanonicalPaperSession } from '../src/session/paper-session-identity.mjs';
import { DEFAULT_RISK_LIMITS } from '../src/config/risk.mjs';
import { ConfigError } from '../src/config/config-error.mjs';
import { BTC_INSTRUMENT, feeModel, makeSession, marketAt, quietLogger } from './paper-fixtures.mjs';

const NOW = 1_700_000_000_000;
const TESTNET_URL = 'https://api-testnet.bybit.com';

// ─── Genuine PAPER session used as the identity anchor for the doubles ────────

const anchorFixture = await makeSession();
const anchor = anchorFixture.session;
after(() => anchorFixture.cleanup());

/** A market snapshot with a fresh timestamp and an ATR. */
function market(overrides = {}) {
  return createMarketSnapshot({
    symbol: 'BTCUSDT',
    timestamp: new Date(NOW - 1000).toISOString(),
    lastPrice: 86000,
    markPrice: 86000,
    bid: 85999.9,
    ask: 86000.1,
    instrument: BTC_INSTRUMENT,
    indicators: { atr: 320 },
    ...overrides,
  });
}

/** A validated-outcome shape, as the provider produces it. */
function outcome(overrides = {}) {
  return {
    ok: true,
    status: 'OK',
    issues: [],
    promptVersion: 'market-analysis-v1',
    receivedAt: NOW,
    analysis: {
      schemaVersion: '1',
      symbol: 'BTCUSDT',
      bias: 'BULLISH',
      confidence: 0.8,
      rationale: 'trend',
      evidence: ['sma'],
      modelId: 'gpt-6.1-sol',
      generatedAt: NOW,
      ...overrides,
    },
  };
}

/**
 * A recording double: a genuine PAPER session with `submit()` replaced.
 *
 * `Object.create` keeps the prototype chain, so the canonical identity brand is
 * inherited and the sink accepts it. The double cannot exist without a genuine
 * PAPER session behind it.
 *
 * @param {(input: object) => Promise<object>} [handler]
 */
function recordingSession(handler = async () => ({ approved: true, executed: true, reasonCode: 'APPROVED' })) {
  const submissions = [];
  const session = Object.create(anchor, {
    submit: {
      value: async (input) => {
        submissions.push(input);
        return handler(input);
      },
    },
  });
  return { session, submissions };
}

/** A promise whose settlement a test controls. */
function deferred() {
  /** @type {(value?: any) => void} */
  let resolve = () => {};
  /** @type {(reason?: any) => void} */
  let reject = () => {};
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * A double whose `submit()` stays pending until the test resolves it.
 *
 * This is what makes "concurrent" / "delayed" deterministic: no sleeps, no real
 * model call, no exchange order — just an explicit promise boundary the test
 * holds open on purpose.
 */
function controlledSession() {
  const submissions = [];
  /** @type {Array<ReturnType<typeof deferred>>} */
  const gates = [];
  const session = Object.create(anchor, {
    submit: {
      value: async (input) => {
        submissions.push(input);
        const gate = deferred();
        gates.push(gate);
        return gate.promise;
      },
    },
  });
  return { session, submissions, gates };
}

// ─── TESTNET fixtures (used only to prove they are refused) ───────────────────

/** A recording authenticated-testnet client. Never signs and never dials out. */
function recordingTestnetClient() {
  const calls = [];
  return {
    testnet: true,
    baseUrl: TESTNET_URL,
    calls,
    async placeOrder(order) {
      calls.push(order);
      return { orderId: `o-${calls.length}`, status: 'NEW', filledQuantity: 0 };
    },
    async getOrder() {
      return null;
    },
    async getPositions() {
      return { list: [] };
    },
    async getWalletBalance() {
      return { list: [{ totalEquity: '340', totalAvailableBalance: '340' }] };
    },
  };
}

/** A minimal account view the Risk Engine accepts (no open positions). */
function testnetAccountProvider() {
  return Promise.resolve({
    initialEquityUsd: 340,
    equityUsd: 340,
    availableBalanceUsd: 340,
    realizedPnlUsd: 0,
    unrealizedPnlUsd: 0,
    feesUsd: 0,
    positions: [],
    openOrders: [],
    tradesToday: 0,
    dailyRealizedPnlUsd: 0,
    dayStartEquityUsd: 340,
    peakEquityUsd: 340,
    lastUpdatedAt: new Date(0).toISOString(),
  });
}

function testnetAdapter(client) {
  return createTestnetExecutionAdapter({
    testnet: true,
    client,
    accountProvider: testnetAccountProvider,
    now: () => new Date(0).toISOString(),
    logger: quietLogger,
  });
}

/** Build a genuine TESTNET session plus its recording client. */
async function makeTestnetSession() {
  const directory = await mkdtemp(join(tmpdir(), 'sink-testnet-'));
  const client = recordingTestnetClient();
  const adapter = testnetAdapter(client);
  const session = await createTestnetSession({
    adapter,
    riskConfig: DEFAULT_RISK_LIMITS,
    paths: { journalFile: join(directory, 'journal.jsonl') },
    now: () => new Date(0).toISOString(),
    logger: quietLogger,
  });
  return { session, client, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

// ─── Refusal rules (unchanged behaviour) ─────────────────────────────────────

test('SINK: disabled by default — no decision reaches the session', async () => {
  const { session, submissions } = recordingSession();
  const sink = createPaperDecisionSink({ paperSession: session, clock: () => NOW });
  const result = await sink.applyAnalysis({ outcome: outcome(), market: market() });
  assert.equal(result.submitted, false);
  assert.equal(result.reasonCode, SINK_REASON.DISABLED);
  assert.equal(submissions.length, 0);
  assert.equal(sink.enabled(), false);
});

test('SINK: a BULLISH analysis becomes a LONG proposal with deterministic geometry', async () => {
  const { session, submissions } = recordingSession();
  const sink = createPaperDecisionSink({ paperSession: session, enabled: true, clock: () => NOW });

  const result = await sink.applyAnalysis({ outcome: outcome(), market: market() });
  assert.equal(result.submitted, true);
  assert.equal(result.reasonCode, 'APPROVED');
  assert.equal(submissions.length, 1);

  const { proposal } = submissions[0];
  assert.equal(proposal.side, 'LONG');
  assert.equal(proposal.entryPrice, 86000);
  assert.ok(proposal.stopLossPrice < proposal.entryPrice, 'a LONG stop sits below the entry');
  assert.ok(proposal.takeProfitPrice > proposal.entryPrice, 'a LONG target sits above the entry');
  assert.equal(proposal.strategyId, 'ai-codex-analysis');
  // The model may not size: no quantity/leverage may appear on the proposal.
  assert.deepEqual(Object.keys(proposal).sort(), [
    'confidence',
    'entryPrice',
    'side',
    'stopLossPrice',
    'strategyId',
    'symbol',
    'takeProfitPrice',
    'timestamp',
  ]);
});

test('SINK: a BEARISH analysis mirrors the geometry', () => {
  const proposal = buildProposalFromAnalysis({
    analysis: { bias: 'BEARISH', confidence: 0.7, generatedAt: NOW },
    market: { symbol: 'BTCUSDT' },
    price: 86000,
    stopDistance: 430,
    riskReward: 2,
    strategyId: 'ai-codex-analysis',
  });
  assert.equal(proposal.side, 'SHORT');
  assert.equal(proposal.stopLossPrice, 86430);
  assert.equal(proposal.takeProfitPrice, 85140);
});

test('SINK: stop distance comes from ATR and is clamped', () => {
  const policy = { minStopDistanceFraction: 0.002, maxStopDistanceFraction: 0.02, fallbackStopDistanceFraction: 0.005, atrMultiple: 1.5 };
  const withAtr = computeStopDistance({ lastPrice: 86000, indicators: { atr: 320 } }, policy);
  assert.equal(withAtr, 480, '1.5 x ATR');
  const tinyAtr = computeStopDistance({ lastPrice: 86000, indicators: { atr: 1 } }, policy);
  assert.equal(tinyAtr, 86000 * 0.002, 'clamped up to the minimum fraction');
  const hugeAtr = computeStopDistance({ lastPrice: 86000, indicators: { atr: 50000 } }, policy);
  assert.equal(hugeAtr, 86000 * 0.02, 'clamped down to the maximum fraction');
  assert.equal(computeStopDistance({ indicators: {} }, policy), null);
});

test('SINK: neutral bias, low confidence and unusable outcomes never trade', async () => {
  const { session, submissions } = recordingSession();
  const sink = createPaperDecisionSink({ paperSession: session, enabled: true, clock: () => NOW });

  assert.equal(
    (await sink.applyAnalysis({ outcome: outcome({ bias: 'NEUTRAL' }), market: market() })).reasonCode,
    SINK_REASON.AI_NEUTRAL,
  );
  assert.equal(
    (await sink.applyAnalysis({ outcome: outcome({ confidence: 0.1 }), market: market() })).reasonCode,
    SINK_REASON.AI_CONFIDENCE_BELOW_FLOOR,
  );
  assert.equal(
    (await sink.applyAnalysis({ outcome: { ok: false, issues: ['PROVIDER_ERROR'], analysis: null }, market: market() })).reasonCode,
    SINK_REASON.AI_OUTCOME_UNAVAILABLE,
  );
  assert.equal(submissions.length, 0);
});

test('SINK: stale market data is refused (B5)', async () => {
  const { session, submissions } = recordingSession();
  const sink = createPaperDecisionSink({ paperSession: session, enabled: true, stalenessMs: 60000, clock: () => NOW });
  const stale = market({ timestamp: new Date(NOW - 120000).toISOString() });
  const result = await sink.applyAnalysis({ outcome: outcome(), market: stale });
  assert.equal(result.submitted, false);
  assert.equal(result.reasonCode, SINK_REASON.STALE_MARKET);
  assert.equal(submissions.length, 0);
});

test('SINK: the same decision is not submitted twice (sequential)', async () => {
  const { session, submissions } = recordingSession();
  const sink = createPaperDecisionSink({
    paperSession: session,
    enabled: true,
    dedupeWindowMs: 300000,
    clock: () => NOW,
  });
  const first = await sink.applyAnalysis({ outcome: outcome(), market: market() });
  const second = await sink.applyAnalysis({ outcome: outcome(), market: market() });
  assert.equal(first.submitted, true);
  assert.equal(second.submitted, false);
  assert.equal(second.reasonCode, SINK_REASON.DUPLICATE_DECISION);
  assert.equal(submissions.length, 1);
});

test('SINK: an analysis for another instrument is refused', async () => {
  const { session, submissions } = recordingSession();
  const sink = createPaperDecisionSink({ paperSession: session, enabled: true, clock: () => NOW });
  const result = await sink.applyAnalysis({ outcome: outcome({ symbol: 'ETHUSDT' }), market: market() });
  assert.equal(result.submitted, false);
  assert.equal(submissions.length, 0);
});

test('SINK: the hourly decision budget bounds a run away loop (sequential)', async () => {
  const { session, submissions } = recordingSession();
  const sink = createPaperDecisionSink({
    paperSession: session,
    enabled: true,
    maxDecisionsPerHour: 2,
    dedupeWindowMs: 1000,
    clock: () => NOW,
  });
  assert.equal((await sink.applyAnalysis({ outcome: outcome(), market: market() })).submitted, true);

  const later = outcome({ generatedAt: NOW + 60000, bias: 'BEARISH' });
  assert.equal((await sink.applyAnalysis({ outcome: later, market: market() })).submitted, true);

  const third = outcome({ generatedAt: NOW + 120000, bias: 'BULLISH', confidence: 0.9 });
  const refused = await sink.applyAnalysis({ outcome: third, market: market() });
  assert.equal(refused.submitted, false);
  assert.equal(refused.reasonCode, SINK_REASON.BUDGET_EXHAUSTED);
  assert.equal(submissions.length, 2);
});

// ─── FIX 1 (R3-1): trusted PAPER session identity ────────────────────────────

test('R3-1: a genuine PAPER session is the only identity the sink accepts', async () => {
  // The canonical session, freshly built by the PAPER factory, is branded…
  const fresh = await makeSession();
  try {
    assert.equal(isCanonicalPaperSession(fresh.session), true);
    // …and a double derived from it inherits the brand, which is the only reason
    // the recording doubles above are accepted.
    assert.equal(isCanonicalPaperSession(Object.create(fresh.session, { submit: { value: async () => ({}) } })), true);
  } finally {
    await fresh.cleanup();
  }

  // Nothing else is: a shape-only stub, a `mode` claim, a plain object.
  assert.equal(isCanonicalPaperSession({ mode: 'PAPER', submit() {} }), false);
  assert.equal(isCanonicalPaperSession({}), false);
  assert.equal(isCanonicalPaperSession(null), false);
  assert.equal(isCanonicalPaperSession('PAPER'), false);

  // Even the brand, reflected off a genuine session and copied onto an impostor,
  // does not help: the token is ownership-bound.
  const [brandSymbol] = Object.getOwnPropertySymbols(anchor);
  assert.equal(typeof brandSymbol, 'symbol', 'the brand is a real symbol property');
  const copiedBrand = { mode: 'PAPER', submit: async () => ({}), [brandSymbol]: anchor[brandSymbol] };
  assert.equal(isCanonicalPaperSession(copiedBrand), false, 'a copied brand is not an identity');
  assert.throws(() => createPaperDecisionSink({ paperSession: copiedBrand, enabled: true }), ConfigError);

  const sink = createPaperDecisionSink({ paperSession: anchor, enabled: true, clock: () => NOW });
  assert.equal(sink.enabled(), true);
});

test('R3-1: a canonical TESTNET session is rejected before any submission', async () => {
  const { session, client, cleanup } = await makeTestnetSession();
  try {
    assert.equal(session.mode, 'TESTNET');
    assert.equal(isCanonicalPaperSession(session), false);

    assert.throws(
      () => createPaperDecisionSink({ paperSession: session, enabled: true }),
      (error) => error instanceof ConfigError,
    );
    // No sink was ever built around it, so the session could not receive a
    // submission, and the recording client saw no authenticated order attempt.
    assert.equal(client.calls.length, 0, 'no authenticated testnet order was attempted');
  } finally {
    await cleanup();
  }
});

test('R3-1: a canonical TESTNET_ONCE session is rejected before any submission', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sink-testnet-once-'));
  const client = recordingTestnetClient();
  try {
    // Built through the session factory, exactly as production would build it.
    const session = await createTradingSession({
      mode: 'TESTNET_ONCE',
      testnet: {
        adapter: testnetAdapter(client),
        riskConfig: DEFAULT_RISK_LIMITS,
        paths: { journalFile: join(directory, 'journal.jsonl') },
        now: () => new Date(0).toISOString(),
        logger: quietLogger,
      },
    });
    assert.equal(session.oneShot, true);
    assert.equal(isCanonicalPaperSession(session), false);
    assert.throws(
      () => createPaperDecisionSink({ paperSession: session, enabled: true }),
      (error) => error instanceof ConfigError && /canonical PAPER session/.test(error.message),
    );
    assert.equal(client.calls.length, 0, 'no authenticated testnet order was attempted');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('R3-1: the review repro — a TESTNET-shaped stub is rejected by identity, not by shape', async () => {
  // The exact shape the round-3 review used to get one accepted submission: an
  // object that satisfies every structural check the sink used to make.
  const submitted = [];
  const testnetShapedStub = {
    mode: 'TESTNET',
    adapterKind: 'TESTNET',
    async submit(input) {
      submitted.push(input);
      return { approved: true, executed: true, reasonCode: 'APPROVED' };
    },
    async getAccountState() {
      return { positions: [] };
    },
  };

  assert.throws(
    () => createPaperDecisionSink({ paperSession: testnetShapedStub, enabled: true, clock: () => NOW }),
    (error) => error instanceof ConfigError && /claims mode "TESTNET"/.test(error.message),
  );
  assert.equal(submitted.length, 0, 'the stub must never receive a submit() call');
});

test('R3-1: a fake object claiming mode PAPER is rejected', async () => {
  const submitted = [];
  const fake = {
    mode: 'PAPER',
    async submit(input) {
      submitted.push(input);
      return { approved: true, executed: true, reasonCode: 'APPROVED' };
    },
  };

  assert.throws(
    () => createPaperDecisionSink({ paperSession: fake, enabled: true }),
    (error) => error instanceof ConfigError && /claims mode "PAPER"/.test(error.message),
  );
  assert.equal(submitted.length, 0);

  // Even a *complete*-looking impostor stays rejected: the claim is not identity.
  const impostor = Object.assign(Object.create(null), {
    mode: 'PAPER',
    restored: false,
    dailyState: () => ({}),
    journal: { record() {} },
    submit: async () => ({ approved: true, executed: true }),
    flushJournal: async () => {},
    persist: async () => {},
  });
  assert.throws(() => createPaperDecisionSink({ paperSession: impostor, enabled: true }), /canonical PAPER session/);
});

test('R3-1: rejected sessions cause no authenticated exchange request', async (t) => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  // A counting stub: anything that tries to reach the network in this test is a
  // failure, whether or not it would have been authenticated.
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('network access is forbidden in this test');
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { session, client, cleanup } = await makeTestnetSession('TESTNET');
  try {
    assert.throws(() => createPaperDecisionSink({ paperSession: session, enabled: true }), ConfigError);
    assert.throws(
      () => createPaperDecisionSink({ paperSession: { mode: 'TESTNET', submit: async () => ({}) }, enabled: true }),
      ConfigError,
    );
    assert.equal(client.calls.length, 0);
    assert.equal(fetchCalls, 0, 'no network request at all was attempted');
  } finally {
    await cleanup();
  }
});

// ─── FIX 2 (R3-2): atomic concurrent decision admission ──────────────────────

test('R3-2: two simultaneous identical decisions produce exactly one submission', async () => {
  const { session, submissions, gates } = controlledSession();
  const sink = createPaperDecisionSink({
    paperSession: session,
    enabled: true,
    dedupeWindowMs: 300000,
    clock: () => NOW,
  });

  // Both calls are started in the same turn of the event loop, before either
  // submission resolves — the exact interleaving that used to submit twice.
  const first = sink.applyAnalysis({ outcome: outcome(), market: market() });
  const second = sink.applyAnalysis({ outcome: outcome(), market: market() });

  assert.equal(submissions.length, 1, 'admission is reserved before the submission await');

  gates[0].resolve({ approved: true, executed: true, reasonCode: 'APPROVED' });
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(firstResult.submitted, true);
  assert.equal(secondResult.submitted, false);
  assert.equal(secondResult.reasonCode, SINK_REASON.DUPLICATE_DECISION);
  assert.equal(submissions.length, 1);
  assert.equal(sink.stats().admittedInWindow, 1);
});

test('R3-2: concurrent distinct decisions cannot exceed the hourly budget', async () => {
  const { session, submissions, gates } = controlledSession();
  const sink = createPaperDecisionSink({
    paperSession: session,
    enabled: true,
    maxDecisionsPerHour: 2,
    dedupeWindowMs: 1000,
    clock: () => NOW,
  });

  const attempts = [0, 1, 2, 3, 4].map((index) =>
    sink.applyAnalysis({
      // Distinct decision keys: different generation times and alternating bias.
      outcome: outcome({ generatedAt: NOW + index * 10000, bias: index % 2 === 0 ? 'BULLISH' : 'BEARISH' }),
      market: market(),
    }),
  );

  assert.equal(submissions.length, 2, 'only the budgeted slots were reserved');

  for (const gate of [...gates]) gate.resolve({ approved: true, executed: true, reasonCode: 'APPROVED' });
  const results = await Promise.all(attempts);

  assert.equal(results.filter((result) => result.submitted).length, 2);
  assert.equal(results.filter((result) => result.reasonCode === SINK_REASON.BUDGET_EXHAUSTED).length, 3);
  assert.equal(submissions.length, 2, 'the budget held under concurrency');
  assert.equal(sink.stats().admittedInWindow, 2);
});

test('R3-2: a delayed submission cannot bypass duplicate protection', async () => {
  const { session, submissions, gates } = controlledSession();
  const sink = createPaperDecisionSink({
    paperSession: session,
    enabled: true,
    dedupeWindowMs: 300000,
    clock: () => NOW,
  });

  const inFlight = sink.applyAnalysis({ outcome: outcome(), market: market() });
  assert.equal(submissions.length, 1);

  // The first submission is still pending here: the decision key and the budget
  // slot are already taken, so a replay is refused while the outcome is unknown.
  const replay = await sink.applyAnalysis({ outcome: outcome(), market: market() });
  assert.equal(replay.submitted, false);
  assert.equal(replay.reasonCode, SINK_REASON.DUPLICATE_DECISION);
  assert.equal(submissions.length, 1);

  gates[0].resolve({ approved: true, executed: true, reasonCode: 'APPROVED' });
  assert.equal((await inFlight).submitted, true);

  // …and still refused after it settles.
  const afterwards = await sink.applyAnalysis({ outcome: outcome(), market: market() });
  assert.equal(afterwards.reasonCode, SINK_REASON.DUPLICATE_DECISION);
  assert.equal(submissions.length, 1);
});

test('R3-2: a throwing submission fails closed and keeps its reservation', async () => {
  const events = [];
  const { session, submissions } = recordingSession(async () => {
    throw new Error('ledger unavailable');
  });
  const sink = createPaperDecisionSink({
    paperSession: session,
    enabled: true,
    maxDecisionsPerHour: 1,
    dedupeWindowMs: 300000,
    clock: () => NOW,
    audit: (event) => events.push(event),
  });

  const failed = await sink.applyAnalysis({ outcome: outcome(), market: market() });
  assert.equal(failed.submitted, false);
  assert.equal(failed.reasonCode, 'INTERNAL_ERROR');
  assert.equal(submissions.length, 1);
  assert.ok(events.some((event) => event.event === 'AI_PAPER_SUBMIT_FAILED'));
  // The failure is recorded as ambiguous, and the reservation is explicitly kept.
  assert.ok(events.some((event) => event.reservationRetained === true));

  // Documented fail-closed behaviour: an uncertain execution is never retried as
  // a new trade. The budget check runs before the duplicate check, so with a
  // budget of one the replay is refused as BUDGET_EXHAUSTED — either way it is a
  // refusal and nothing is submitted.
  const replay = await sink.applyAnalysis({ outcome: outcome(), market: market() });
  assert.equal(replay.submitted, false);
  assert.equal(replay.reasonCode, SINK_REASON.BUDGET_EXHAUSTED);

  // …and the budget slot it consumed is not handed back: with budget = 1 a
  // *distinct* decision is refused too. Releasing the slot on failure would have
  // let this one through, which is exactly the retry-after-uncertainty the fix
  // forbids.
  const distinct = await sink.applyAnalysis({
    outcome: outcome({ generatedAt: NOW + 60000, bias: 'BEARISH' }),
    market: market(),
  });
  assert.equal(distinct.submitted, false);
  assert.equal(distinct.reasonCode, SINK_REASON.BUDGET_EXHAUSTED);
  assert.equal(submissions.length, 1);
  assert.equal(sink.stats().admittedInWindow, 1);

  // A new sink (a new process) starts with an empty in-memory window, so the
  // budget is available again immediately. That is the documented residual B6
  // limitation, pinned here so it cannot be mistaken for an exactly-once
  // guarantee across restarts.
  const afterRestart = createPaperDecisionSink({
    paperSession: session,
    enabled: true,
    maxDecisionsPerHour: 1,
    clock: () => NOW,
  });
  const retried = await afterRestart.applyAnalysis({ outcome: outcome(), market: market() });
  assert.equal(retried.reasonCode, 'INTERNAL_ERROR', 'a restart does not remember the failed decision');
});

test('R3-2: a rejected (risk-refused) submission still counts as admitted exactly once', async () => {
  const { session, submissions } = recordingSession(async () => ({
    approved: false,
    executed: false,
    reasonCode: 'KILL_SWITCH_ENGAGED',
  }));
  const sink = createPaperDecisionSink({ paperSession: session, enabled: true, clock: () => NOW });

  const first = await sink.applyAnalysis({ outcome: outcome(), market: market() });
  assert.equal(first.submitted, true, 'the sink forwards; the Risk Engine is the gate');
  assert.equal(first.riskOutcome.approved, false);

  const second = await sink.applyAnalysis({ outcome: outcome(), market: market() });
  assert.equal(second.reasonCode, SINK_REASON.DUPLICATE_DECISION);
  assert.equal(submissions.length, 1);
});

test('SINK: a session without submit() is a wiring error', () => {
  assert.throws(() => createPaperDecisionSink({ paperSession: {} }), ConfigError);
  assert.throws(() => createPaperDecisionSink({}), ConfigError);
  const { session } = recordingSession();
  assert.throws(() => createPaperDecisionSink({ paperSession: session, stalenessMs: -1 }), ConfigError);
});

// ─── End-to-end through the real PAPER session ───────────────────────────────

test('SINK → PAPER: an AI decision reaches the Risk Engine and fills virtually', async () => {
  const { session, cleanup } = await makeSession();
  try {
    const sink = createPaperDecisionSink({
      paperSession: session,
      enabled: true,
      clock: () => NOW + 1000,
      logger: quietLogger,
    });
    const snapshot = await marketAt(86000).getSnapshot('BTCUSDT');

    const result = await sink.applyAnalysis({
      outcome: outcome(),
      market: createMarketSnapshot({
        ...snapshot,
        timestamp: new Date(Date.now()).toISOString(),
        indicators: { atr: 320 },
      }),
    });

    assert.equal(result.submitted, true);
    assert.equal(result.riskOutcome.approved, true, result.riskOutcome.reasonCode);
    assert.equal(result.riskOutcome.executed, true, result.riskOutcome.reasonCode);
    assert.equal(result.riskOutcome.riskResult.estimatedQuantity > 0, true);

    const account = await session.getAccountState();
    assert.equal(account.positions.length, 1);
    assert.equal(account.positions[0].symbol, 'BTCUSDT');
  } finally {
    await cleanup();
  }
});

test('SINK → PAPER: the deterministic Risk Engine can still reject a model decision', async () => {
  // The configured kill switch is a deterministic gate: the AI may be confident,
  // the Risk Engine still refuses and nothing is filled.
  const session = await createTradingSession({
    mode: 'PAPER',
    paper: {
      riskConfig: { ...DEFAULT_RISK_LIMITS, killSwitchEnabled: true },
      feeModel: feeModel(),
      paths: {
        stateFile: '/tmp/sink-risk-state.json',
        journalFile: '/tmp/sink-risk-journal.jsonl',
        initialEquityUsd: 340,
      },
      logger: quietLogger,
    },
  });
  try {
    const sink = createPaperDecisionSink({ paperSession: session, enabled: true, clock: () => NOW + 1000 });
    const snapshot = await marketAt(86000).getSnapshot('BTCUSDT');
    const result = await sink.applyAnalysis({
      outcome: outcome({ confidence: 0.99 }),
      market: createMarketSnapshot({ ...snapshot, timestamp: new Date().toISOString() }),
    });

    assert.equal(result.submitted, true, 'the sink is not the gate; it forwards the proposal');
    assert.equal(result.riskOutcome.approved, false);
    assert.equal(result.riskOutcome.executed, false);
    assert.equal(result.riskOutcome.reasonCode, 'KILL_SWITCH_ENGAGED');
    const account = await session.getAccountState();
    assert.equal(account.positions.length, 0);
  } finally {
    await rm('/tmp/sink-risk-state.json', { force: true });
    await rm('/tmp/sink-risk-journal.jsonl', { force: true });
  }
});
