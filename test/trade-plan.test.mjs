/**
 * Trade-plan evaluators — Stage B1.1, deterministic half.
 *
 * These are the functions the engine will run BETWEEN model calls, so they must
 * be exact and pure: break-even after commissions, trailing activation, partial
 * close, the time stop, and the invalidation/re-evaluation triggers. Every
 * assertion here is arithmetic on a fixed input, plus a purity check that the
 * evaluator never mutates the state it was given.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  REEVALUATE_SOURCE,
  TRADE_PLAN_EVENT,
  breakevenTriggerPrice,
  conditionFired,
  displacementInR,
  evaluateBreakeven,
  evaluateConditions,
  evaluateMaxHold,
  evaluatePartialClose,
  evaluateTradePlan,
  evaluateTrailing,
  feeAwareBreakevenPrice,
  initialRisk,
  netPnlAfterFees,
  trailingStopPrice,
} from '../src/ai/trade-plan.mjs';

const FEES = Object.freeze({ entryRate: 0.001, exitRate: 0.001 });
const NOW = 1_767_225_600_000;

/**
 * An open LONG: entry 100, initial stop 99 (1R = 1), target 104.
 *
 * @param {object} [overrides]
 */
function longState(overrides = {}) {
  return {
    side: 'LONG',
    entryPrice: 100,
    initialStopLoss: 99,
    stopLoss: 99,
    takeProfit: 104,
    currentPrice: 100,
    openedAt: NOW,
    breakevenApplied: false,
    trailingActive: false,
    partialClosed: false,
    fundingRate: 0.0001,
    indicators: { RSI_14: 55, ATR_PCT: 1.2, EMA_TREND: 0.3 },
    ...overrides,
  };
}

/**
 * @param {object} [overrides]
 */
function shortState(overrides = {}) {
  return {
    side: 'SHORT',
    entryPrice: 100,
    initialStopLoss: 101,
    stopLoss: 101,
    takeProfit: 96,
    currentPrice: 100,
    openedAt: NOW,
    breakevenApplied: false,
    trailingActive: false,
    partialClosed: false,
    fundingRate: -0.0001,
    indicators: { RSI_14: 45, ATR_PCT: 1.2, EMA_TREND: -0.3 },
    ...overrides,
  };
}

const PLAN = Object.freeze({
  breakeven: { enabled: true, trigger_r: 1, buffer_pct: 0 },
  trailing: { enabled: true, activation_r: 1, distance_pct: 0.01 },
  partial_close: { enabled: true, trigger_r: 2, size_pct: 0.5 },
  max_hold_minutes: 60,
});

test('TRADE PLAN: initial risk is the entry-to-initial-stop distance', () => {
  assert.equal(initialRisk(longState()), 1);
  assert.equal(initialRisk(shortState()), 1);
  assert.equal(initialRisk(longState({ initialStopLoss: 98 })), 2);
  assert.throws(() => initialRisk(longState({ initialStopLoss: 100 })), /non-zero distance/);
});

test('TRADE PLAN: displacement is measured in R, signed by the position side', () => {
  assert.equal(displacementInR(longState({ currentPrice: 101 })), 1);
  assert.equal(displacementInR(longState({ currentPrice: 99 })), -1);
  assert.equal(displacementInR(shortState({ currentPrice: 99 })), 1);
  assert.equal(displacementInR(shortState({ currentPrice: 101 })), -1);
});

test('TRADE PLAN: break-even-after-fees flips exactly at the fee-aware price', () => {
  const price = feeAwareBreakevenPrice({ side: 'LONG', entryPrice: 100, ...FEES });
  // P = entry·(1+fee_in)/(1−fee_out) = 100·1.001/0.999
  assert.ok(Math.abs(price - (100 * 1.001) / 0.999) < 1e-12);

  const at = netPnlAfterFees({ side: 'LONG', entryPrice: 100, exitPrice: price, quantity: 10, ...FEES });
  const below = netPnlAfterFees({ side: 'LONG', entryPrice: 100, exitPrice: price - 1e-6, quantity: 10, ...FEES });
  const above = netPnlAfterFees({ side: 'LONG', entryPrice: 100, exitPrice: price + 1e-6, quantity: 10, ...FEES });

  assert.ok(Math.abs(at) < 1e-9, `expected a net-zero round trip, got ${at}`);
  assert.ok(below < 0, 'just below the fee break-even must lose money');
  assert.ok(above > 0, 'just above the fee break-even must make money');
  // Crucially, the fee break-even is ABOVE the entry for a long: a stop at the
  // entry price still loses both commissions.
  assert.ok(price > 100);
});

test('TRADE PLAN: break-even-after-fees for a SHORT sits below the entry', () => {
  const price = feeAwareBreakevenPrice({ side: 'SHORT', entryPrice: 100, ...FEES });
  assert.ok(Math.abs(price - (100 * 0.999) / 1.001) < 1e-12);
  assert.ok(price < 100);
  assert.ok(Math.abs(netPnlAfterFees({ side: 'SHORT', entryPrice: 100, exitPrice: price, quantity: 5, ...FEES })) < 1e-9);
});

test('TRADE PLAN: a positive buffer moves the break-even further into profit', () => {
  const plain = feeAwareBreakevenPrice({ side: 'LONG', entryPrice: 100, ...FEES });
  const buffered = feeAwareBreakevenPrice({ side: 'LONG', entryPrice: 100, bufferPct: 0.002, ...FEES });
  assert.ok(buffered > plain);
  assert.ok(netPnlAfterFees({ side: 'LONG', entryPrice: 100, exitPrice: buffered, quantity: 10, ...FEES }) > 0);
});

test('TRADE PLAN: the break-even rule fires at its exact threshold, not before', () => {
  const trigger = breakevenTriggerPrice({ ...longState(), triggerR: 1 });
  assert.equal(trigger, 101);

  assert.equal(evaluateBreakeven(longState({ currentPrice: 100.999 }), PLAN.breakeven, FEES), null);
  const fired = evaluateBreakeven(longState({ currentPrice: 101 }), PLAN.breakeven, FEES);
  assert.ok(fired !== null);
  assert.equal(fired.type, TRADE_PLAN_EVENT.MOVE_STOP);
  assert.equal(fired.reason, 'BREAKEVEN');
  assert.ok(fired.price > 100, 'the new stop must be above the entry, because commissions are accounted');

  // Already applied → no repeat.
  assert.equal(evaluateBreakeven(longState({ currentPrice: 103, breakevenApplied: true }), PLAN.breakeven, FEES), null);
});

test('TRADE PLAN: the break-even rule never loosens an existing stop', () => {
  // Stop is already better than the fee break-even.
  const state = longState({ currentPrice: 101, stopLoss: 100.5 });
  assert.equal(evaluateBreakeven(state, PLAN.breakeven, FEES), null);
});

test('TRADE PLAN: the trailing rule activates only past its threshold and never loosens', () => {
  const rule = PLAN.trailing;
  assert.equal(evaluateTrailing(longState({ currentPrice: 100.5 }), rule), null);

  const activated = evaluateTrailing(longState({ currentPrice: 101, stopLoss: 99 }), rule);
  assert.ok(activated !== null);
  assert.equal(activated.type, TRADE_PLAN_EVENT.TRAIL_STOP);
  assert.equal(activated.price, trailingStopPrice({ side: 'LONG', currentPrice: 101, distancePct: 0.01 }));

  // Price fell back: the trailing candidate is worse than the current stop, so
  // nothing is emitted.
  assert.equal(evaluateTrailing(longState({ currentPrice: 101, stopLoss: 100.9 }), rule), null);

  // Short side mirrors.
  const shortTrail = evaluateTrailing(shortState({ currentPrice: 99, stopLoss: 101 }), rule);
  assert.ok(shortTrail !== null);
  assert.equal(shortTrail.price, 99 * 1.01);
});

test('TRADE PLAN: the trailing stop never crosses the take profit', () => {
  // A 50 % trail on a price far above the target would put the stop beyond the
  // target; the rule clamps it to the target instead of overshooting.
  const state = longState({ currentPrice: 210, stopLoss: 100, takeProfit: 104 });
  const event = evaluateTrailing(state, { enabled: true, activation_r: 1, distance_pct: 0.5 });
  assert.ok(event !== null);
  assert.equal(event.price, 104);
  assert.ok(event.price <= state.takeProfit);
});

test('TRADE PLAN: the partial close fires once, at its trigger', () => {
  assert.equal(evaluatePartialClose(longState({ currentPrice: 101.9 }), PLAN.partial_close), null);
  const fired = evaluatePartialClose(longState({ currentPrice: 102 }), PLAN.partial_close);
  assert.ok(fired !== null);
  assert.equal(fired.type, TRADE_PLAN_EVENT.PARTIAL_CLOSE);
  assert.equal(fired.size_pct, 0.5);
  assert.equal(evaluatePartialClose(longState({ currentPrice: 103, partialClosed: true }), PLAN.partial_close), null);
  // A 100 % "partial" close is refused: that is the CLOSE action.
  assert.throws(
    () => evaluatePartialClose(longState({ currentPrice: 103 }), { enabled: true, trigger_r: 1, size_pct: 1 }),
    /size_pct must be in \(0, 1\)/,
  );
});

test('TRADE PLAN: the time stop expires exactly at its bound', () => {
  const plan = { max_hold_minutes: 60 };
  assert.equal(evaluateMaxHold(longState(), plan, NOW + 59 * 60000), null);
  const expired = evaluateMaxHold(longState(), plan, NOW + 60 * 60000);
  assert.ok(expired !== null);
  assert.equal(expired.type, TRADE_PLAN_EVENT.MAX_HOLD_EXPIRED);
  assert.equal(expired.held_minutes, 60);
});

test('TRADE PLAN: every condition kind is decidable from the state', () => {
  const state = longState({ currentPrice: 101.8, fundingRate: -0.0002 });

  assert.equal(conditionFired({ kind: 'PRICE_LEVEL_CROSS', direction: 'ABOVE', price: 101.5 }, state, NOW).fired, true);
  assert.equal(conditionFired({ kind: 'PRICE_LEVEL_CROSS', direction: 'ABOVE', price: 102 }, state, NOW).fired, false);
  assert.equal(conditionFired({ kind: 'PRICE_LEVEL_CROSS', direction: 'BELOW', price: 102 }, state, NOW).fired, true);

  assert.equal(conditionFired({ kind: 'PRICE_MOVE_R', direction: 'FAVOURABLE', r_multiple: 1.5 }, state, NOW).fired, true);
  assert.equal(conditionFired({ kind: 'PRICE_MOVE_R', direction: 'ADVERSE', r_multiple: 1 }, state, NOW).fired, false);

  assert.equal(conditionFired({ kind: 'HOLDING_TIME', minutes: 30 }, state, NOW + 30 * 60000).fired, true);
  assert.equal(conditionFired({ kind: 'HOLDING_TIME', minutes: 30 }, state, NOW + 29 * 60000).fired, false);

  assert.equal(
    conditionFired({ kind: 'INDICATOR_THRESHOLD', indicator: 'RSI_14', operator: 'ABOVE', value: 50 }, state, NOW).fired,
    true,
  );
  assert.equal(
    conditionFired({ kind: 'INDICATOR_THRESHOLD', indicator: 'ATR_PCT', operator: 'ABOVE', value: 5 }, state, NOW).fired,
    false,
  );

  // A funding expectation that FLIPS is the event; holding a position expecting
  // positive funding and receiving negative funding is the flip.
  assert.equal(conditionFired({ kind: 'FUNDING_SIGN', expected: 'POSITIVE' }, state, NOW).fired, true);
  assert.equal(conditionFired({ kind: 'FUNDING_SIGN', expected: 'NEGATIVE' }, state, NOW).fired, false);
});

test('TRADE PLAN: a condition with missing data never fires', () => {
  const noIndicators = longState({ indicators: null, fundingRate: null, currentPrice: null });
  assert.equal(conditionFired({ kind: 'INDICATOR_THRESHOLD', indicator: 'RSI_14', operator: 'ABOVE', value: 1 }, noIndicators, NOW).fired, false);
  assert.equal(conditionFired({ kind: 'FUNDING_SIGN', expected: 'POSITIVE' }, noIndicators, NOW).fired, false);
  assert.equal(conditionFired({ kind: 'PRICE_MOVE_R', direction: 'FAVOURABLE', r_multiple: 1 }, longState({ currentPrice: 100, indicators: null }), NOW).fired, false);
});

test('TRADE PLAN: a fired invalidation emits INVALIDATED + REEVALUATE', () => {
  const state = longState({ currentPrice: 98.4 });
  const result = evaluateTradePlan({
    plan: PLAN,
    state,
    now: NOW + 60000,
    fees: FEES,
    invalidation_conditions: [{ kind: 'PRICE_LEVEL_CROSS', direction: 'BELOW', price: 98.5 }],
    reevaluation_triggers: [],
  });

  const types = result.events.map((event) => event.type);
  assert.ok(types.includes(TRADE_PLAN_EVENT.INVALIDATED));
  const reevaluate = result.events.find((event) => event.type === TRADE_PLAN_EVENT.REEVALUATE);
  assert.ok(reevaluate !== undefined);
  assert.equal(reevaluate.source, REEVALUATE_SOURCE.INVALIDATION);
  assert.equal(reevaluate.reason, 'INVALIDATED');
  assert.equal(result.fired_keys.length, 1);
  assert.ok(result.fired_keys[0].startsWith('invalidation:0:'));
});

test('TRADE PLAN: a fired re-evaluation trigger emits REEVALUATE with its own source', () => {
  const result = evaluateTradePlan({
    plan: PLAN,
    state: longState({ currentPrice: 101 }),
    now: NOW + 61000,
    fees: FEES,
    invalidation_conditions: [],
    reevaluation_triggers: [{ kind: 'PRICE_MOVE_R', direction: 'FAVOURABLE', r_multiple: 0.5 }],
  });
  const reevaluate = result.events.find((event) => event.type === TRADE_PLAN_EVENT.REEVALUATE);
  assert.ok(reevaluate !== undefined);
  assert.equal(reevaluate.source, REEVALUATE_SOURCE.TRIGGER);
  assert.equal(reevaluate.reason, 'PRICE_MOVE_R');
});

test('TRADE PLAN: an already-fired condition is not reported again', () => {
  const conditions = [{ kind: 'PRICE_LEVEL_CROSS', direction: 'BELOW', price: 98.5 }];
  const first = evaluateTradePlan({
    plan: null,
    state: longState({ currentPrice: 98 }),
    now: NOW,
    invalidation_conditions: conditions,
  });
  assert.equal(first.fired_keys.length, 1);

  const second = evaluateTradePlan({
    plan: null,
    state: longState({ currentPrice: 98 }),
    now: NOW + 1000,
    invalidation_conditions: conditions,
    fired_keys: first.fired_keys,
  });
  assert.equal(second.events.length, 0);
});

test('TRADE PLAN: the whole plan runs in one deterministic pass, without mutating its input', () => {
  const state = longState({ currentPrice: 102, stopLoss: 99 });
  const snapshotBefore = JSON.parse(JSON.stringify(state));

  const result = evaluateTradePlan({ plan: PLAN, state, now: NOW + 1000, fees: FEES });

  assert.deepEqual(JSON.parse(JSON.stringify(state)), snapshotBefore, 'the evaluator must not mutate the state');

  const types = result.events.map((event) => event.type);
  assert.ok(types.includes(TRADE_PLAN_EVENT.MOVE_STOP), 'break-even fires at 2R');
  assert.ok(types.includes(TRADE_PLAN_EVENT.PARTIAL_CLOSE), 'the partial close fires at its 2R trigger');
  assert.equal(result.next_state.breakevenApplied, true);
  assert.equal(result.next_state.partialClosed, true);
  assert.ok(result.next_state.stopLoss > state.stopLoss, 'the stop only ever tightens');

  // Idempotent: re-running with the advanced state emits no protection again.
  const again = evaluateTradePlan({ plan: PLAN, state: { ...result.next_state, currentPrice: 102 }, now: NOW + 2000, fees: FEES });
  const againTypes = again.events.map((event) => event.type);
  assert.equal(againTypes.includes(TRADE_PLAN_EVENT.MOVE_STOP), false);
  assert.equal(againTypes.includes(TRADE_PLAN_EVENT.PARTIAL_CLOSE), false);
});

test('TRADE PLAN: a disabled rule does nothing at all', () => {
  const disabled = {
    breakeven: { enabled: false, trigger_r: null, buffer_pct: null },
    trailing: { enabled: false, activation_r: null, distance_pct: null },
    partial_close: { enabled: false, trigger_r: null, size_pct: null },
    max_hold_minutes: 600,
  };
  const result = evaluateTradePlan({ plan: disabled, state: longState({ currentPrice: 110 }), now: NOW + 1000, fees: FEES });
  assert.deepEqual(result.events, []);
});

test('TRADE PLAN: conditions are evaluated for both sides', () => {
  const shortFavourable = evaluateConditions(
    [{ kind: 'PRICE_MOVE_R', direction: 'FAVOURABLE', r_multiple: 1 }],
    shortState({ currentPrice: 99 }),
    NOW,
    'trigger',
  );
  assert.equal(shortFavourable.fired.length, 1);

  const longAdverse = evaluateConditions(
    [{ kind: 'PRICE_MOVE_R', direction: 'ADVERSE', r_multiple: 1 }],
    shortState({ currentPrice: 101 }),
    NOW,
    'trigger',
  );
  assert.equal(longAdverse.fired.length, 1);
});
