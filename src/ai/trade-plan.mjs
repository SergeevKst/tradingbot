/**
 * Trade-plan evaluators — the deterministic half of the Trader contract
 * (Stage B1.1, ARCHITECTURE.md §3: "the engine executes the plan
 * deterministically; the model never sizes a position and never prices an
 * order").
 *
 * Every function here is PURE: it takes the plan, the position state and the
 * clock value it is given, and returns events. No I/O, no AI call, no mutation.
 * This is what lets the engine run a live trade plan between model calls — the
 * "zero AI for mechanical ops" invariant in ARCHITECTURE.md §2.
 *
 * The fee arithmetic is exact and analytic rather than iterative, so
 * "break-even after commissions" is a number the engine can assert:
 *
 *   LONG  net(P) = q·(P − entry) − q·entry·fee_in − q·P·fee_out
 *         0      ⇒ P = entry·(1 + fee_in) / (1 − fee_out)
 *   SHORT net(P) = q·(entry − P) − q·entry·fee_in − q·P·fee_out
 *         0      ⇒ P = entry·(1 − fee_in) / (1 + fee_out)
 *
 * Fees are taken from the caller (`src/state/fee-model.mjs` rates) so this
 * module never invents a cost assumption.
 *
 * @module ai/trade-plan
 */
import { ConfigError } from '../config/config-error.mjs';
import { canonicalizeJson } from '../config/jcs.mjs';
import {
  CONDITION_INDICATOR,
  CONDITION_KIND,
  CONDITION_OPERATOR,
  FUNDING_SIGN,
  PRICE_DIRECTION,
} from './trader-contract.mjs';

/** Events a trade plan can emit. The engine applies them; this module never does. */
export const TRADE_PLAN_EVENT = Object.freeze({
  /** Move the protective stop to the fee-aware break-even price. */
  MOVE_STOP: 'MOVE_STOP',
  /** Tighten the protective stop behind the price. */
  TRAIL_STOP: 'TRAIL_STOP',
  /** Close a fraction of the position. */
  PARTIAL_CLOSE: 'PARTIAL_CLOSE',
  /** The maximum planned holding time elapsed. */
  MAX_HOLD_EXPIRED: 'MAX_HOLD_EXPIRED',
  /** A stated invalidation condition fired: the hypothesis is dead. */
  INVALIDATED: 'INVALIDATED',
  /** A fresh Trader decision must be requested (ARCHITECTURE.md §3). */
  REEVALUATE: 'REEVALUATE',
});

/** Where a re-evaluation request came from. */
export const REEVALUATE_SOURCE = Object.freeze({
  INVALIDATION: 'INVALIDATION',
  TRIGGER: 'TRIGGER',
});

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
function requireFinite(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConfigError(`trade plan expects a finite ${field}, got ${JSON.stringify(value)}`, { field });
  }
  return value;
}

/**
 * @param {unknown} side
 * @returns {'LONG' | 'SHORT'}
 */
function requireSide(side) {
  if (side !== 'LONG' && side !== 'SHORT') {
    throw new ConfigError(`trade plan expects side LONG or SHORT, got ${JSON.stringify(side)}`, { field: 'side' });
  }
  return side;
}

/**
 * @param {unknown} value
 * @param {number} [fallback]
 * @returns {number}
 */
function rate(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Net PnL of a round trip after both commissions, in quote currency.
 *
 * Exported because it is the exact quantity "break-even after fees" is defined
 * against, and a test must be able to assert the sign change at that price.
 *
 * @param {{ side: 'LONG' | 'SHORT', entryPrice: number, exitPrice: number, quantity: number, entryRate?: number, exitRate?: number }} input
 * @returns {number}
 */
export function netPnlAfterFees(input) {
  const side = requireSide(input?.side);
  const entryPrice = requireFinite(input?.entryPrice, 'entryPrice');
  const exitPrice = requireFinite(input?.exitPrice, 'exitPrice');
  const quantity = requireFinite(input?.quantity, 'quantity');
  const entryRate = rate(input?.entryRate);
  const exitRate = rate(input?.exitRate);
  const direction = side === 'LONG' ? 1 : -1;
  return direction * quantity * (exitPrice - entryPrice) - quantity * entryPrice * entryRate - quantity * exitPrice * exitRate;
}

/**
 * The price at which the round trip nets exactly zero after commissions,
 * optionally moved further into profit by `bufferPct` of the entry price.
 *
 * The buffer exists because a stop sitting exactly at the fee break-even fills
 * *worse* than the model price in practice; a positive buffer buys margin.
 *
 * @param {{ side: 'LONG' | 'SHORT', entryPrice: number, entryRate?: number, exitRate?: number, bufferPct?: number }} input
 * @returns {number}
 */
export function feeAwareBreakevenPrice(input) {
  const side = requireSide(input?.side);
  const entryPrice = requireFinite(input?.entryPrice, 'entryPrice');
  if (entryPrice <= 0) {
    throw new ConfigError('feeAwareBreakevenPrice requires entryPrice > 0', { field: 'entryPrice' });
  }
  const entryRate = rate(input?.entryRate);
  const exitRate = rate(input?.exitRate);
  const bufferPct = rate(input?.bufferPct);
  const direction = side === 'LONG' ? 1 : -1;
  // `1 - exitRate` must stay positive: a 100 % taker fee is not a market.
  const denominator = side === 'LONG' ? 1 - exitRate : 1 + exitRate;
  if (!(denominator > 0)) {
    throw new ConfigError(`feeAwareBreakevenPrice: exitRate ${exitRate} is not a usable fee`, { field: 'exitRate' });
  }
  const exact = side === 'LONG'
    ? (entryPrice * (1 + entryRate)) / denominator
    : (entryPrice * (1 - entryRate)) / denominator;
  return exact + direction * entryPrice * bufferPct;
}

/**
 * Initial risk (1R) of an open position, in price units.
 *
 * @param {{ side: 'LONG' | 'SHORT', entryPrice: number, initialStopLoss: number }} input
 * @returns {number}
 */
export function initialRisk(input) {
  requireSide(input?.side);
  const entryPrice = requireFinite(input?.entryPrice, 'entryPrice');
  const initialStopLoss = requireFinite(input?.initialStopLoss, 'initialStopLoss');
  const risk = Math.abs(entryPrice - initialStopLoss);
  if (risk <= 0) {
    throw new ConfigError('initialRisk requires a non-zero distance between entry and initial stop', {
      field: 'initialStopLoss',
    });
  }
  return risk;
}

/**
 * Normalized displacement of the current price from the entry, in R.
 *
 * Positive is favourable for the open position, negative is adverse.
 *
 * @param {object} state
 * @returns {number}
 */
export function displacementInR(state) {
  const side = requireSide(state?.side);
  const entryPrice = requireFinite(state?.entryPrice, 'entryPrice');
  const currentPrice = requireFinite(state?.currentPrice, 'currentPrice');
  const risk = initialRisk(state);
  const direction = side === 'LONG' ? 1 : -1;
  return (direction * (currentPrice - entryPrice)) / risk;
}

/**
 * Price at which the plan's break-even rule should fire.
 *
 * @param {{ side: 'LONG' | 'SHORT', entryPrice: number, initialStopLoss: number, triggerR: number }} input
 * @returns {number}
 */
export function breakevenTriggerPrice(input) {
  const side = requireSide(input?.side);
  const entryPrice = requireFinite(input?.entryPrice, 'entryPrice');
  const triggerR = requireFinite(input?.triggerR, 'triggerR');
  const risk = initialRisk(input);
  const direction = side === 'LONG' ? 1 : -1;
  return entryPrice + direction * triggerR * risk;
}

/**
 * Evaluate the break-even rule.
 *
 * Returns null when the rule is disabled, not yet triggered, already applied,
 * or when the resulting stop would not actually be tighter than the current one
 * (a stop must never be loosened by a "protection" rule).
 *
 * @param {object} state
 * @param {{ enabled: boolean, trigger_r: number | null, buffer_pct: number | null } | null} rule
 * @param {{ entryRate?: number, exitRate?: number }} [fees]
 * @returns {Readonly<object> | null}
 */
export function evaluateBreakeven(state, rule, fees = {}) {
  if (!rule || rule.enabled !== true) return null;
  if (state?.breakevenApplied === true) return null;
  const side = requireSide(state?.side);
  const triggerR = requireFinite(rule.trigger_r, 'breakeven.trigger_r');
  const triggerPrice = breakevenTriggerPrice({ ...state, triggerR });
  const currentPrice = requireFinite(state?.currentPrice, 'currentPrice');
  const reached = side === 'LONG' ? currentPrice >= triggerPrice : currentPrice <= triggerPrice;
  if (!reached) return null;

  const price = feeAwareBreakevenPrice({
    side,
    entryPrice: requireFinite(state?.entryPrice, 'entryPrice'),
    entryRate: fees.entryRate,
    exitRate: fees.exitRate,
    bufferPct: rule.buffer_pct ?? 0,
  });
  const currentStop = typeof state?.stopLoss === 'number' && Number.isFinite(state.stopLoss) ? state.stopLoss : null;
  if (currentStop !== null) {
    const tighter = side === 'LONG' ? price > currentStop : price < currentStop;
    if (!tighter) return null;
  }
  return Object.freeze({
    type: TRADE_PLAN_EVENT.MOVE_STOP,
    reason: 'BREAKEVEN',
    price,
    trigger_price: triggerPrice,
    displacement_r: displacementInR(state),
  });
}

/**
 * Distance used to trail, in price units.
 *
 * @param {{ distancePct: number, currentPrice: number }} input
 * @returns {number}
 */
export function trailingDistance(input) {
  const distancePct = requireFinite(input?.distancePct, 'trailing.distance_pct');
  const currentPrice = requireFinite(input?.currentPrice, 'currentPrice');
  if (distancePct <= 0 || distancePct > 1) {
    throw new ConfigError(`trailing distance_pct must be in (0, 1], got ${distancePct}`, { field: 'distance_pct' });
  }
  return currentPrice * distancePct;
}

/**
 * The stop price a trailing rule would place right now (not yet applied).
 *
 * @param {{ side: 'LONG' | 'SHORT', currentPrice: number, distancePct: number }} input
 * @returns {number}
 */
export function trailingStopPrice(input) {
  const side = requireSide(input?.side);
  const currentPrice = requireFinite(input?.currentPrice, 'currentPrice');
  const distance = trailingDistance({ distancePct: input?.distancePct, currentPrice });
  return side === 'LONG' ? currentPrice - distance : currentPrice + distance;
}

/**
 * Evaluate the trailing rule.
 *
 * Activation is expressed in R so it scales with the trade's own risk. A
 * candidate stop that does not tighten the current one is not emitted.
 *
 * @param {object} state
 * @param {{ enabled: boolean, activation_r: number | null, distance_pct: number | null } | null} rule
 * @returns {Readonly<object> | null}
 */
export function evaluateTrailing(state, rule) {
  if (!rule || rule.enabled !== true) return null;
  const side = requireSide(state?.side);
  const activationR = requireFinite(rule.activation_r, 'trailing.activation_r');
  const distancePct = requireFinite(rule.distance_pct, 'trailing.distance_pct');
  const displacement = displacementInR(state);
  if (displacement < activationR) return null;

  const currentPrice = requireFinite(state?.currentPrice, 'currentPrice');
  const candidate = trailingStopPrice({ side, currentPrice, distancePct });
  const takeProfit = typeof state?.takeProfit === 'number' && Number.isFinite(state.takeProfit) ? state.takeProfit : null;
  // Never trail past the target: that would close the trade for less than the
  // plan intended and silently change the strategy.
  const bounded = takeProfit === null
    ? candidate
    : side === 'LONG' ? Math.min(candidate, takeProfit) : Math.max(candidate, takeProfit);

  const currentStop = typeof state?.stopLoss === 'number' && Number.isFinite(state.stopLoss) ? state.stopLoss : null;
  if (currentStop !== null) {
    const tighter = side === 'LONG' ? bounded > currentStop : bounded < currentStop;
    if (!tighter) return null;
  }
  return Object.freeze({
    type: TRADE_PLAN_EVENT.TRAIL_STOP,
    price: bounded,
    displacement_r: displacement,
  });
}

/**
 * Evaluate the partial-close rule.
 *
 * @param {object} state
 * @param {{ enabled: boolean, trigger_r: number | null, size_pct: number | null } | null} rule
 * @returns {Readonly<object> | null}
 */
export function evaluatePartialClose(state, rule) {
  if (!rule || rule.enabled !== true) return null;
  if (state?.partialClosed === true) return null;
  const triggerR = requireFinite(rule.trigger_r, 'partial_close.trigger_r');
  const sizePct = requireFinite(rule.size_pct, 'partial_close.size_pct');
  if (!(sizePct > 0 && sizePct < 1)) {
    // A 100 % "partial" close is a full close and belongs to the CLOSE action.
    throw new ConfigError(`partial_close.size_pct must be in (0, 1), got ${sizePct}`, { field: 'size_pct' });
  }
  const displacement = displacementInR(state);
  if (displacement < triggerR) return null;
  return Object.freeze({
    type: TRADE_PLAN_EVENT.PARTIAL_CLOSE,
    size_pct: sizePct,
    trigger_r: triggerR,
    displacement_r: displacement,
  });
}

/**
 * Evaluate the maximum holding time.
 *
 * @param {object} state
 * @param {{ max_hold_minutes: number } | null} plan
 * @param {number} now epoch milliseconds
 * @returns {Readonly<object> | null}
 */
export function evaluateMaxHold(state, plan, now) {
  const maxHoldMinutes = plan?.max_hold_minutes;
  if (!Number.isInteger(maxHoldMinutes) || maxHoldMinutes <= 0) return null;
  const openedAt = requireFinite(state?.openedAt, 'openedAt');
  const nowMs = requireFinite(now, 'now');
  const heldMs = nowMs - openedAt;
  if (heldMs < maxHoldMinutes * 60000) return null;
  return Object.freeze({
    type: TRADE_PLAN_EVENT.MAX_HOLD_EXPIRED,
    held_minutes: Math.floor(heldMs / 60000),
    max_hold_minutes: maxHoldMinutes,
  });
}

/**
 * Read one indicator value out of the position/snapshot indicator block.
 *
 * @param {Record<string, unknown> | null | undefined} indicators
 * @param {string} name
 * @returns {number | null}
 */
export function indicatorValue(indicators, name) {
  if (indicators === null || typeof indicators !== 'object') return null;
  if (name === CONDITION_INDICATOR.RSI_14) return finiteOrNull(indicators.RSI_14 ?? indicators.rsi_14);
  if (name === CONDITION_INDICATOR.ATR_PCT) return finiteOrNull(indicators.ATR_PCT ?? indicators.atr_pct);
  if (name === CONDITION_INDICATOR.EMA_TREND) return finiteOrNull(indicators.EMA_TREND ?? indicators.ema_trend_pct);
  return null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Decide whether one condition is satisfied right now.
 *
 * A condition that cannot be evaluated (missing indicator, missing funding
 * rate, no clock) is NOT satisfied. Silence is never treated as a trigger.
 *
 * @param {object} condition validated condition from `trader-contract`
 * @param {object} state position state
 * @param {number} now epoch milliseconds
 * @returns {{ fired: boolean, detail?: object }}
 */
export function conditionFired(condition, state, now) {
  if (condition === null || typeof condition !== 'object') return { fired: false };
  const side = state?.side === 'SHORT' ? 'SHORT' : state?.side === 'LONG' ? 'LONG' : null;
  if (side === null) return { fired: false };

  if (condition.kind === CONDITION_KIND.PRICE_LEVEL_CROSS) {
    const price = finiteOrNull(state?.currentPrice);
    if (price === null || typeof condition.price !== 'number') return { fired: false };
    return condition.direction === PRICE_DIRECTION.ABOVE
      ? { fired: price >= condition.price, detail: { price, level: condition.price } }
      : { fired: price <= condition.price, detail: { price, level: condition.price } };
  }

  if (condition.kind === CONDITION_KIND.PRICE_MOVE_R) {
    const displacement = displacementInR(state);
    const threshold = requireFinite(condition.r_multiple, 'condition.r_multiple');
    return condition.direction === PRICE_DIRECTION.FAVOURABLE
      ? { fired: displacement >= threshold, detail: { displacement_r: displacement, threshold_r: threshold } }
      : { fired: -displacement >= threshold, detail: { displacement_r: displacement, threshold_r: threshold } };
  }

  if (condition.kind === CONDITION_KIND.HOLDING_TIME) {
    const openedAt = finiteOrNull(state?.openedAt);
    const nowMs = finiteOrNull(now);
    if (openedAt === null || nowMs === null) return { fired: false };
    const minutes = (nowMs - openedAt) / 60000;
    return { fired: minutes >= condition.minutes, detail: { held_minutes: minutes, threshold_minutes: condition.minutes } };
  }

  if (condition.kind === CONDITION_KIND.INDICATOR_THRESHOLD) {
    const value = indicatorValue(state?.indicators, condition.indicator);
    if (value === null || typeof condition.value !== 'number') return { fired: false };
    return condition.operator === CONDITION_OPERATOR.ABOVE
      ? { fired: value >= condition.value, detail: { indicator: condition.indicator, value, threshold: condition.value } }
      : { fired: value <= condition.value, detail: { indicator: condition.indicator, value, threshold: condition.value } };
  }

  if (condition.kind === CONDITION_KIND.FUNDING_SIGN) {
    const funding = finiteOrNull(state?.fundingRate);
    if (funding === null) return { fired: false };
    // "expected POSITIVE" means the position relies on positive funding; the
    // condition fires when that assumption flips, not while it holds.
    const flipped = condition.expected === FUNDING_SIGN.POSITIVE ? funding < 0 : funding > 0;
    return { fired: flipped, detail: { funding_rate: funding, expected_sign: condition.expected } };
  }

  return { fired: false };
}

/**
 * Stable identity for a condition, so a caller can suppress repeats without
 * comparing objects.
 *
 * @param {object} condition
 * @param {string} scope `invalidation` | `trigger`
 * @param {number} index
 * @returns {string}
 */
export function conditionKey(condition, scope, index) {
  /** @type {string} */
  let canonical;
  try {
    canonical = canonicalizeJson(condition);
  } catch {
    canonical = JSON.stringify(condition ?? null);
  }
  return `${scope}:${index}:${canonical}`;
}

/**
 * @param {readonly object[]} conditions
 * @param {object} state
 * @param {number} now
 * @param {string} scope
 * @param {readonly string[]} alreadyFired
 * @returns {{ fired: Readonly<object>[] }}
 */
export function evaluateConditions(conditions, state, now, scope, alreadyFired = []) {
  /** @type {object[]} */
  const fired = [];
  if (!Array.isArray(conditions)) return { fired: Object.freeze(fired) };
  conditions.forEach((condition, index) => {
    const key = conditionKey(condition, scope, index);
    if (alreadyFired.includes(key)) return;
    const outcome = conditionFired(condition, state, now);
    if (!outcome.fired) return;
    fired.push(Object.freeze({ key, index, condition, detail: outcome.detail ?? null }));
  });
  return { fired: Object.freeze(fired) };
}

/**
 * Run the whole mechanical plan for one tick.
 *
 * Order matters and is deterministic: protections first (break-even, trailing),
 * then the profit action (partial close), then the time stop, then the
 * hypothesis checks. A fired invalidation always emits `REEVALUATE` — the
 * hypothesis is dead, so the engine must ask the Trader again (or close).
 *
 * @param {{
 *   plan: { breakeven?: object, trailing?: object, partial_close?: object, max_hold_minutes: number } | null,
 *   state: object,
 *   now: number,
 *   fees?: { entryRate?: number, exitRate?: number },
 *   invalidation_conditions?: readonly object[],
 *   reevaluation_triggers?: readonly object[],
 *   fired_keys?: readonly string[],
 * }} input
 * @returns {Readonly<{ events: readonly object[], fired_keys: readonly string[], next_state: Readonly<object> }>}
 */
export function evaluateTradePlan(input) {
  const state = input?.state;
  if (state === null || typeof state !== 'object') {
    throw new ConfigError('evaluateTradePlan requires a position state object', { field: 'state' });
  }
  requireSide(/** @type {any} */ (state).side);
  const now = requireFinite(input?.now, 'now');
  const plan = input?.plan ?? null;
  const fees = input?.fees ?? {};
  const alreadyFired = Array.isArray(input?.fired_keys) ? input.fired_keys : [];

  /** @type {object[]} */
  const events = [];
  /** @type {string[]} */
  const firedKeys = [];

  let stopLoss = state.stopLoss;
  let breakevenApplied = state.breakevenApplied === true;
  let trailingActive = state.trailingActive === true;
  let partialClosed = state.partialClosed === true;

  if (plan !== null) {
    const evaluated = { ...state, stopLoss, breakevenApplied, trailingActive, partialClosed };
    const breakeven = evaluateBreakeven(evaluated, plan.breakeven ?? null, fees);
    if (breakeven !== null) {
      events.push(breakeven);
      stopLoss = breakeven.price;
      breakevenApplied = true;
    }

    const trailing = evaluateTrailing(
      { ...state, stopLoss, breakevenApplied, trailingActive, partialClosed },
      plan.trailing ?? null,
    );
    if (trailing !== null) {
      events.push(trailing);
      stopLoss = trailing.price;
      trailingActive = true;
    }

    const partial = evaluatePartialClose({ ...state, partialClosed }, plan.partial_close ?? null);
    if (partial !== null) {
      events.push(partial);
      partialClosed = true;
    }

    const maxHold = evaluateMaxHold(state, plan, now);
    if (maxHold !== null) events.push(maxHold);
  }

  const invalidation = evaluateConditions(
    input?.invalidation_conditions ?? [],
    state,
    now,
    'invalidation',
    alreadyFired,
  );
  for (const fired of invalidation.fired) {
    events.push(
      Object.freeze({
        type: TRADE_PLAN_EVENT.INVALIDATED,
        key: fired.key,
        condition: fired.condition,
        detail: fired.detail,
      }),
    );
    events.push(
      Object.freeze({
        type: TRADE_PLAN_EVENT.REEVALUATE,
        source: REEVALUATE_SOURCE.INVALIDATION,
        reason: 'INVALIDATED',
        condition: fired.condition,
        detail: fired.detail,
      }),
    );
    firedKeys.push(fired.key);
  }

  const triggers = evaluateConditions(
    input?.reevaluation_triggers ?? [],
    state,
    now,
    'trigger',
    alreadyFired,
  );
  for (const fired of triggers.fired) {
    events.push(
      Object.freeze({
        type: TRADE_PLAN_EVENT.REEVALUATE,
        source: REEVALUATE_SOURCE.TRIGGER,
        reason: fired.condition?.kind ?? 'TRIGGER',
        condition: fired.condition,
        detail: fired.detail,
      }),
    );
    firedKeys.push(fired.key);
  }

  return Object.freeze({
    events: Object.freeze(events),
    fired_keys: Object.freeze(firedKeys),
    next_state: Object.freeze({
      ...state,
      stopLoss,
      breakevenApplied,
      trailingActive,
      partialClosed,
    }),
  });
}
