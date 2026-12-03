/**
 * Trader decision service — Stage B1.3 (provider seam + cost telemetry).
 *
 * The transport is a DOUBLE everywhere in this file: nothing is spawned, no
 * subscription quota is used, and no model is contacted. What is asserted is the
 * behaviour the seam owns — the request it builds, how it treats every kind of
 * answer (valid, invalid, hostile, oversized, missing), what it writes to the
 * journal, and the fact that it keeps no state between calls.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_MAX_CALLS_PER_HOUR,
  DEFAULT_MAX_CONTEXT_BYTES,
  DEFAULT_MAX_RESPONSE_BYTES,
  TRADER_DECISION_STATUS,
  buildTelemetryRecord,
  createTraderDecisionService,
  createTraderDecisionServiceFromConfig,
  estimateTokens,
} from '../src/ai/trader-decision-service.mjs';
import { DEFAULT_TRADER_CONTEXT_BYTES, buildTraderContext } from '../src/ai/trader-context.mjs';
import { CODEX_TRADER_DECISION_OUTPUT_SCHEMA } from '../src/ai/trader-contract.mjs';
import { createJournal, readJournal } from '../src/state/journal.mjs';
import { ConfigError } from '../src/config/config-error.mjs';
import { CODEX_KNOWN_MODELS, CODEX_ROUTINE_MODEL, loadTraderProviderConfig } from '../src/config/codex.mjs';
import { multiTimeframeSnapshot, topUniverse } from './fixtures/trader-context-snapshot.mjs';

const NOW = 1_767_225_600_000;
const MODEL = CODEX_ROUTINE_MODEL;

/** @type {string[]} */
const tempDirs = [];
after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

/** A monotonic fake clock: every read advances 7 ms. */
function fakeClock() {
  let current = NOW;
  return () => {
    current += 7;
    return current;
  };
}

/**
 * A transport double that records every request and answers with a canned body.
 *
 * @param {{ content?: string, ok?: boolean, reason?: string, usage?: object | null, durationMs?: number, throws?: boolean }} [answer]
 */
function transportDouble(answer = {}) {
  /** @type {object[]} */
  const requests = [];
  return {
    requests,
    transport: {
      async complete(request) {
        requests.push(request);
        if (answer.throws === true) throw new Error('transport exploded');
        if (answer.ok === false) return { ok: false, reason: answer.reason ?? 'TIMEOUT', detail: 'no answer' };
        return {
          ok: true,
          content: answer.content ?? '{}',
          usage: answer.usage === undefined ? null : answer.usage,
          durationMs: answer.durationMs ?? 1234,
        };
      },
    },
  };
}

/** An in-memory journal double recording every appended event. */
function memoryJournal() {
  /** @type {object[]} */
  const events = [];
  return {
    events,
    journal: {
      async record(event) {
        events.push(event);
      },
    },
    types: () => events.map((event) => event.eventType),
  };
}

const CONTEXT = buildTraderContext({ snapshots: topUniverse(), now: () => NOW });

/**
 * A valid ENTER_SHORT decision bound to CONTEXT's snapshot id.
 *
 * @param {object} [overrides]
 */
function decisionBody(overrides = {}) {
  return {
    schema_version: '1',
    snapshot_id: CONTEXT.snapshot_id,
    symbol: 'ETHUSDT',
    action: 'ENTER_SHORT',
    rationale: 'lower highs on 15m while the 240m trend rolls over',
    hypothesis: 'ETH loses 3200 and accelerates into the prior swing low',
    confidence: 0.61,
    entry_price: 3200,
    stop_loss: 3268,
    take_profit: 3064,
    leverage: 2,
    margin_mode: 'ISOLATED',
    position_size_request: { mode: 'RISK_PCT_OF_EQUITY', value: 1.5 },
    close_fraction: null,
    trade_plan: {
      breakeven: { enabled: true, trigger_r: 1, buffer_pct: 0.0005 },
      trailing: { enabled: true, activation_r: 1, distance_pct: 0.004 },
      partial_close: { enabled: true, trigger_r: 1.5, size_pct: 0.5 },
      max_hold_minutes: 180,
    },
    invalidation_conditions: [{ kind: 'PRICE_LEVEL_CROSS', direction: 'ABOVE', price: 3268 }],
    reevaluation_triggers: [{ kind: 'PRICE_MOVE_R', direction: 'ADVERSE', r_multiple: 0.8 }],
    ...overrides,
  };
}

test('TRADER SEAM: AI decisions are disabled by default and never call the provider', async () => {
  const { transport, requests } = transportDouble({ content: JSON.stringify(decisionBody()) });
  const journal = memoryJournal();
  const service = createTraderDecisionService({ transport, model: MODEL, journal: journal.journal, clock: fakeClock() });

  assert.equal(service.enabled(), false);

  const result = await service.decide({ context: CONTEXT });
  assert.equal(result.ok, false);
  assert.equal(result.status, TRADER_DECISION_STATUS.DISABLED);
  assert.equal(result.decision, null);
  assert.equal(requests.length, 0, 'a disabled service must not spend a call');
  assert.equal(journal.events.length, 0, 'a disabled service must not write cost records');
});

test('TRADER SEAM: a valid answer becomes a frozen, stamped decision with telemetry in the journal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trader-seam-'));
  tempDirs.push(dir);
  const journal = createJournal({ filePath: join(dir, 'journal.jsonl') });
  const { transport, requests } = transportDouble({
    content: JSON.stringify(decisionBody()),
    usage: { inputTokens: 4321, outputTokens: 210 },
  });

  const service = createTraderDecisionService({
    enabled: true,
    transport,
    model: MODEL,
    journal,
    clock: fakeClock(),
  });

  const result = await service.decide({ context: CONTEXT });

  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.equal(result.status, TRADER_DECISION_STATUS.OK);
  assert.equal(Object.isFrozen(result.decision), true);
  assert.equal(result.decision.action, 'ENTER_SHORT');
  assert.equal(result.decision.provider, 'codex');
  assert.equal(result.decision.model_id, MODEL);
  assert.equal(result.decision.snapshot_id, CONTEXT.snapshot_id);
  assert.match(result.decision.decision_id, /^dec_[a-f0-9]{16}$/);

  // The request the seam builds: one prompt, the projected schema, the model.
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, MODEL);
  assert.equal(requests[0].schema, CODEX_TRADER_DECISION_OUTPUT_SCHEMA);
  assert.ok(requests[0].prompt.includes('snapshot_id'));
  assert.ok(requests[0].prompt.includes(CONTEXT.snapshot_id));
  assert.ok(requests[0].prompt.includes('ENTER_LONG'), 'the system prompt states the vocabulary');

  // Telemetry: measured values, not estimates, because the CLI reported usage.
  assert.equal(result.telemetry.provider, 'codex');
  assert.equal(result.telemetry.model, MODEL);
  assert.equal(result.telemetry.schema_version, '1');
  assert.equal(result.telemetry.snapshot_id, CONTEXT.snapshot_id);
  assert.equal(result.telemetry.cost.input, 4321);
  assert.equal(result.telemetry.cost.output, 210);
  assert.equal(result.telemetry.cost.unit, 'tokens');
  assert.equal(result.telemetry.cost.estimated, false);
  assert.equal(result.telemetry.transport_duration_ms, 1234);
  assert.ok(result.telemetry.wall_time_ms >= 0);
  assert.ok(result.telemetry.context_bytes > 0);
  assert.ok(result.telemetry.prompt_bytes > result.telemetry.context_bytes);
  assert.equal(result.telemetry.decision_id, result.decision.decision_id);

  // The journal accepted the new event types and carries the record.
  const { events } = await readJournal(journal.filePath);
  const types = events.map((event) => event.eventType);
  assert.ok(types.includes('AI_DECISION_CALL'), 'every call is costed');
  assert.ok(types.includes('AI_DECISION_ACCEPTED'));

  const call = events.find((event) => event.eventType === 'AI_DECISION_CALL');
  assert.equal(call.metadata.model, MODEL);
  assert.equal(call.metadata.cost.input, 4321);
  assert.equal(call.metadata.cost.output, 210);
  assert.equal(call.metadata.schema_version, '1');
  assert.equal(call.metadata.snapshot_id, CONTEXT.snapshot_id);
  assert.ok(call.metadata.prompt_bytes > 0);
  assert.equal(call.metadata.status, 'OK');

  const accepted = events.find((event) => event.eventType === 'AI_DECISION_ACCEPTED');
  assert.equal(accepted.symbol, 'ETHUSDT');
  assert.equal(accepted.reason, 'ENTER_SHORT');
  assert.equal(accepted.metadata.decision_id, result.decision.decision_id);
});

test('TRADER SEAM: an invalid answer has no side effects, but the cost is still recorded', async () => {
  const journal = memoryJournal();
  const { transport } = transportDouble({ content: 'not json at all' });
  const service = createTraderDecisionService({
    enabled: true,
    transport,
    model: MODEL,
    journal: journal.journal,
    clock: fakeClock(),
  });

  const result = await service.decide({ context: CONTEXT });

  assert.equal(result.ok, false);
  assert.equal(result.status, TRADER_DECISION_STATUS.INVALID_JSON);
  assert.equal(result.decision, null, 'an invalid answer must never yield a decision');
  assert.ok(journal.types().includes('AI_DECISION_CALL'), 'the cost record is written anyway');
  assert.equal(journal.types().includes('AI_DECISION_ACCEPTED'), false, 'nothing was accepted');
  assert.ok(journal.types().includes('AI_DECISION_REJECTED'));

  const call = journal.events.find((event) => event.eventType === 'AI_DECISION_CALL');
  assert.equal(call.metadata.status, 'INVALID_JSON');
  assert.ok(call.metadata.cost.output > 0, 'the wasted output is still measured');
});

test('TRADER SEAM: hostile and malformed answers are refused', async () => {
  const cases = [
    { name: 'markdown fence', content: '```json\n' + JSON.stringify(decisionBody()) + '\n```', status: TRADER_DECISION_STATUS.INVALID_JSON },
    { name: 'array', content: '[]', status: TRADER_DECISION_STATUS.INVALID_JSON },
    { name: 'trailing content', content: JSON.stringify(decisionBody()) + ' and here is my reasoning', status: TRADER_DECISION_STATUS.INVALID_JSON },
    { name: 'empty', content: '', status: TRADER_DECISION_STATUS.INVALID_JSON },
    {
      name: 'unknown field',
      content: JSON.stringify(decisionBody({ quantity: 3 })),
      status: TRADER_DECISION_STATUS.CONTRACT_VIOLATION,
    },
    {
      name: 'prototype-shaped key',
      // Built as raw text on purpose: an object literal with `__proto__` sets
      // the prototype instead of producing an own key, so the JSON has to be
      // assembled by string manipulation to actually exercise the parser.
      content: JSON.stringify(decisionBody()).replace('{', '{"__proto__":{"polluted":true},'),
      status: TRADER_DECISION_STATUS.CONTRACT_VIOLATION,
    },
    {
      name: 'unknown action',
      content: JSON.stringify(decisionBody({ action: 'PYRAMID' })),
      status: TRADER_DECISION_STATUS.CONTRACT_VIOLATION,
    },
    {
      name: 'geometry lie',
      content: JSON.stringify(decisionBody({ stop_loss: 3100 })),
      status: TRADER_DECISION_STATUS.CONTRACT_VIOLATION,
    },
    {
      name: 'snapshot mismatch',
      content: JSON.stringify(decisionBody({ snapshot_id: 'snap_ffffffffffffffff_1767225600000' })),
      status: TRADER_DECISION_STATUS.SNAPSHOT_MISMATCH,
    },
  ];

  for (const testCase of cases) {
    const journal = memoryJournal();
    const { transport } = transportDouble({ content: testCase.content });
    const service = createTraderDecisionService({
      enabled: true,
      transport,
      model: MODEL,
      journal: journal.journal,
      clock: fakeClock(),
    });
    const result = await service.decide({ context: CONTEXT });
    assert.equal(result.ok, false, `${testCase.name} must be refused`);
    assert.equal(result.status, testCase.status, `${testCase.name}: expected ${testCase.status}, got ${result.status}`);
    assert.equal(result.decision, null, `${testCase.name} must not produce a decision`);
    assert.equal(journal.types().includes('AI_DECISION_ACCEPTED'), false, `${testCase.name} must not be accepted`);
    assert.ok(journal.types().includes('AI_DECISION_CALL'), `${testCase.name} must still be costed`);
  }
});

test('TRADER SEAM: an oversized response is refused before it is parsed', async () => {
  const journal = memoryJournal();
  const oversized = JSON.stringify(decisionBody({ rationale: 'x'.repeat(4096) }));
  const { transport } = transportDouble({ content: oversized });
  const service = createTraderDecisionService({
    enabled: true,
    transport,
    model: MODEL,
    journal: journal.journal,
    maxResponseBytes: 2048,
    clock: fakeClock(),
  });

  const result = await service.decide({ context: CONTEXT });
  assert.equal(result.status, TRADER_DECISION_STATUS.INVALID_JSON);
  assert.equal(result.decision, null);
  assert.ok(result.issues[0].includes('the cap is 2048'));
  assert.ok(journal.types().includes('AI_DECISION_CALL'));

  // The default cap is a real bound, not an unbounded pass-through.
  assert.ok(DEFAULT_MAX_RESPONSE_BYTES >= 8 * 1024);
});

test('TRADER SEAM: a provider failure is a non-decision with telemetry, never a default', async () => {
  for (const answer of [
    { ok: false, reason: 'EXIT_NONZERO' },
    { throws: true },
  ]) {
    const journal = memoryJournal();
    const { transport } = transportDouble(answer);
    const service = createTraderDecisionService({
      enabled: true,
      transport,
      model: MODEL,
      journal: journal.journal,
      clock: fakeClock(),
    });
    const result = await service.decide({ context: CONTEXT });
    assert.equal(result.status, TRADER_DECISION_STATUS.PROVIDER_ERROR);
    assert.equal(result.decision, null);
    assert.ok(result.telemetry !== null, 'a failed call is still costed');
    assert.equal(result.telemetry.cost.estimated, true, 'no usage was reported, so the cost is flagged as an estimate');
    assert.ok(journal.types().includes('AI_DECISION_CALL'));
  }
});

test('TRADER SEAM: an over-budget prompt is refused locally, without spending a call', async () => {
  const journal = memoryJournal();
  const { transport, requests } = transportDouble({ content: JSON.stringify(decisionBody()) });
  const service = createTraderDecisionService({
    enabled: true,
    transport,
    model: MODEL,
    journal: journal.journal,
    maxPromptBytes: 512,
    clock: fakeClock(),
  });

  const result = await service.decide({ context: CONTEXT });
  assert.equal(result.status, TRADER_DECISION_STATUS.PROMPT_TOO_LARGE);
  assert.equal(requests.length, 0, 'the provider must not be called for a refused prompt');
  assert.ok(journal.types().includes('AI_DECISION_CALL'), 'the refusal is costed (zero tokens)');
});

test('TRADER SEAM: calls are stateless — no transcript is carried between them', async () => {
  /** @type {object[]} */
  const requests = [];
  const firstContext = buildTraderContext({
    snapshots: [multiTimeframeSnapshot({ symbol: 'AAAUSDT', price: 12, turnover24hUsd: 9e9, fundingRate: 0.0001 })],
    now: () => NOW,
  });
  const secondContext = buildTraderContext({
    snapshots: [multiTimeframeSnapshot({ symbol: 'BBBUSDT', price: 34, turnover24hUsd: 8e9, fundingRate: 0.0002 })],
    now: () => NOW,
  });
  const service = createTraderDecisionService({
    enabled: true,
    model: MODEL,
    clock: fakeClock(),
    transport: {
      async complete(request) {
        requests.push(request);
        // Each answer is bound to the snapshot the request actually carried —
        // exactly what a well-behaved model does.
        const boundToFirst = request.prompt.includes(firstContext.snapshot_id);
        return {
          ok: true,
          content: JSON.stringify(
            boundToFirst
              ? decisionBody({ snapshot_id: firstContext.snapshot_id, symbol: 'AAAUSDT' })
              : decisionBody({ snapshot_id: secondContext.snapshot_id, symbol: 'BBBUSDT' }),
          ),
          usage: null,
        };
      },
    },
  });

  const first = await service.decide({ context: firstContext });
  const second = await service.decide({ context: secondContext });
  assert.equal(first.ok, true, JSON.stringify(first.issues));
  assert.equal(second.ok, true, JSON.stringify(second.issues));

  assert.equal(requests.length, 2);
  const [firstRequest, secondRequest] = requests;
  assert.ok(firstRequest.prompt.includes('AAAUSDT'));
  assert.equal(secondRequest.prompt.includes('AAAUSDT'), false, 'call N must not contain call N-1 context');
  assert.equal(secondRequest.prompt.includes(firstContext.snapshot_id), false, 'no prior snapshot id leaks forward');
  assert.equal(secondRequest.prompt.includes('ENTER_SHORT'), true, 'the instructions are stable; only the payload changes');
  // The same instructions, a different payload: that IS statelessness.
  const instructionsOf = (prompt) => prompt.slice(0, prompt.indexOf('{"snapshot":'));
  assert.equal(instructionsOf(firstRequest.prompt), instructionsOf(secondRequest.prompt));
  assert.notEqual(firstRequest.prompt, secondRequest.prompt);
});

test('TRADER SEAM: the second call in a row is bound to the second snapshot', async () => {
  const journal = memoryJournal();
  /** @type {object[]} */
  const requests = [];
  const secondContext = buildTraderContext({
    snapshots: [multiTimeframeSnapshot({ symbol: 'ETHUSDT', price: 3200, turnover24hUsd: 8e9 })],
    now: () => NOW,
  });
  const service = createTraderDecisionService({
    enabled: true,
    model: MODEL,
    journal: journal.journal,
    clock: fakeClock(),
    transport: {
      async complete(request) {
        requests.push(request);
        const context = requests.length === 1 ? CONTEXT : secondContext;
        return { ok: true, content: JSON.stringify(decisionBody({ snapshot_id: context.snapshot_id })), usage: null };
      },
    },
  });

  const first = await service.decide({ context: CONTEXT });
  const second = await service.decide({ context: secondContext });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true, JSON.stringify(second.issues));
  assert.notEqual(first.decision.decision_id, second.decision.decision_id, 'decision ids are unique per call');
  assert.equal(second.decision.snapshot_id, secondContext.snapshot_id);
});

test('TRADER SEAM: a journal failure never changes the decision', async () => {
  /** @type {object[]} */
  const warnings = [];
  const service = createTraderDecisionService({
    enabled: true,
    model: MODEL,
    clock: fakeClock(),
    transport: transportDouble({ content: JSON.stringify(decisionBody()) }).transport,
    journal: {
      async record() {
        throw new Error('disk full');
      },
    },
    logger: { info() {}, warn(event, fields) { warnings.push({ event, fields }); }, error() {}, debug() {} },
  });

  const result = await service.decide({ context: CONTEXT });
  assert.equal(result.ok, true, 'an audit sink must not be able to change a trading decision');
  assert.equal(warnings.length > 0, true, 'but the failure is reported, not swallowed silently');
});

test('TRADER SEAM: a malformed request is a programming error and throws', async () => {
  const service = createTraderDecisionService({
    enabled: true,
    model: MODEL,
    transport: transportDouble({ content: '{}' }).transport,
    clock: fakeClock(),
  });
  await assert.rejects(() => service.decide({}), /requires a request object carrying a context/);
  await assert.rejects(() => service.decide(null), /requires a request object/);
});

test('TRADER SEAM: construction refuses an unusable configuration', () => {
  const transport = transportDouble({}).transport;
  assert.throws(() => createTraderDecisionService({ model: MODEL }), /requires a transport/);
  assert.throws(() => createTraderDecisionService({ transport }, /model/), /requires a model id/);
  assert.throws(
    () => createTraderDecisionService({ transport, model: MODEL, enabled: 'yes' }),
    /enabled flag must be a boolean/,
  );
  assert.throws(() => createTraderDecisionService({ transport, model: MODEL, timeoutMs: 0 }), /timeoutMs/);
  assert.throws(() => createTraderDecisionService({ transport, model: MODEL, journal: {} }), /must expose record/);
  assert.throws(() => createTraderDecisionService({ transport, model: MODEL, maxResponseBytes: -1 }), ConfigError);
  assert.throws(() => createTraderDecisionService({ transport, model: MODEL, maxContextBytes: 0 }), /maxContextBytes/);
  assert.throws(() => createTraderDecisionService({ transport, model: MODEL, maxCallsPerHour: 2.5 }), /maxCallsPerHour/);
  assert.throws(() => createTraderDecisionServiceFromConfig({ transport }), /requires a loaded Trader config/);
  assert.throws(() => createTraderDecisionServiceFromConfig(null), /requires an options object/);
});

test('TRADER SEAM: telemetry falls back to a flagged estimate when usage is absent', () => {
  const record = buildTelemetryRecord({
    provider: 'codex',
    model: MODEL,
    promptVersion: 'trader-decision-v1',
    schemaVersion: '1',
    snapshotId: 'snap_x',
    contextBytes: 1000,
    promptBytes: 4000,
    wallTimeMs: 900,
    transportDurationMs: null,
    usage: null,
    promptText: 'a'.repeat(4000),
    responseText: 'b'.repeat(400),
    status: 'OK',
    decisionId: 'dec_1',
    issues: [],
  });
  assert.equal(record.cost.estimated, true);
  assert.equal(record.cost.input, 1000);
  assert.equal(record.cost.output, 100);
  assert.equal(record.cost.unit, 'tokens');
  assert.equal(record.cost.spent, true, 'a record built for a call is a spent call unless told otherwise');
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens(''), 0);

  // A locally refused attempt spent nothing, and the record must say so rather
  // than showing an estimated prompt cost that was never paid.
  const unpaid = buildTelemetryRecord({
    provider: 'codex',
    model: MODEL,
    promptVersion: 'trader-decision-v1',
    schemaVersion: '1',
    snapshotId: 'snap_x',
    contextBytes: 1000,
    promptBytes: 0,
    wallTimeMs: 3,
    transportDurationMs: null,
    usage: null,
    promptText: '',
    responseText: null,
    status: 'BUDGET_EXHAUSTED',
    decisionId: null,
    spent: false,
  });
  assert.equal(unpaid.cost.spent, false);
  assert.equal(unpaid.cost.input, 0);
  assert.equal(unpaid.cost.output, 0);

  const measured = buildTelemetryRecord({
    ...record,
    usage: { inputTokens: 10, outputTokens: 20 },
    issues: ['a', 'b', 'c', 'd', 'e', 'f'],
  });
  assert.equal(measured.cost.estimated, false);
  assert.equal(measured.cost.input, 10);
  assert.equal(measured.cost.output, 20);
  assert.equal(measured.issues.length, 5, 'the issue list is bounded');
});

test('TRADER SEAM: the trader layer has no path to execution, session or an exchange adapter', async () => {
  const modules = [
    'src/ai/indicators.mjs',
    'src/ai/trader-contract.mjs',
    'src/ai/trade-plan.mjs',
    'src/ai/trader-context.mjs',
    'src/ai/trader-prompt.mjs',
    'src/ai/trader-decision-service.mjs',
  ];
  const banned = ['execution/', 'session/', 'adapters/', 'testnet/', 'risk/', 'telegram/', 'reconciliation/'];
  for (const relative of modules) {
    const text = await readFile(join(process.cwd(), relative), 'utf8');
    const specifiers = [...text.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
    for (const specifier of specifiers) {
      for (const token of banned) {
        assert.equal(
          specifier.includes(token),
          false,
          `${relative} must not import ${specifier} — the trader layer cannot reach execution`,
        );
      }
    }
  }
});

test('TRADER SEAM: a decision about a symbol the context never carried is refused', async () => {
  // The answer echoes the right snapshot_id, so the only thing separating it
  // from a valid decision is the instrument: it was not in the context, so the
  // model had no data, no precision limits and no ranking for it.
  const journal = memoryJournal();
  const { transport, requests } = transportDouble({
    content: JSON.stringify(decisionBody({ symbol: 'NOTINCONTEXTUSDT' })),
  });
  const service = createTraderDecisionService({
    enabled: true,
    transport,
    model: MODEL,
    journal: journal.journal,
    clock: fakeClock(),
  });

  const result = await service.decide({ context: CONTEXT });

  assert.equal(requests.length, 1, 'the call was made, so it must be costed');
  assert.equal(result.ok, false);
  assert.equal(result.status, TRADER_DECISION_STATUS.SYMBOL_NOT_IN_CONTEXT);
  assert.equal(result.decision, null);
  assert.ok(result.issues[0].includes('NOTINCONTEXTUSDT'));
  assert.equal(journal.types().includes('AI_DECISION_ACCEPTED'), false, 'nothing may be accepted');
  assert.ok(journal.types().includes('AI_DECISION_CALL'), 'the wasted call is still costed');
  assert.equal(result.telemetry.cost.spent, true);

  // The rejection is attributed to the symbol the answer named, not to whichever
  // instrument happened to rank first in the context.
  const rejected = journal.events.find((event) => event.eventType === 'AI_DECISION_REJECTED');
  assert.equal(rejected.symbol, 'NOTINCONTEXTUSDT');
  assert.equal(rejected.reason, TRADER_DECISION_STATUS.SYMBOL_NOT_IN_CONTEXT);

  // A one-symbol context is the narrow case: naming anything but that symbol is
  // refused, naming it is accepted.
  const single = buildTraderContext({
    snapshots: [multiTimeframeSnapshot({ symbol: 'ETHUSDT', price: 3200, turnover24hUsd: 8e9 })],
    now: () => NOW,
  });
  const forSingleSymbol = (symbol) =>
    createTraderDecisionService({
      enabled: true,
      model: MODEL,
      clock: fakeClock(),
      transport: transportDouble({
        content: JSON.stringify(decisionBody({ symbol, snapshot_id: single.snapshot_id })),
      }).transport,
    });

  const foreign = await forSingleSymbol('BTCUSDT').decide({ context: single });
  assert.equal(foreign.status, TRADER_DECISION_STATUS.SYMBOL_NOT_IN_CONTEXT);
  const own = await forSingleSymbol('ETHUSDT').decide({ context: single });
  assert.equal(own.ok, true, JSON.stringify(own.issues));
  assert.equal(own.decision.symbol, 'ETHUSDT');
});

test('TRADER SEAM: the trader-layer call budget is enforced, not merely configured', async () => {
  let now = NOW;
  const clock = () => now;
  const journal = memoryJournal();
  const { transport, requests } = transportDouble({ content: JSON.stringify(decisionBody()) });
  const service = createTraderDecisionService({
    enabled: true,
    transport,
    model: MODEL,
    journal: journal.journal,
    clock,
    maxCallsPerHour: 2,
  });

  assert.equal(service.stats().remainingCalls, 2);
  assert.equal((await service.decide({ context: CONTEXT })).ok, true);
  now += 1000;
  assert.equal((await service.decide({ context: CONTEXT })).ok, true);
  now += 1000;
  assert.equal(service.stats().remainingCalls, 0);

  const refused = await service.decide({ context: CONTEXT });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, TRADER_DECISION_STATUS.BUDGET_EXHAUSTED);
  assert.equal(refused.decision, null);
  assert.equal(requests.length, 2, 'an exhausted budget must not reach the provider');
  assert.equal(refused.telemetry.cost.spent, false, 'a refused call spent nothing');
  assert.equal(refused.telemetry.cost.input, 0);
  assert.ok(journal.types().includes('AI_DECISION_REJECTED'));

  // The window rolls: an hour after the first call, one slot is free again.
  now = NOW + 60 * 60 * 1000 + 1;
  assert.equal(service.stats().remainingCalls, 1);
  const afterRollover = await service.decide({ context: CONTEXT });
  assert.equal(afterRollover.ok, true, JSON.stringify(afterRollover.issues));
  assert.equal(requests.length, 3);
});

test('TRADER SEAM: a locally refused attempt never consumes a budget slot', async () => {
  const service = createTraderDecisionService({
    enabled: true,
    transport: transportDouble({ content: JSON.stringify(decisionBody()) }).transport,
    model: MODEL,
    maxPromptBytes: 512,
    maxCallsPerHour: 1,
    clock: fakeClock(),
  });

  const refused = await service.decide({ context: CONTEXT });
  assert.equal(refused.status, TRADER_DECISION_STATUS.PROMPT_TOO_LARGE);
  assert.equal(refused.telemetry.cost.spent, false);
  assert.equal(refused.telemetry.cost.input, 0, 'no prompt was sent, so nothing was spent');
  assert.equal(service.stats().remainingCalls, 1, 'the slot is still there');
});

test('TRADER SEAM: an oversized context is refused locally, without spending a call', async () => {
  const journal = memoryJournal();
  const { transport, requests } = transportDouble({ content: JSON.stringify(decisionBody()) });
  const service = createTraderDecisionService({
    enabled: true,
    transport,
    model: MODEL,
    journal: journal.journal,
    maxContextBytes: 1024,
    clock: fakeClock(),
  });

  const result = await service.decide({ context: CONTEXT });
  assert.equal(result.status, TRADER_DECISION_STATUS.CONTEXT_TOO_LARGE);
  assert.equal(result.decision, null);
  assert.equal(requests.length, 0, 'the provider must not be called for a refused context');
  assert.equal(result.telemetry.cost.spent, false);
  assert.ok(journal.types().includes('AI_DECISION_CALL'), 'the refusal is still an audit fact');
});

test('TRADER SEAM: the deployment config is what the seam enforces', async () => {
  const { transport, requests } = transportDouble({ content: JSON.stringify(decisionBody()) });
  // One call per hour, from the same loader production uses. If the config were
  // parsed but unwired, the second call would go through.
  const config = loadTraderProviderConfig({
    AI_TRADER_ENABLED: 'true',
    AI_TRADER_MAX_CALLS_PER_HOUR: '1',
    AI_TRADER_CONTEXT_MAX_BYTES: '16384',
  });
  const service = createTraderDecisionServiceFromConfig({ config, transport, clock: fakeClock() });

  assert.equal(service.enabled(), true);
  assert.equal(service.stats().maxCallsPerHour, 1);
  assert.equal(service.stats().maxContextBytes, 16384);
  assert.equal((await service.decide({ context: CONTEXT })).ok, true);
  const refused = await service.decide({ context: CONTEXT });
  assert.equal(refused.status, TRADER_DECISION_STATUS.BUDGET_EXHAUSTED);
  assert.equal(requests.length, 1);

  const tight = createTraderDecisionServiceFromConfig({
    config: loadTraderProviderConfig({ AI_TRADER_ENABLED: 'true', AI_TRADER_CONTEXT_MAX_BYTES: '1024' }),
    transport: transportDouble({ content: JSON.stringify(decisionBody()) }).transport,
    clock: fakeClock(),
  });
  const tooLarge = await tight.decide({ context: CONTEXT });
  assert.equal(tooLarge.status, TRADER_DECISION_STATUS.CONTEXT_TOO_LARGE);

  // Without an opt-in the factory still builds a service that makes no calls.
  const disabled = createTraderDecisionServiceFromConfig({
    config: loadTraderProviderConfig({}),
    transport: transportDouble({ content: JSON.stringify(decisionBody()) }).transport,
    clock: fakeClock(),
  });
  assert.equal((await disabled.decide({ context: CONTEXT })).status, TRADER_DECISION_STATUS.DISABLED);
});

test('TRADER CONFIG: the trader provider is disabled by default and pinned to the reviewed catalog', () => {
  const defaults = loadTraderProviderConfig({});
  assert.equal(defaults.enabled, false, 'nothing is enabled by default');
  assert.equal(defaults.model, CODEX_ROUTINE_MODEL);
  assert.equal(defaults.contextMaxBytes, 16 * 1024);
  assert.equal(defaults.maxCallsPerHour, 6);
  assert.equal(defaults.command, 'codex');

  // The seam's defaults and the loader's defaults must agree: a service built
  // without explicit options must enforce the limits the deployment documents.
  assert.equal(DEFAULT_MAX_CALLS_PER_HOUR, defaults.maxCallsPerHour);
  assert.equal(DEFAULT_MAX_CONTEXT_BYTES, defaults.contextMaxBytes);
  assert.equal(DEFAULT_MAX_CONTEXT_BYTES, DEFAULT_TRADER_CONTEXT_BYTES);

  const enabled = loadTraderProviderConfig({
    AI_TRADER_ENABLED: 'true',
    AI_TRADER_MODEL: 'gpt-6.1-terra',
    AI_TRADER_CONTEXT_MAX_BYTES: '8192',
    AI_TRADER_MAX_CALLS_PER_HOUR: '3',
    AI_TRADER_TIMEOUT_MS: '45000',
  });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.model, 'gpt-6.1-terra');
  assert.equal(enabled.contextMaxBytes, 8192);
  assert.equal(enabled.maxCallsPerHour, 3);
  assert.equal(enabled.timeoutMs, 45000);

  const childEnv = loadTraderProviderConfig({ PATH: '/safe/bin', BYBIT_DEMO_API_KEY: 'must-not-leak' }).childEnv;
  assert.deepEqual(childEnv, { PATH: '/safe/bin' });

  assert.throws(() => loadTraderProviderConfig({ AI_TRADER_MODEL: 'gpt-9-imaginary' }), /reviewed models/);
  assert.throws(() => loadTraderProviderConfig({ AI_TRADER_ENABLED: 'sometimes' }), /AI_TRADER_ENABLED/);
  for (const model of CODEX_KNOWN_MODELS) {
    assert.equal(loadTraderProviderConfig({ AI_TRADER_MODEL: model }).model, model);
  }
});
