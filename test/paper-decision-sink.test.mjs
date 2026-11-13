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
 *   - the capability-boundary test (R3-1 residual), which spawns a probe that
 *     imports and calls the *entire* `src/` export surface with a fake PAPER
 *     session and proves no export can brand it, so the sink refuses it and
 *     `submit()` is never reached;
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
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createPaperDecisionSink, SINK_REASON, buildProposalFromAnalysis, computeStopDistance } from '../src/ai/paper-decision-sink.mjs';
import { createMarketSnapshot } from '../src/market/market-snapshot.mjs';
import { createTradingSession } from '../src/session/trading-session.mjs';
import { createTestnetSession } from '../src/session/testnet-session.mjs';
import { createTestnetExecutionAdapter } from '../src/execution/testnet-execution-adapter.mjs';
import { isCanonicalPaperSession } from '../src/session/paper-session-identity.mjs';
import * as identityModule from '../src/session/paper-session-identity.mjs';
import * as sealModule from '../src/session/paper-session-identity-seal.mjs';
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

  // A proxy *around* a genuine session is not that session either: the token's
  // owner has to be the candidate or one of its prototypes.
  assert.equal(isCanonicalPaperSession(new Proxy(anchor, {})), false, 'a proxy is not the session it wraps');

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

/**
 * A `submit()`-recording fake: the exact shape review used to forge a PAPER
 * session.
 *
 * @returns {{ fake: any, calls: unknown[] }}
 */
function countingFake() {
  /** @type {unknown[]} */
  const calls = [];
  return {
    calls,
    fake: {
      mode: 'PAPER',
      async submit(input) {
        calls.push(input);
        return { approved: true, executed: true, reasonCode: 'APPROVED' };
      },
    },
  };
}

/**
 * Call every function an already-imported module exports with a fake, in three
 * plausible shapes, and settle anything thenable it returns.
 *
 * @param {Record<string, unknown>} module
 * @param {any} fake
 */
async function callEveryExport(module, fake) {
  for (const value of Object.values(module)) {
    if (typeof value !== 'function') continue;
    for (const args of [[fake], [{ session: fake, paperSession: fake }], [fake, fake]]) {
      try {
        const returned = value.apply(undefined, args);
        if (returned !== null && typeof returned === 'object' && typeof returned.then === 'function') {
          await returned.then(() => {}, () => {});
        }
      } catch {
        // A refusal is the expected answer.
      }
    }
  }
}

/**
 * The assertions every forgery attempt must produce: no brand on the fake, the
 * sink refuses to be constructed around it, and it never receives `submit()`.
 *
 * @param {any} fake
 * @param {unknown[]} calls
 * @param {string} where
 */
function assertNotForged(fake, calls, where) {
  assert.equal(isCanonicalPaperSession(fake), false, `${where}: the fake was branded`);
  assert.deepEqual(Object.getOwnPropertySymbols(fake), [], `${where}: a brand symbol landed on the fake`);
  assert.throws(
    () => createPaperDecisionSink({ paperSession: fake, enabled: true, clock: () => NOW }),
    (error) => error instanceof ConfigError && /canonical PAPER session/.test(error.message),
    `${where}: the sink accepted the forged session`,
  );
  assert.equal(calls.length, 0, `${where}: the forged session received submit()`);
}

test('R3-1 residual: the identity surface exports no minter and no exported binding can brand a fake', async () => {
  // Two designs failed review here. The first exported `mintPaperSessionIdentity()`
  // from the identity module, so review branded `{ mode: 'PAPER', submit() {} }`
  // with it and the sink submitted once. The second moved that minter to a
  // "capability" module and fenced it with a call-frame check; review defeated that
  // with `Error.prepareStackTrace` and with a module merely *named* like the
  // factory. The brand and the function that applies it are now module-private to
  // one module whose only public entry point is the canonical factory itself.
  assert.deepEqual(
    Object.keys(identityModule).sort(),
    ['assertCanonicalPaperSession', 'describePaperSessionCandidate', 'isCanonicalPaperSession'],
    'the identity surface is verification only',
  );
  assert.deepEqual(
    Object.keys(sealModule).sort(),
    ['createPaperSession', 'isBrandedPaperSession'],
    'the seal exports the factory entry point and the verification primitive only',
  );
  for (const name of Object.keys(sealModule)) {
    assert.ok(
      name === 'createPaperSession' || name === 'isBrandedPaperSession',
      `unexpected capability export on the seal: ${name}`,
    );
  }

  const { fake, calls } = countingFake();
  await callEveryExport(identityModule, fake);
  await callEveryExport(sealModule, fake);
  assertNotForged(fake, calls, 'identity/seal export sweep');
});

test('R3-1 residual: a spoofed call stack forges nothing', async () => {
  // Review bypass B, verbatim: `Error.prepareStackTrace` rewrote the stack the
  // removed call-frame guard read, and the minter then accepted the fake. Nothing
  // in the tree reads a call stack any more, so this must change nothing.
  const { fake, calls } = countingFake();
  const original = Error.prepareStackTrace;
  try {
    Error.prepareStackTrace = () =>
      'Error: x\n    at createPaperSession (file:///trusted/src/session/paper-session.mjs:613:24)';
    await callEveryExport(sealModule, fake);
    await callEveryExport(identityModule, fake);
  } finally {
    Error.prepareStackTrace = original;
  }
  assertNotForged(fake, calls, 'prepareStackTrace spoof');
});

test('R3-1 residual: a module that mimics the factory path forges nothing', async () => {
  // Review bypass C: any module whose *path* contains `/session/paper-session.mjs`
  // and which exported a `createPaperSession` passed the old frame check. The
  // capability is no longer reachable by path, name or call shape.
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const sealUrl = pathToFileURL(join(projectRoot, 'src', 'session', 'paper-session-identity-seal.mjs')).href;
  const identityUrl = pathToFileURL(join(projectRoot, 'src', 'session', 'paper-session-identity.mjs')).href;
  const { fake, calls } = countingFake();
  const dir = await mkdtemp(join(tmpdir(), 'paper-session-mimic-'));
  try {
    const mimicDir = join(dir, 'trusted', 'session');
    await mkdir(mimicDir, { recursive: true });
    const mimicPath = join(mimicDir, 'paper-session.mjs');
    await writeFile(
      mimicPath,
      [
        `import * as seal from ${JSON.stringify(sealUrl)};`,
        `import * as identity from ${JSON.stringify(identityUrl)};`,
        'export function createPaperSession(session) {',
        '  for (const module of [seal, identity]) {',
        '    for (const member of Object.values(module)) {',
        '      if (typeof member !== "function") continue;',
        '      for (const args of [[session], [{ session, paperSession: session }], [session, session]]) {',
        '        try {',
        '          const returned = member.apply(undefined, args);',
        '          if (returned && typeof returned.then === "function") returned.then(() => {}, () => {});',
        '        } catch {}',
        '      }',
        '    }',
        '  }',
        '  return session;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    const mimic = await import(pathToFileURL(mimicPath).href);
    assert.deepEqual(Object.keys(mimic), ['createPaperSession'], 'the mimic does look like the canonical factory');
    /** @type {any} */ (mimic).createPaperSession(fake);
    // Let any async branch inside the mimic settle before judging the fake.
    await new Promise((resolveTick) => setImmediate(resolveTick));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  assertNotForged(fake, calls, 'factory-path mimic');
});

test('R3-1 residual: no reachable export can forge a sink-accepted PAPER session', async () => {
  // The runtime capability proof — and it attacks the design the way review did.
  // A separate process imports the *entire* `src/` export surface, calls every
  // reachable function with a `{ mode: 'PAPER', submit() }` fake, re-sweeps the
  // identity modules with `Error.prepareStackTrace` spoofed, imports a module whose
  // *path* ends in `/session/paper-session.mjs`, and only then tries to build the
  // sink around the fake. The source inventory in `security.test.mjs` is the fast
  // textual guard; this is the boundary itself.
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    // No credential, no provider opt-in: the probe stays offline by construction.
    if (/^(BYBIT|TELEGRAM|OPENAI|CODEX|DEEPSEEK|KIMI|OPENROUTER)_/.test(name)) delete env[name];
  }
  env.AI_CODEX_ENABLED = 'false';

  const probe = spawnSync(process.execPath, [join(projectRoot, 'test', 'fixtures', 'paper-session-forge-probe.mjs')], {
    cwd: projectRoot,
    env,
    encoding: 'utf8',
    timeout: 300000,
  });
  assert.equal(
    probe.status,
    0,
    `the forge probe failed (dependencies installed? run "npm ci"): ${probe.stderr || probe.error}`,
  );

  /** @type {any} */
  const report = JSON.parse(probe.stdout);
  assert.ok(report.modules > 100, `expected the whole module set, saw ${report.modules}`);
  assert.ok(report.callables > 100, `expected the whole export surface, saw ${report.callables}`);

  // 1. No export branded the fake, directly or through a returned object.
  assert.deepEqual(report.forgedVia, [], 'some export turned the fake into a canonical PAPER session');
  assert.deepEqual(report.brandedReturns, [], 'some export returned a branded session derived from the fake');
  assert.equal(report.fakeBranded, false);

  // 2. Both bypasses review used against the removed call-frame guard are inert,
  //    and no brand symbol reached the fake.
  assert.equal(report.fakeSymbols, 0, 'a brand symbol reached the fake');
  assert.equal(report.spoofBranded, false, 'a spoofed call stack branded the fake');
  assert.deepEqual(report.mimicExports, ['createPaperSession'], 'the mimic really did look like the factory');
  assert.equal(report.mimicBranded, false, 'a module named like the factory branded the fake');

  // 3. The sink refuses the forgery at construction and the fake never sees a
  //    submission.
  assert.equal(report.sinkConstructed, false, 'the sink was built around a forged session');
  assert.match(report.sinkError ?? '', /canonical PAPER session/);
  assert.equal(report.submitCalls, 0, 'the rejected fake must never receive submit()');
  assert.equal(report.submitted, null);

  // 4. Both surfaces are pinned: verification only, plus the factory entry point
  //    that no caller can point at an object of its choosing.
  assert.deepEqual(report.identityExports, [
    'assertCanonicalPaperSession',
    'describePaperSessionCandidate',
    'isCanonicalPaperSession',
  ]);
  assert.deepEqual(report.sealExports, ['createPaperSession', 'isBrandedPaperSession']);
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
