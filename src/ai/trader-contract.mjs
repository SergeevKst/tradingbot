/**
 * Trader decision contract (Stage B1.1 of `docs/ai-trader-v3/ARCHITECTURE.md` §3).
 *
 * The AI Trader answers one question per call: "given this snapshot and my open
 * position (if any), what do you want to do?". The answer is untrusted input, so
 * it is described by a CLOSED, versioned contract and validated before anything
 * downstream sees it:
 *
 *   model text → parseStrictJson → validateTraderDecision → finalizeTraderDecision
 *                                                                      ↓
 *                                             a frozen, stamped decision object
 *
 * SAFETY PROPERTIES (each asserted by a test):
 *   - the vocabulary is closed: an unknown action, an unknown field (at any
 *     depth) or an unknown enum value is a validation failure, never a
 *     partially accepted decision — this is the same fail-closed posture the
 *     analysis contract uses and it is not weakened here;
 *   - the action decides what must be present. An entry must carry entry, stop,
 *     target, leverage, isolated margin, a size request and a trade plan with
 *     correct geometry (stop below entry below target for a long, mirrored for a
 *     short). A `NO_TRADE` that carries an entry price is refused rather than
 *     guessed at;
 *   - the model never becomes an authority. It *requests*; `position_size_request`
 *     is a proposal the Risk Engine may reduce or reject, `leverage` is a request
 *     the Risk Engine caps, and nothing in this shape can place, price or size an
 *     order. There is no `quantity` field and no order id;
 *   - provenance fields (`decision_id`, `provider`, `model_id`, `received_at`,
 *     `snapshot_id` binding) are stamped by code. The model must ECHO
 *     `snapshot_id`, and a mismatch is refused, so a decision can never be
 *     applied to market data it did not see;
 *   - the schema is versioned (`schema_version`) and the pin is exact: a decision
 *     claiming any other version is refused instead of migrated.
 *
 * @module ai/trader-contract
 */
import { ValidationError } from '../errors/taxonomy.mjs';
import { STRICT_JSON_CODE, StrictJsonError, parseStrictJson } from '../config/jcs.mjs';

/** Version of the trader decision contract this build produces and accepts. */
export const TRADER_SCHEMA_VERSION = '1';

/** The complete decision vocabulary (ARCHITECTURE.md §3). */
export const TRADER_ACTION = Object.freeze({
  ENTER_LONG: 'ENTER_LONG',
  ENTER_SHORT: 'ENTER_SHORT',
  NO_TRADE: 'NO_TRADE',
  HOLD: 'HOLD',
  UPDATE_SL: 'UPDATE_SL',
  UPDATE_TP: 'UPDATE_TP',
  PARTIAL_CLOSE: 'PARTIAL_CLOSE',
  CLOSE: 'CLOSE',
});

/** @type {readonly string[]} */
export const TRADER_ACTIONS = Object.freeze(Object.values(TRADER_ACTION));

/** The only margin mode this system trades (ARCHITECTURE.md §6). */
export const TRADER_MARGIN_MODE = Object.freeze({ ISOLATED: 'ISOLATED' });

/** @type {readonly string[]} */
export const TRADER_MARGIN_MODES = Object.freeze(Object.values(TRADER_MARGIN_MODE));

/** How the Trader may phrase its size request. The Risk Engine decides. */
export const POSITION_SIZE_MODE = Object.freeze({
  RISK_PCT_OF_EQUITY: 'RISK_PCT_OF_EQUITY',
  FIXED_MARGIN_USD: 'FIXED_MARGIN_USD',
  FIXED_NOTIONAL_USD: 'FIXED_NOTIONAL_USD',
});

/** @type {readonly string[]} */
export const POSITION_SIZE_MODES = Object.freeze(Object.values(POSITION_SIZE_MODE));

/**
 * Closed set of condition kinds used by BOTH `invalidation_conditions` (the
 * hypothesis is dead → stop and re-ask) and `reevaluation_triggers` (something
 * material changed → ask again). Every kind is decidable by code from the
 * snapshot, the position and the clock, which is what makes the trade plan
 * executable without another model call (B2).
 */
export const CONDITION_KIND = Object.freeze({
  /** A price level is crossed. */
  PRICE_LEVEL_CROSS: 'PRICE_LEVEL_CROSS',
  /** Price moves a multiple of the initial risk (R) from the entry. */
  PRICE_MOVE_R: 'PRICE_MOVE_R',
  /** A fixed holding time elapses. */
  HOLDING_TIME: 'HOLDING_TIME',
  /** A pre-computed indicator crosses a threshold. */
  INDICATOR_THRESHOLD: 'INDICATOR_THRESHOLD',
  /** The funding rate changes sign relative to the position's expectation. */
  FUNDING_SIGN: 'FUNDING_SIGN',
});

/** @type {readonly string[]} */
export const CONDITION_KINDS = Object.freeze(Object.values(CONDITION_KIND));

/** Indicators a condition may reference. These are the ones the context carries. */
export const CONDITION_INDICATOR = Object.freeze({
  RSI_14: 'RSI_14',
  ATR_PCT: 'ATR_PCT',
  /** fast/slow EMA spread in percent: positive = uptrend, negative = downtrend */
  EMA_TREND: 'EMA_TREND',
});

/** @type {readonly string[]} */
export const CONDITION_INDICATORS = Object.freeze(Object.values(CONDITION_INDICATOR));

export const CONDITION_OPERATOR = Object.freeze({ ABOVE: 'ABOVE', BELOW: 'BELOW' });
/** @type {readonly string[]} */
export const CONDITION_OPERATORS = Object.freeze(Object.values(CONDITION_OPERATOR));

export const PRICE_DIRECTION = Object.freeze({
  ABOVE: 'ABOVE',
  BELOW: 'BELOW',
  ADVERSE: 'ADVERSE',
  FAVOURABLE: 'FAVOURABLE',
});
/** @type {readonly string[]} */
export const PRICE_DIRECTIONS = Object.freeze(Object.values(PRICE_DIRECTION));

export const FUNDING_SIGN = Object.freeze({ POSITIVE: 'POSITIVE', NEGATIVE: 'NEGATIVE' });
/** @type {readonly string[]} */
export const FUNDING_SIGNS = Object.freeze(Object.values(FUNDING_SIGN));

/**
 * Bounds the contract enforces. These are *sanity* bounds, not risk limits: the
 * Risk Engine still owns every hard financial limit (`src/config/risk.mjs`) and
 * caps leverage on its own. Keeping them here stops a hostile or confused answer
 * from smuggling an absurd number into the engine.
 */
export const TRADER_CONTRACT_LIMITS = Object.freeze({
  maxRationaleLength: 2000,
  maxHypothesisLength: 1000,
  maxConditions: 8,
  maxSymbolLength: 32,
  maxSnapshotIdLength: 128,
  /** Ceiling accepted from the model. The Risk Engine's `maxLeverage` is lower. */
  maxLeverageAccepted: 100,
  minLeverageAccepted: 1,
  /** Maximum size-request magnitude, in the unit its mode implies. */
  maxPositionSizeValue: 1_000_000_000,
  /** Bounds for the mechanical plan. */
  maxTriggerR: 50,
  maxBufferPct: 0.05,
  maxTrailDistancePct: 0.5,
  minMaxHoldMinutes: 1,
  maxMaxHoldMinutes: 60 * 24 * 7,
});

/** The exact, closed set of top-level fields a decision may contain. */
export const TRADER_DECISION_FIELDS = Object.freeze([
  'schema_version',
  'snapshot_id',
  'symbol',
  'action',
  'rationale',
  'hypothesis',
  'confidence',
  'entry_price',
  'stop_loss',
  'take_profit',
  'leverage',
  'margin_mode',
  'position_size_request',
  'close_fraction',
  'trade_plan',
  'invalidation_conditions',
  'reevaluation_triggers',
]);

/** Fields of the formalized trade plan (all required, all validated). */
export const TRADE_PLAN_FIELDS = Object.freeze(['breakeven', 'trailing', 'partial_close', 'max_hold_minutes']);

const ENTRY_ACTIONS = Object.freeze([TRADER_ACTION.ENTER_LONG, TRADER_ACTION.ENTER_SHORT]);

/**
 * Strict structured-output projection for a condition. Codex strict schemas do
 * not permit `oneOf`, so every condition uses this closed, nullable superset;
 * the runtime validator still enforces the fields selected by `kind`.
 */
const CODEX_CONDITION_OUTPUT_FIELDS = Object.freeze(['kind', 'price', 'direction', 'r_multiple', 'minutes', 'indicator', 'operator', 'value', 'expected']);
const CODEX_CONDITION_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [...CODEX_CONDITION_OUTPUT_FIELDS],
  properties: {
    kind: { type: 'string', enum: [...CONDITION_KINDS] },
    price: { type: ['number', 'null'], exclusiveMinimum: 0 },
    direction: { type: ['string', 'null'], enum: [...PRICE_DIRECTIONS, null] },
    r_multiple: { type: ['number', 'null'], minimum: 0, maximum: TRADER_CONTRACT_LIMITS.maxTriggerR },
    minutes: { type: ['integer', 'null'], minimum: 1, maximum: 60 * 24 * 30 },
    indicator: { type: ['string', 'null'], enum: [...CONDITION_INDICATORS, null] },
    operator: { type: ['string', 'null'], enum: [...CONDITION_OPERATORS, null] },
    value: { type: ['number', 'null'] },
    expected: { type: ['string', 'null'], enum: [...FUNDING_SIGNS, null] },
  },
});

/**
 * JSON Schema handed to `codex exec --output-schema`.
 *
 * The Codex structured-output endpoint requires `required` to list *every*
 * property, so optional-by-action fields are declared nullable instead of
 * omitted. Nothing about accepted values is relaxed: `validateTraderDecision`
 * remains authoritative. (Same projection pattern as `CODEX_ANALYSIS_OUTPUT_SCHEMA`.)
 */
export const CODEX_TRADER_DECISION_OUTPUT_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'TraderDecisionOutput',
  type: 'object',
  additionalProperties: false,
  required: [...TRADER_DECISION_FIELDS],
  properties: {
    schema_version: { type: 'string', enum: [TRADER_SCHEMA_VERSION] },
    snapshot_id: { type: 'string', minLength: 1, maxLength: TRADER_CONTRACT_LIMITS.maxSnapshotIdLength },
    symbol: { type: 'string', minLength: 1, maxLength: TRADER_CONTRACT_LIMITS.maxSymbolLength },
    action: { type: 'string', enum: [...TRADER_ACTIONS] },
    rationale: { type: 'string', minLength: 1, maxLength: TRADER_CONTRACT_LIMITS.maxRationaleLength },
    hypothesis: { type: 'string', minLength: 1, maxLength: TRADER_CONTRACT_LIMITS.maxHypothesisLength },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    entry_price: { type: ['number', 'null'], exclusiveMinimum: 0 },
    stop_loss: { type: ['number', 'null'], exclusiveMinimum: 0 },
    take_profit: { type: ['number', 'null'], exclusiveMinimum: 0 },
    leverage: { type: ['integer', 'null'], minimum: 1, maximum: TRADER_CONTRACT_LIMITS.maxLeverageAccepted },
    margin_mode: { type: ['string', 'null'], enum: [...TRADER_MARGIN_MODES, null] },
    position_size_request: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: ['mode', 'value'],
      properties: {
        mode: { type: 'string', enum: [...POSITION_SIZE_MODES] },
        value: { type: 'number', exclusiveMinimum: 0 },
      },
    },
    close_fraction: { type: ['number', 'null'], exclusiveMinimum: 0, maximum: 1 },
    trade_plan: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: [...TRADE_PLAN_FIELDS],
      properties: {
        breakeven: {
          type: 'object',
          additionalProperties: false,
          required: ['enabled', 'trigger_r', 'buffer_pct'],
          properties: {
            enabled: { type: 'boolean' },
            trigger_r: { type: ['number', 'null'], exclusiveMinimum: 0 },
            buffer_pct: { type: ['number', 'null'], minimum: 0 },
          },
        },
        trailing: {
          type: 'object',
          additionalProperties: false,
          required: ['enabled', 'activation_r', 'distance_pct'],
          properties: {
            enabled: { type: 'boolean' },
            activation_r: { type: ['number', 'null'], exclusiveMinimum: 0 },
            distance_pct: { type: ['number', 'null'], exclusiveMinimum: 0, maximum: 1 },
          },
        },
        partial_close: {
          type: 'object',
          additionalProperties: false,
          required: ['enabled', 'trigger_r', 'size_pct'],
          properties: {
            enabled: { type: 'boolean' },
            trigger_r: { type: ['number', 'null'], exclusiveMinimum: 0 },
            size_pct: { type: ['number', 'null'], exclusiveMinimum: 0, maximum: 1 },
          },
        },
        max_hold_minutes: {
          type: 'integer',
          minimum: TRADER_CONTRACT_LIMITS.minMaxHoldMinutes,
          maximum: TRADER_CONTRACT_LIMITS.maxMaxHoldMinutes,
        },
      },
    },
    invalidation_conditions: {
      type: 'array',
      maxItems: TRADER_CONTRACT_LIMITS.maxConditions,
      items: CODEX_CONDITION_OUTPUT_SCHEMA,
    },
    reevaluation_triggers: {
      type: 'array',
      maxItems: TRADER_CONTRACT_LIMITS.maxConditions,
      items: CODEX_CONDITION_OUTPUT_SCHEMA,
    },
  },
});

/**
 * @param {string[]} issues
 * @param {string} message
 * @returns {{ valid: false, issues: string[] }}
 */
function invalid(issues, message) {
  return { valid: false, issues: issues.length > 0 ? issues : [message] };
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObjectValue(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reject unknown keys for a closed object.
 *
 * @param {Record<string, unknown>} input
 * @param {readonly string[]} allowed
 * @param {string} path
 * @param {string[]} issues
 */
function rejectUnknownKeys(input, allowed, path, issues) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      issues.push(`${path}.${key} is not part of the trader decision contract and is rejected`);
    }
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} issues
 * @returns {number | null}
 */
function optionalPositiveNumber(value, path, issues) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    issues.push(`${path} must be a finite number or null, got ${JSON.stringify(value)}`);
    return null;
  }
  if (value <= 0) {
    issues.push(`${path} must be > 0, got ${value}`);
    return null;
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {{ min?: number, max?: number }} range
 * @param {string[]} issues
 * @returns {number | null}
 */
function optionalNumberInRange(value, path, range, issues) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    issues.push(`${path} must be a finite number or null, got ${JSON.stringify(value)}`);
    return null;
  }
  if (range.min !== undefined && value < range.min) {
    issues.push(`${path} must be >= ${range.min}, got ${value}`);
    return null;
  }
  if (range.max !== undefined && value > range.max) {
    issues.push(`${path} must be <= ${range.max}, got ${value}`);
    return null;
  }
  return value;
}

/**
 * Validate the formalized trade plan.
 *
 * A rule that is `enabled` must carry usable parameters; a disabled rule may
 * carry nulls. This keeps the prompt honest without demanding filler numbers.
 *
 * @param {unknown} raw
 * @param {string} path
 * @param {string[]} issues
 * @returns {Readonly<object> | null}
 */
export function validateTradePlan(raw, path = 'trade_plan', issues = []) {
  if (!isPlainObjectValue(raw)) {
    issues.push(`${path} must be an object`);
    return null;
  }
  const input = /** @type {Record<string, unknown>} */ (raw);
  rejectUnknownKeys(input, TRADE_PLAN_FIELDS, path, issues);
  for (const field of TRADE_PLAN_FIELDS) {
    if (input[field] === undefined) issues.push(`${path}.${field} is required`);
  }

  const limits = TRADER_CONTRACT_LIMITS;

  /**
   * Validate one mechanical rule of the plan.
   *
   * @param {string} name
   * @param {readonly string[]} numericFields
   * @param {Record<string, { min?: number, max?: number }>} ranges
   * @param {readonly string[]} positiveFields fields that must be > 0 when enabled
   * @returns {Readonly<object> | null}
   */
  function rule(name, numericFields, ranges, positiveFields) {
    const node = input[name];
    const rulePath = `${path}.${name}`;
    if (!isPlainObjectValue(node)) {
      issues.push(`${rulePath} must be an object`);
      return null;
    }
    const object = /** @type {Record<string, unknown>} */ (node);
    rejectUnknownKeys(object, ['enabled', ...numericFields], rulePath, issues);
    if (typeof object.enabled !== 'boolean') {
      issues.push(`${rulePath}.enabled must be a boolean`);
      return null;
    }
    /** @type {Record<string, number | null>} */
    const numbers = {};
    for (const field of numericFields) {
      const fieldPath = `${rulePath}.${field}`;
      const before = issues.length;
      const value = optionalNumberInRange(object[field], fieldPath, ranges[field] ?? {}, issues);
      if (object.enabled === true && value !== null && positiveFields.includes(field) && value <= 0) {
        // A zero trigger would fire on the entry tick; a zero size would do
        // nothing. Both are malformed plans, not conservative ones.
        issues.push(`${fieldPath} must be > 0 when ${name}.enabled is true`);
      } else if (object.enabled === true && value === null && issues.length === before) {
        issues.push(`${fieldPath} is required when ${name}.enabled is true`);
      }
      numbers[field] = value;
    }
    return Object.freeze({ enabled: object.enabled, ...numbers });
  }

  const breakeven = rule(
    'breakeven',
    ['trigger_r', 'buffer_pct'],
    {
      trigger_r: { min: 0, max: limits.maxTriggerR },
      buffer_pct: { min: 0, max: limits.maxBufferPct },
    },
    ['trigger_r'],
  );
  const trailing = rule(
    'trailing',
    ['activation_r', 'distance_pct'],
    {
      activation_r: { min: 0, max: limits.maxTriggerR },
      distance_pct: { min: 0, max: limits.maxTrailDistancePct },
    },
    ['activation_r', 'distance_pct'],
  );
  const partialClose = rule(
    'partial_close',
    ['trigger_r', 'size_pct'],
    {
      trigger_r: { min: 0, max: limits.maxTriggerR },
      size_pct: { min: 0, max: 1 },
    },
    ['trigger_r', 'size_pct'],
  );

  // A 100 % "partial" close is a full close wearing the wrong name; the engine
  // would be executing `CLOSE` while the audit trail says `PARTIAL_CLOSE`.
  if (partialClose !== null && partialClose.enabled === true && partialClose.size_pct !== null && partialClose.size_pct >= 1) {
    issues.push(`${path}.partial_close.size_pct must be < 1 (use the CLOSE action for a full exit)`);
  }

  const maxHoldMinutes = input.max_hold_minutes;
  if (
    typeof maxHoldMinutes !== 'number' ||
    !Number.isInteger(maxHoldMinutes) ||
    maxHoldMinutes < limits.minMaxHoldMinutes ||
    maxHoldMinutes > limits.maxMaxHoldMinutes
  ) {
    issues.push(
      `${path}.max_hold_minutes must be an integer in [${limits.minMaxHoldMinutes}, ${limits.maxMaxHoldMinutes}], got ${JSON.stringify(maxHoldMinutes)}`,
    );
  }

  if (issues.length > 0) return null;
  return Object.freeze({
    breakeven: /** @type {any} */ (breakeven),
    trailing: /** @type {any} */ (trailing),
    partial_close: /** @type {any} */ (partialClose),
    max_hold_minutes: /** @type {number} */ (maxHoldMinutes),
  });
}

/**
 * Validate one condition entry against the closed condition vocabulary.
 *
 * @param {unknown} raw
 * @param {string} path
 * @param {string[]} issues
 * @returns {Readonly<object> | null}
 */
export function validateCondition(raw, path, issues = []) {
  if (!isPlainObjectValue(raw)) {
    issues.push(`${path} must be an object`);
    return null;
  }
  const input = /** @type {Record<string, unknown>} */ (raw);
  const kind = typeof input.kind === 'string' ? input.kind : null;
  if (kind === null || !CONDITION_KINDS.includes(kind)) {
    issues.push(`${path}.kind must be one of: ${CONDITION_KINDS.join(', ')} — got ${JSON.stringify(input.kind)}`);
    return null;
  }

  const pick = (allowed) => {
    // The Codex strict-output projection requires a flat shape because it
    // rejects oneOf. Irrelevant fields must therefore be present as null; they
    // remain rejected when populated, and normalised output keeps only fields
    // that the selected kind actually uses.
    const nullableIrrelevant = CODEX_CONDITION_OUTPUT_FIELDS.filter((field) => field !== 'kind' && !allowed.includes(field) && input[field] === null);
    rejectUnknownKeys(input, ['kind', ...allowed, ...nullableIrrelevant], path, issues);
    return allowed;
  };

  if (kind === CONDITION_KIND.PRICE_LEVEL_CROSS) {
    pick(['price', 'direction']);
    const price = optionalPositiveNumber(input.price, `${path}.price`, issues);
    const direction = input.direction;
    if (direction !== PRICE_DIRECTION.ABOVE && direction !== PRICE_DIRECTION.BELOW) {
      issues.push(`${path}.direction must be ABOVE or BELOW — got ${JSON.stringify(direction)}`);
    }
    return issues.length > 0 ? null : Object.freeze({ kind, price, direction });
  }

  if (kind === CONDITION_KIND.PRICE_MOVE_R) {
    pick(['r_multiple', 'direction']);
    const rMultiple = optionalNumberInRange(input.r_multiple, `${path}.r_multiple`, { min: 0, max: TRADER_CONTRACT_LIMITS.maxTriggerR }, issues);
    if (rMultiple === null) issues.push(`${path}.r_multiple is required`);
    const direction = input.direction;
    if (direction !== PRICE_DIRECTION.ADVERSE && direction !== PRICE_DIRECTION.FAVOURABLE) {
      issues.push(`${path}.direction must be ADVERSE or FAVOURABLE — got ${JSON.stringify(direction)}`);
    }
    return issues.length > 0 ? null : Object.freeze({ kind, r_multiple: rMultiple, direction });
  }

  if (kind === CONDITION_KIND.HOLDING_TIME) {
    pick(['minutes']);
    const minutes = input.minutes;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes <= 0 || minutes > 60 * 24 * 30) {
      issues.push(`${path}.minutes must be a positive integer of minutes, got ${JSON.stringify(minutes)}`);
      return null;
    }
    return Object.freeze({ kind, minutes });
  }

  if (kind === CONDITION_KIND.INDICATOR_THRESHOLD) {
    pick(['indicator', 'operator', 'value']);
    const indicator = input.indicator;
    if (!CONDITION_INDICATORS.includes(String(indicator))) {
      issues.push(`${path}.indicator must be one of: ${CONDITION_INDICATORS.join(', ')} — got ${JSON.stringify(indicator)}`);
    }
    const operator = input.operator;
    if (operator !== CONDITION_OPERATOR.ABOVE && operator !== CONDITION_OPERATOR.BELOW) {
      issues.push(`${path}.operator must be ABOVE or BELOW — got ${JSON.stringify(operator)}`);
    }
    const value = optionalNumberInRange(input.value, `${path}.value`, {}, issues);
    if (value === null) issues.push(`${path}.value is required`);
    return issues.length > 0 ? null : Object.freeze({ kind, indicator, operator, value });
  }

  // FUNDING_SIGN
  pick(['expected']);
  const expected = input.expected;
  if (expected !== FUNDING_SIGN.POSITIVE && expected !== FUNDING_SIGN.NEGATIVE) {
    issues.push(`${path}.expected must be POSITIVE or NEGATIVE — got ${JSON.stringify(expected)}`);
  }
  return issues.length > 0 ? null : Object.freeze({ kind, expected });
}

/**
 * @param {unknown} raw
 * @param {string} path
 * @param {string[]} issues
 * @returns {readonly object[]}
 */
function validateConditionList(raw, path, issues) {
  if (!Array.isArray(raw)) {
    issues.push(`${path} must be an array`);
    return Object.freeze([]);
  }
  if (raw.length > TRADER_CONTRACT_LIMITS.maxConditions) {
    issues.push(`${path} must contain at most ${TRADER_CONTRACT_LIMITS.maxConditions} conditions`);
    return Object.freeze([]);
  }
  const before = issues.length;
  const list = [];
  raw.forEach((entry, index) => {
    const validated = validateCondition(entry, `${path}[${index}]`, issues);
    if (validated !== null) list.push(validated);
  });
  if (issues.length > before) return Object.freeze([]);
  return Object.freeze(list);
}

/**
 * @param {unknown} raw
 * @param {string} path
 * @param {string[]} issues
 * @returns {Readonly<object> | null}
 */
function validatePositionSizeRequest(raw, path, issues) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObjectValue(raw)) {
    issues.push(`${path} must be an object or null`);
    return null;
  }
  const input = /** @type {Record<string, unknown>} */ (raw);
  rejectUnknownKeys(input, ['mode', 'value'], path, issues);
  const mode = typeof input.mode === 'string' ? input.mode : null;
  if (mode === null || !POSITION_SIZE_MODES.includes(mode)) {
    issues.push(`${path}.mode must be one of: ${POSITION_SIZE_MODES.join(', ')} — got ${JSON.stringify(input.mode)}`);
  }
  let value = null;
  if (typeof input.value !== 'number' || !Number.isFinite(input.value) || input.value <= 0) {
    issues.push(`${path}.value must be a finite number > 0, got ${JSON.stringify(input.value)}`);
  } else if (input.value > TRADER_CONTRACT_LIMITS.maxPositionSizeValue) {
    issues.push(`${path}.value must be <= ${TRADER_CONTRACT_LIMITS.maxPositionSizeValue}, got ${input.value}`);
  } else if (mode === POSITION_SIZE_MODE.RISK_PCT_OF_EQUITY && (input.value <= 0 || input.value > 100)) {
    issues.push(`${path}.value for RISK_PCT_OF_EQUITY must be a percentage in (0, 100], got ${input.value}`);
  } else {
    value = input.value;
  }
  if (issues.length > 0) return null;
  return Object.freeze({ mode, value });
}

/**
 * Validate a parsed decision against the contract. Fail-closed: any single
 * problem returns `valid: false` with every issue found, and never a partial
 * decision object.
 *
 * @param {unknown} raw
 * @param {{ expectedSnapshotId?: string | null }} [options]
 * @returns {{ valid: true, value: object } | { valid: false, issues: string[] }}
 */
export function validateTraderDecision(raw, options = {}) {
  /** @type {string[]} */
  const issues = [];
  if (!isPlainObjectValue(raw)) return invalid(issues, 'trader decision must be a JSON object');
  const input = /** @type {Record<string, unknown>} */ (raw);

  rejectUnknownKeys(input, TRADER_DECISION_FIELDS, 'decision', issues);
  for (const field of TRADER_DECISION_FIELDS) {
    if (input[field] === undefined) issues.push(`decision.${field} is required`);
  }
  if (issues.length > 0) return invalid(issues, 'trader decision is incomplete');

  // ── version pin ────────────────────────────────────────────────────────────
  if (input.schema_version !== TRADER_SCHEMA_VERSION) {
    issues.push(
      `decision.schema_version must be exactly ${JSON.stringify(TRADER_SCHEMA_VERSION)} — got ${JSON.stringify(input.schema_version)}`,
    );
  }

  // ── identity ───────────────────────────────────────────────────────────────
  const snapshotId = typeof input.snapshot_id === 'string' ? input.snapshot_id.trim() : '';
  if (snapshotId === '' || snapshotId.length > TRADER_CONTRACT_LIMITS.maxSnapshotIdLength) {
    issues.push('decision.snapshot_id must be a non-empty string echoed from the context');
  } else if (typeof options.expectedSnapshotId === 'string' && options.expectedSnapshotId !== '' && snapshotId !== options.expectedSnapshotId) {
    issues.push(
      `decision.snapshot_id ${JSON.stringify(snapshotId)} does not match the snapshot that was sent (${JSON.stringify(options.expectedSnapshotId)})`,
    );
  }

  const symbol = typeof input.symbol === 'string' ? input.symbol.trim().toUpperCase() : '';
  if (symbol === '' || symbol.length > TRADER_CONTRACT_LIMITS.maxSymbolLength || !/^[A-Z0-9]{2,32}$/.test(symbol)) {
    issues.push(`decision.symbol must be an upper-case instrument id (e.g. BTCUSDT), got ${JSON.stringify(input.symbol)}`);
  }

  // ── action ─────────────────────────────────────────────────────────────────
  const action = typeof input.action === 'string' ? input.action : '';
  if (!TRADER_ACTIONS.includes(action)) {
    issues.push(`decision.action must be one of: ${TRADER_ACTIONS.join(', ')} — got ${JSON.stringify(input.action)}`);
  }

  // ── prose + confidence ─────────────────────────────────────────────────────
  const rationale = typeof input.rationale === 'string' ? input.rationale.trim() : '';
  if (rationale === '') issues.push('decision.rationale must be a non-empty string');
  else if (rationale.length > TRADER_CONTRACT_LIMITS.maxRationaleLength) {
    issues.push(`decision.rationale must be at most ${TRADER_CONTRACT_LIMITS.maxRationaleLength} characters`);
  }

  const hypothesis = typeof input.hypothesis === 'string' ? input.hypothesis.trim() : '';
  if (hypothesis === '') issues.push('decision.hypothesis must be a non-empty string');
  else if (hypothesis.length > TRADER_CONTRACT_LIMITS.maxHypothesisLength) {
    issues.push(`decision.hypothesis must be at most ${TRADER_CONTRACT_LIMITS.maxHypothesisLength} characters`);
  }

  if (typeof input.confidence !== 'number' || !Number.isFinite(input.confidence)) {
    issues.push(`decision.confidence must be a finite number, got ${JSON.stringify(input.confidence)}`);
  } else if (input.confidence < 0 || input.confidence > 1) {
    issues.push(`decision.confidence must be within [0, 1], got ${input.confidence}`);
  }

  // ── optional-by-action numeric fields ──────────────────────────────────────
  const entryPrice = optionalPositiveNumber(input.entry_price, 'decision.entry_price', issues);
  const stopLoss = optionalPositiveNumber(input.stop_loss, 'decision.stop_loss', issues);
  const takeProfit = optionalPositiveNumber(input.take_profit, 'decision.take_profit', issues);

  /** @type {number | null} */
  let leverage = null;
  if (input.leverage !== undefined && input.leverage !== null) {
    if (
      typeof input.leverage !== 'number' ||
      !Number.isInteger(input.leverage) ||
      input.leverage < TRADER_CONTRACT_LIMITS.minLeverageAccepted ||
      input.leverage > TRADER_CONTRACT_LIMITS.maxLeverageAccepted
    ) {
      issues.push(
        `decision.leverage must be an integer in [${TRADER_CONTRACT_LIMITS.minLeverageAccepted}, ${TRADER_CONTRACT_LIMITS.maxLeverageAccepted}], got ${JSON.stringify(input.leverage)}`,
      );
    } else {
      leverage = input.leverage;
    }
  }

  /** @type {string | null} */
  let marginMode = null;
  if (input.margin_mode !== undefined && input.margin_mode !== null) {
    if (!TRADER_MARGIN_MODES.includes(String(input.margin_mode))) {
      issues.push(`decision.margin_mode must be ${TRADER_MARGIN_MODES.join('/')} — got ${JSON.stringify(input.margin_mode)}`);
    } else {
      marginMode = String(input.margin_mode);
    }
  }

  const closeFraction = optionalNumberInRange(input.close_fraction, 'decision.close_fraction', { min: 0, max: 1 }, issues);
  if (closeFraction !== null && closeFraction <= 0) {
    issues.push('decision.close_fraction must be > 0 (a zero-size close is not a close)');
  }

  const positionSizeRequest = validatePositionSizeRequest(input.position_size_request, 'decision.position_size_request', issues);

  /** @type {Readonly<object> | null} */
  let tradePlan = null;
  if (input.trade_plan !== undefined && input.trade_plan !== null) {
    const before = issues.length;
    tradePlan = validateTradePlan(input.trade_plan, 'decision.trade_plan', issues);
    if (issues.length > before) tradePlan = null;
  }

  const invalidationConditions = validateConditionList(input.invalidation_conditions, 'decision.invalidation_conditions', issues);
  const reevaluationTriggers = validateConditionList(input.reevaluation_triggers, 'decision.reevaluation_triggers', issues);

  // ── per-action requirements ────────────────────────────────────────────────
  if (TRADER_ACTIONS.includes(action)) {
    const isEntry = ENTRY_ACTIONS.includes(action);
    /** Fields that must be null for this action. */
    /** @type {string[]} */
    const forbidden = [];
    /** @type {string[]} */
    const required = [];

    if (isEntry) {
      required.push('entry_price', 'stop_loss', 'take_profit', 'leverage', 'margin_mode', 'position_size_request', 'trade_plan');
      forbidden.push('close_fraction');
    } else if (action === TRADER_ACTION.UPDATE_SL) {
      required.push('stop_loss');
      forbidden.push('entry_price', 'take_profit', 'leverage', 'margin_mode', 'position_size_request', 'close_fraction');
    } else if (action === TRADER_ACTION.UPDATE_TP) {
      required.push('take_profit');
      forbidden.push('entry_price', 'stop_loss', 'leverage', 'margin_mode', 'position_size_request', 'close_fraction');
    } else if (action === TRADER_ACTION.PARTIAL_CLOSE) {
      required.push('close_fraction');
      forbidden.push('entry_price', 'stop_loss', 'take_profit', 'leverage', 'margin_mode', 'position_size_request');
    } else {
      // NO_TRADE / HOLD / CLOSE carry no order-shaped numbers at all.
      forbidden.push('entry_price', 'stop_loss', 'take_profit', 'leverage', 'margin_mode', 'position_size_request', 'close_fraction');
    }

    // A trade plan only comes with an entry; otherwise the running plan stands.
    if (!isEntry && tradePlan !== null) {
      issues.push(`decision.action ${action} must not carry a trade_plan (a plan is established by an entry)`);
    }
    if (isEntry) {
      if (invalidationConditions.length === 0) {
        issues.push('decision.invalidation_conditions must contain at least one condition for an entry');
      }
      if (reevaluationTriggers.length === 0) {
        issues.push('decision.reevaluation_triggers must contain at least one trigger for an entry');
      }
      if (marginMode !== null && marginMode !== TRADER_MARGIN_MODE.ISOLATED) {
        issues.push(`decision.margin_mode must be ISOLATED for an entry, got ${JSON.stringify(marginMode)}`);
      }
    }

    const present = {
      entry_price: entryPrice,
      stop_loss: stopLoss,
      take_profit: takeProfit,
      leverage,
      margin_mode: marginMode,
      position_size_request: positionSizeRequest,
      close_fraction: closeFraction,
    };
    for (const field of required) {
      if (present[field] === null || present[field] === undefined) {
        // `trade_plan` has no entry in `present`; its own validator already
        // reported a missing/invalid plan.
        if (field === 'trade_plan') {
          if (tradePlan === null) issues.push(`decision.trade_plan is required for ${action}`);
        } else {
          issues.push(`decision.${field} is required for ${action}`);
        }
      }
    }
    for (const field of forbidden) {
      if (present[field] !== null && present[field] !== undefined) {
        issues.push(`decision.${field} must be null for ${action} (got ${JSON.stringify(present[field])})`);
      }
    }

    // Geometry: the stop and the target must sit on the correct side of the
    // entry. A "long" whose stop is above its entry is a short in disguise and
    // is refused rather than reinterpreted.
    if (isEntry && entryPrice !== null && stopLoss !== null && takeProfit !== null) {
      if (action === TRADER_ACTION.ENTER_LONG) {
        if (!(stopLoss < entryPrice)) {
          issues.push(`ENTER_LONG requires stop_loss (${stopLoss}) < entry_price (${entryPrice})`);
        }
        if (!(takeProfit > entryPrice)) {
          issues.push(`ENTER_LONG requires take_profit (${takeProfit}) > entry_price (${entryPrice})`);
        }
      } else {
        if (!(stopLoss > entryPrice)) {
          issues.push(`ENTER_SHORT requires stop_loss (${stopLoss}) > entry_price (${entryPrice})`);
        }
        if (!(takeProfit < entryPrice)) {
          issues.push(`ENTER_SHORT requires take_profit (${takeProfit}) < entry_price (${entryPrice})`);
        }
      }
    }
  }

  if (issues.length > 0) return invalid(issues, 'trader decision is invalid');

  return {
    valid: true,
    value: Object.freeze({
      schema_version: TRADER_SCHEMA_VERSION,
      snapshot_id: snapshotId,
      symbol,
      action,
      rationale,
      hypothesis,
      confidence: /** @type {number} */ (input.confidence),
      entry_price: entryPrice,
      stop_loss: stopLoss,
      take_profit: takeProfit,
      leverage,
      margin_mode: marginMode,
      position_size_request: positionSizeRequest,
      close_fraction: closeFraction,
      trade_plan: tradePlan,
      invalidation_conditions: invalidationConditions,
      reevaluation_triggers: reevaluationTriggers,
    }),
  };
}

/**
 * Parse the model's textual answer into a JSON object.
 *
 * Strict on purpose (`parseStrictJson`): duplicate keys, a byte-order mark,
 * trailing content, invalid UTF-8 or a Markdown fence are all refusals. The same
 * posture as the analysis path — guessing at a model's intent is exactly what
 * fail-closed validation exists to prevent.
 *
 * @param {unknown} raw text returned by the model, or an already-parsed object
 * @param {{ maxBytes?: number, label?: string }} [options]
 * @returns {{ ok: true, value: object } | { ok: false, issues: string[] }}
 */
export function parseTraderResponse(raw, options = {}) {
  if (isPlainObjectValue(raw)) return { ok: true, value: /** @type {object} */ (raw) };
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, issues: ['model response is not a non-empty JSON string'] };
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = parseStrictJson(raw, {
      label: options.label ?? 'trader-decision',
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    });
  } catch (error) {
    if (error instanceof StrictJsonError) {
      return { ok: false, issues: [`model response is not strict JSON (${error.code ?? STRICT_JSON_CODE.INVALID})`] };
    }
    return { ok: false, issues: ['model response could not be parsed'] };
  }
  if (!isPlainObjectValue(parsed)) return { ok: false, issues: ['model response must be a JSON object'] };
  return { ok: true, value: /** @type {object} */ (parsed) };
}

/**
 * Build the final, frozen decision object.
 *
 * Provenance is supplied by the caller — never by the model — so a decision is
 * always attributable to the call that produced it, and `snapshot_id` is
 * re-checked here so that no caller can skip the binding.
 *
 * @param {object} value output of `validateTraderDecision`
 * @param {{
 *   decisionId: string,
 *   provider: string,
 *   modelId: string,
 *   receivedAt: number,
 *   expectedSnapshotId?: string | null,
 * }} stamp
 * @returns {Readonly<object>}
 * @throws {ValidationError} when the stamp is incomplete or the snapshot binding does not hold
 */
export function finalizeTraderDecision(value, stamp) {
  if (!isPlainObjectValue(value)) {
    throw new ValidationError('finalizeTraderDecision requires a validated decision object', { details: { field: 'value' } });
  }
  const decision = /** @type {Record<string, unknown>} */ (value);
  const input = stamp ?? {};
  for (const field of ['decisionId', 'provider', 'modelId']) {
    if (typeof input[field] !== 'string' || input[field].trim() === '') {
      throw new ValidationError(`finalizeTraderDecision requires a non-empty ${field}`, { details: { field } });
    }
  }
  if (typeof input.receivedAt !== 'number' || !Number.isFinite(input.receivedAt)) {
    throw new ValidationError('finalizeTraderDecision requires a finite receivedAt', { details: { field: 'receivedAt' } });
  }
  if (
    typeof input.expectedSnapshotId === 'string' &&
    input.expectedSnapshotId !== '' &&
    decision.snapshot_id !== input.expectedSnapshotId
  ) {
    throw new ValidationError('decision snapshot_id does not match the snapshot it answered', {
      details: {
        field: 'snapshot_id',
        expected: input.expectedSnapshotId,
        actual: decision.snapshot_id ?? null,
      },
    });
  }

  return Object.freeze({
    schema_version: TRADER_SCHEMA_VERSION,
    decision_id: input.decisionId.trim(),
    provider: input.provider.trim(),
    model_id: input.modelId.trim(),
    received_at: input.receivedAt,
    snapshot_id: decision.snapshot_id,
    symbol: decision.symbol,
    action: decision.action,
    rationale: decision.rationale,
    hypothesis: decision.hypothesis,
    confidence: decision.confidence,
    entry_price: decision.entry_price ?? null,
    stop_loss: decision.stop_loss ?? null,
    take_profit: decision.take_profit ?? null,
    leverage: decision.leverage ?? null,
    margin_mode: decision.margin_mode ?? null,
    position_size_request: decision.position_size_request ?? null,
    close_fraction: decision.close_fraction ?? null,
    trade_plan: decision.trade_plan ?? null,
    invalidation_conditions: Object.freeze([...(/** @type {object[]} */ (decision.invalidation_conditions ?? []))]),
    reevaluation_triggers: Object.freeze([...(/** @type {object[]} */ (decision.reevaluation_triggers ?? []))]),
  });
}

/**
 * The symbol a decision names, normalized the way the context normalizes
 * symbols (trimmed, upper case), or null when it names none.
 *
 * @param {unknown} decision
 * @returns {string | null}
 */
export function decisionSymbol(decision) {
  if (decision === null || typeof decision !== 'object') return null;
  const symbol = /** @type {any} */ (decision).symbol;
  if (typeof symbol !== 'string') return null;
  const normalized = symbol.trim().toUpperCase();
  return normalized === '' ? null : normalized;
}

/**
 * Guard used by the seam: a decision must name a symbol the model was actually
 * given.
 *
 * `expected` is either the single symbol that was asked about or the list of
 * symbols the context carried. Accepting none of them is the difference between
 * "the model answered about a symbol" and "the model answered about an
 * instrument that had no data, no precision limits and nothing the Risk Engine
 * could price".
 *
 * @param {unknown} decision
 * @param {string | readonly string[] | null | undefined} expected
 * @returns {boolean}
 */
export function decisionMatchesSymbol(decision, expected) {
  const actual = decisionSymbol(decision);
  if (actual === null) return false;
  if (typeof expected === 'string') return expected.trim().toUpperCase() === actual;
  if (!Array.isArray(expected)) return false;
  return expected.some((symbol) => typeof symbol === 'string' && symbol.trim().toUpperCase() === actual);
}
