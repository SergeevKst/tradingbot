/**
 * Trader decision contract — Stage B1.1.
 *
 * What is asserted here is the boundary the model cannot cross: a closed
 * vocabulary, a pinned schema version, per-action requirements, price geometry,
 * and a stamped decision that carries no sizing authority. The model's answer is
 * text from an untrusted source, so every malformed, incomplete, hostile or
 * unknown-field answer must be REFUSED — never partially accepted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CODEX_TRADER_DECISION_OUTPUT_SCHEMA,
  TRADER_ACTION,
  TRADER_ACTIONS,
  TRADER_DECISION_FIELDS,
  TRADER_SCHEMA_VERSION,
  decisionMatchesSymbol,
  decisionSymbol,
  finalizeTraderDecision,
  parseTraderResponse,
  validateTraderDecision,
} from '../src/ai/trader-contract.mjs';

const SNAPSHOT_ID = 'snap_0123456789abcdef_1767225600000';

/**
 * A complete, valid ENTER_LONG decision. Tests derive from it so that each one
 * changes exactly the field under scrutiny.
 */
function entryDecision(overrides = {}) {
  return {
    schema_version: TRADER_SCHEMA_VERSION,
    snapshot_id: SNAPSHOT_ID,
    symbol: 'BTCUSDT',
    action: TRADER_ACTION.ENTER_LONG,
    rationale: '5m momentum up with 60m trend support',
    hypothesis: 'price holds above the 60m EMA and continues to the prior high',
    confidence: 0.68,
    entry_price: 86000,
    stop_loss: 85500,
    take_profit: 87200,
    leverage: 2,
    margin_mode: 'ISOLATED',
    position_size_request: { mode: 'RISK_PCT_OF_EQUITY', value: 1 },
    close_fraction: null,
    trade_plan: {
      breakeven: { enabled: true, trigger_r: 1, buffer_pct: 0.0005 },
      trailing: { enabled: true, activation_r: 1.5, distance_pct: 0.004 },
      partial_close: { enabled: true, trigger_r: 1, size_pct: 0.5 },
      max_hold_minutes: 240,
    },
    invalidation_conditions: [{ kind: 'PRICE_LEVEL_CROSS', direction: 'BELOW', price: 85500 }],
    reevaluation_triggers: [{ kind: 'HOLDING_TIME', minutes: 60 }],
    ...overrides,
  };
}

/** Minimal valid payload per action. */
function decisionFor(action) {
  const base = {
    schema_version: '1',
    snapshot_id: SNAPSHOT_ID,
    symbol: 'ETHUSDT',
    action,
    rationale: 'contract coverage',
    hypothesis: 'each action has one canonical valid shape',
    confidence: 0.5,
    entry_price: null,
    stop_loss: null,
    take_profit: null,
    leverage: null,
    margin_mode: null,
    position_size_request: null,
    close_fraction: null,
    trade_plan: null,
    invalidation_conditions: [],
    reevaluation_triggers: [],
  };
  if (action === TRADER_ACTION.ENTER_LONG) {
    return entryDecision({
      symbol: 'ETHUSDT',
      entry_price: 3200,
      stop_loss: 3150,
      take_profit: 3320,
    });
  }
  if (action === TRADER_ACTION.ENTER_SHORT) {
    return entryDecision({
      symbol: 'ETHUSDT',
      action,
      entry_price: 3200,
      stop_loss: 3260,
      take_profit: 3080,
    });
  }
  if (action === TRADER_ACTION.UPDATE_SL) return { ...base, stop_loss: 3190 };
  if (action === TRADER_ACTION.UPDATE_TP) return { ...base, take_profit: 3400 };
  if (action === TRADER_ACTION.PARTIAL_CLOSE) return { ...base, close_fraction: 0.5 };
  return base;
}

/** @param {object} decision */
function issuesOf(decision, options) {
  const result = validateTraderDecision(decision, options);
  assert.equal(result.valid, false, 'expected the decision to be rejected');
  return result.issues;
}

test('TRADER CONTRACT: every action in the vocabulary validates', () => {
  for (const action of TRADER_ACTIONS) {
    const result = validateTraderDecision(decisionFor(action));
    assert.equal(result.valid, true, `${action} should validate: ${JSON.stringify(result.issues ?? [])}`);
    assert.equal(result.value.action, action);
  }
});

test('TRADER CONTRACT: the vocabulary is exactly the eight documented actions', () => {
  assert.deepEqual(
    [...TRADER_ACTIONS],
    ['ENTER_LONG', 'ENTER_SHORT', 'NO_TRADE', 'HOLD', 'UPDATE_SL', 'UPDATE_TP', 'PARTIAL_CLOSE', 'CLOSE'],
  );
});

test('TRADER CONTRACT: an unknown action is rejected', () => {
  const issues = issuesOf(entryDecision({ action: 'SCALE_IN' }));
  assert.ok(issues.some((issue) => issue.includes('decision.action must be one of')));
});

test('TRADER CONTRACT: an unknown top-level field is rejected', () => {
  const issues = issuesOf(entryDecision({ quantity: 0.5 }));
  assert.ok(issues.some((issue) => issue.includes('decision.quantity is not part of the trader decision contract')));
});

test('TRADER CONTRACT: an unknown nested field is rejected at every depth', () => {
  const plan = validateTraderDecision(
    entryDecision({
      trade_plan: {
        breakeven: { enabled: true, trigger_r: 1, buffer_pct: 0.0005, move_to: 'entry' },
        trailing: { enabled: false, activation_r: null, distance_pct: null },
        partial_close: { enabled: false, trigger_r: null, size_pct: null },
        max_hold_minutes: 60,
      },
    }),
  );
  assert.equal(plan.valid, false);
  assert.ok(plan.issues.some((issue) => issue.includes('move_to')));

  const size = validateTraderDecision(
    entryDecision({ position_size_request: { mode: 'RISK_PCT_OF_EQUITY', value: 1, notional: 100 } }),
  );
  assert.equal(size.valid, false);
  assert.ok(size.issues.some((issue) => issue.includes('decision.position_size_request.notional')));

  const condition = validateTraderDecision(
    entryDecision({ reevaluation_triggers: [{ kind: 'HOLDING_TIME', minutes: 5, action: 'CLOSE' }] }),
  );
  assert.equal(condition.valid, false);
  assert.ok(condition.issues.some((issue) => issue.includes('reevaluation_triggers[0].action')));
});

test('TRADER CONTRACT: a missing field is rejected (no partial decision escapes)', () => {
  const decision = entryDecision();
  delete decision.hypothesis;
  const issues = issuesOf(decision);
  assert.ok(issues.some((issue) => issue.includes('decision.hypothesis is required')));
  assert.equal(validateTraderDecision(decision).value, undefined);
});

test('TRADER CONTRACT: the schema version is pinned, not migrated', () => {
  assert.ok(issuesOf(entryDecision({ schema_version: '2' })).some((issue) => issue.includes('schema_version must be exactly')));
  assert.ok(issuesOf(entryDecision({ schema_version: 1 })).some((issue) => issue.includes('schema_version must be exactly')));
  const decision = entryDecision();
  delete decision.schema_version;
  assert.equal(validateTraderDecision(decision).valid, false);
});

test('TRADER CONTRACT: price geometry is enforced for both sides', () => {
  const longStopAbove = issuesOf(entryDecision({ stop_loss: 86100 }));
  assert.ok(longStopAbove.some((issue) => issue.includes('ENTER_LONG requires stop_loss')));

  const longTargetBelow = issuesOf(entryDecision({ take_profit: 85000 }));
  assert.ok(longTargetBelow.some((issue) => issue.includes('ENTER_LONG requires take_profit')));

  const short = decisionFor(TRADER_ACTION.ENTER_SHORT);
  const shortStopBelow = issuesOf({ ...short, stop_loss: 3100 });
  assert.ok(shortStopBelow.some((issue) => issue.includes('ENTER_SHORT requires stop_loss')));

  const shortTargetAbove = issuesOf({ ...short, take_profit: 3400 });
  assert.ok(shortTargetAbove.some((issue) => issue.includes('ENTER_SHORT requires take_profit')));
});

test('TRADER CONTRACT: an entry must carry an isolated margin mode and a size request', () => {
  assert.ok(
    issuesOf(entryDecision({ margin_mode: 'CROSS' })).some((issue) => issue.includes('margin_mode must be ISOLATED')),
  );
  assert.ok(
    issuesOf(entryDecision({ margin_mode: null })).some((issue) => issue.includes('decision.margin_mode is required')),
  );
  assert.ok(
    issuesOf(entryDecision({ position_size_request: null })).some((issue) =>
      issue.includes('decision.position_size_request is required'),
    ),
  );
  assert.ok(
    issuesOf(entryDecision({ leverage: 0 })).some((issue) => issue.includes('decision.leverage must be an integer')),
  );
  assert.ok(
    issuesOf(entryDecision({ leverage: 1000 })).some((issue) => issue.includes('decision.leverage must be an integer')),
  );
});

test('TRADER CONTRACT: an entry must state invalidation and re-evaluation conditions', () => {
  assert.ok(
    issuesOf(entryDecision({ invalidation_conditions: [] })).some((issue) =>
      issue.includes('at least one condition for an entry'),
    ),
  );
  assert.ok(
    issuesOf(entryDecision({ reevaluation_triggers: [] })).some((issue) =>
      issue.includes('at least one trigger for an entry'),
    ),
  );
});

test('TRADER CONTRACT: a non-entry action must not smuggle order-shaped numbers', () => {
  const noTradeWithEntry = issuesOf({ ...decisionFor(TRADER_ACTION.NO_TRADE), entry_price: 86000 });
  assert.ok(noTradeWithEntry.some((issue) => issue.includes('must be null for NO_TRADE')));

  const holdWithPlan = issuesOf({
    ...decisionFor(TRADER_ACTION.HOLD),
    trade_plan: entryDecision().trade_plan,
  });
  assert.ok(holdWithPlan.some((issue) => issue.includes('must not carry a trade_plan')));

  const updateSlWithEntry = issuesOf({ ...decisionFor(TRADER_ACTION.UPDATE_SL), entry_price: 3200 });
  assert.ok(updateSlWithEntry.some((issue) => issue.includes('decision.entry_price must be null for UPDATE_SL')));

  assert.equal(
    issuesOf({ ...decisionFor(TRADER_ACTION.UPDATE_SL), stop_loss: null }).some((issue) =>
      issue.includes('decision.stop_loss is required for UPDATE_SL'),
    ),
    true,
  );
});

test('TRADER CONTRACT: the trade plan rejects a degenerate or malformed rule', () => {
  const zeroTrigger = issuesOf(
    entryDecision({
      trade_plan: {
        breakeven: { enabled: true, trigger_r: 0, buffer_pct: 0 },
        trailing: { enabled: false, activation_r: null, distance_pct: null },
        partial_close: { enabled: false, trigger_r: null, size_pct: null },
        max_hold_minutes: 60,
      },
    }),
  );
  assert.ok(zeroTrigger.some((issue) => issue.includes('must be > 0 when breakeven.enabled is true')));

  const fullPartial = issuesOf(
    entryDecision({
      trade_plan: {
        breakeven: { enabled: false, trigger_r: null, buffer_pct: null },
        trailing: { enabled: false, activation_r: null, distance_pct: null },
        partial_close: { enabled: true, trigger_r: 1, size_pct: 1 },
        max_hold_minutes: 60,
      },
    }),
  );
  assert.ok(fullPartial.some((issue) => issue.includes('size_pct must be < 1')));

  const noMaxHold = issuesOf(
    entryDecision({
      trade_plan: {
        breakeven: { enabled: false, trigger_r: null, buffer_pct: null },
        trailing: { enabled: false, activation_r: null, distance_pct: null },
        partial_close: { enabled: false, trigger_r: null, size_pct: null },
      },
    }),
  );
  assert.ok(noMaxHold.some((issue) => issue.includes('decision.trade_plan.max_hold_minutes')));
});

test('TRADER CONTRACT: an unknown condition kind or indicator is rejected', () => {
  assert.ok(
    issuesOf(entryDecision({ invalidation_conditions: [{ kind: 'MOON_PHASE' }] })).some((issue) =>
      issue.includes('kind must be one of'),
    ),
  );
  assert.ok(
    issuesOf(
      entryDecision({
        reevaluation_triggers: [{ kind: 'INDICATOR_THRESHOLD', indicator: 'MACD', operator: 'ABOVE', value: 1 }],
      }),
    ).some((issue) => issue.includes('indicator must be one of')),
  );
  assert.ok(
    issuesOf(entryDecision({ reevaluation_triggers: [{ kind: 'PRICE_MOVE_R', direction: 'SIDEWAYS', r_multiple: 1 }] })).some(
      (issue) => issue.includes('direction must be ADVERSE or FAVOURABLE'),
    ),
  );
});

test('TRADER CONTRACT: the snapshot binding is checked against the context that was sent', () => {
  const mismatched = validateTraderDecision(entryDecision(), { expectedSnapshotId: 'snap_other_1' });
  assert.equal(mismatched.valid, false);
  assert.ok(mismatched.issues.some((issue) => issue.includes('does not match the snapshot that was sent')));

  const matching = validateTraderDecision(entryDecision(), { expectedSnapshotId: SNAPSHOT_ID });
  assert.equal(matching.valid, true);
});

test('TRADER CONTRACT: the model response is parsed strictly', () => {
  assert.equal(parseTraderResponse('{"a":1}').ok, true);
  assert.equal(parseTraderResponse({ a: 1 }).ok, true);

  // Structured-output slack the analysis path also refuses.
  assert.equal(parseTraderResponse('```json\n{"a":1}\n```').ok, false);
  assert.equal(parseTraderResponse('{"a":1} trailing').ok, false);
  assert.equal(parseTraderResponse('{"a":1,"a":2}').ok, false);
  assert.equal(parseTraderResponse('[1,2,3]').ok, false);
  assert.equal(parseTraderResponse('').ok, false);
  assert.equal(parseTraderResponse(null).ok, false);
  assert.equal(parseTraderResponse('\uFEFF{"a":1}').ok, false);

  const oversized = parseTraderResponse('{"padding":"' + 'x'.repeat(200) + '"}', { maxBytes: 50 });
  assert.equal(oversized.ok, false);
  assert.ok(oversized.issues.some((issue) => issue.includes('strict JSON')));
});

test('TRADER CONTRACT: a finalized decision is frozen, stamped and carries no sizing authority', () => {
  const validated = validateTraderDecision(entryDecision());
  assert.equal(validated.valid, true);

  const decision = finalizeTraderDecision(validated.value, {
    decisionId: 'dec_1',
    provider: 'codex',
    modelId: 'gpt-6.1-sol',
    receivedAt: 1_767_225_600_000,
    expectedSnapshotId: SNAPSHOT_ID,
  });

  assert.equal(Object.isFrozen(decision), true);
  assert.equal(decision.schema_version, TRADER_SCHEMA_VERSION);
  assert.equal(decision.decision_id, 'dec_1');
  assert.equal(decision.provider, 'codex');
  assert.equal(decision.model_id, 'gpt-6.1-sol');
  assert.equal(decision.received_at, 1_767_225_600_000);
  assert.equal(decision.action, 'ENTER_LONG');
  assert.equal(decision.symbol, 'BTCUSDT');
  // The trader PROPOSES; it can never state a quantity or an order id.
  assert.equal('quantity' in decision, false);
  assert.equal('order_id' in decision, false);
  assert.equal(decision.position_size_request.mode, 'RISK_PCT_OF_EQUITY');
});

test('TRADER CONTRACT: finalizing refuses a snapshot binding it did not expect', () => {
  const validated = validateTraderDecision(entryDecision());
  assert.equal(validated.valid, true);
  assert.throws(
    () =>
      finalizeTraderDecision(validated.value, {
        decisionId: 'dec_2',
        provider: 'codex',
        modelId: 'gpt-6.1-sol',
        receivedAt: 1,
        expectedSnapshotId: 'snap_someone_else',
      }),
    (error) => error.name === 'ValidationError' || /snapshot_id does not match/.test(error.message),
  );
  assert.throws(
    () => finalizeTraderDecision(validated.value, { decisionId: '', provider: 'codex', modelId: 'm', receivedAt: 1 }),
    /requires a non-empty decisionId/,
  );
});

test('TRADER CONTRACT: the Codex output projection requires every property', () => {
  // `codex exec --output-schema` refuses a schema whose `required` is not the
  // full property set; the local validator stays authoritative either way.
  assert.deepEqual(
    [...CODEX_TRADER_DECISION_OUTPUT_SCHEMA.required].sort(),
    Object.keys(CODEX_TRADER_DECISION_OUTPUT_SCHEMA.properties).sort(),
  );
  assert.deepEqual(
    [...CODEX_TRADER_DECISION_OUTPUT_SCHEMA.required].sort(),
    [...TRADER_DECISION_FIELDS].sort(),
  );
  assert.equal(CODEX_TRADER_DECISION_OUTPUT_SCHEMA.additionalProperties, false);
  assert.deepEqual(CODEX_TRADER_DECISION_OUTPUT_SCHEMA.properties.schema_version.enum, [TRADER_SCHEMA_VERSION]);
  const conditionSchema = CODEX_TRADER_DECISION_OUTPUT_SCHEMA.properties.invalidation_conditions.items;
  assert.equal(conditionSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(conditionSchema.properties).sort(), [...conditionSchema.required].sort());
  assert.equal('oneOf' in conditionSchema, false);
});

test('TRADER CONTRACT: a symbol must be an instrument id, not free text', () => {
  assert.ok(issuesOf(entryDecision({ symbol: 'btc usdt; drop' })).some((issue) => issue.includes('upper-case instrument id')));
  assert.equal(validateTraderDecision(entryDecision({ symbol: 'btcusdt' })).valid, true);
});

test('TRADER CONTRACT: the symbol guard binds an answer to the symbols that were sent', () => {
  for (const decision of [{ symbol: 'BTCUSDT' }, { symbol: ' btcusdt ' }]) {
    assert.equal(decisionSymbol(decision), 'BTCUSDT', 'the symbol is normalized the way the context normalizes it');
    assert.equal(decisionMatchesSymbol(decision, 'BTCUSDT'), true);
    assert.equal(decisionMatchesSymbol(decision, ['ETHUSDT', 'BTCUSDT']), true);
    assert.equal(decisionMatchesSymbol(decision, ['ETHUSDT']), false);
  }

  assert.equal(decisionMatchesSymbol({ symbol: 'NOTINCONTEXTUSDT' }, ['BTCUSDT', 'ETHUSDT']), false);
  assert.equal(decisionMatchesSymbol({ symbol: 'BTCUSDT' }, []), false, 'an empty context accepts nothing');
  assert.equal(decisionMatchesSymbol({ symbol: 'BTCUSDT' }, undefined), false);
  assert.equal(decisionMatchesSymbol(null, 'BTCUSDT'), false);
  assert.equal(decisionMatchesSymbol({ symbol: 7 }, 'BTCUSDT'), false);
  assert.equal(decisionMatchesSymbol({}, 'BTCUSDT'), false);
  assert.equal(decisionSymbol({}), null);
  assert.equal(decisionSymbol('BTCUSDT'), null);
});
