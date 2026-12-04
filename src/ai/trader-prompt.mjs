/**
 * Trader prompt assembly (Stage B1.1, ARCHITECTURE.md §3 and §5).
 *
 * The prompt is built from exactly two things and nothing else:
 *   - the system message: the Trader's role, the closed output contract, and the
 *     *relevant* Skills. No tool schemas, no MCP dumps, no chat history;
 *   - the user message: the compact context (`ai/trader-context`) plus the
 *     current position/plan state, if any.
 *
 * There is NO history accumulation. Every call is independent: nothing in this
 * module keeps state between calls, and the user payload is a pure function of
 * its arguments. That is what makes a decision attributable to one snapshot and
 * one position state (and what §5 "stateless calls" requires).
 *
 * Skill text is supplied by the caller from the existing skill packages
 * (`src/ai/skills/*`); this module only bounds and renders it. A skill that
 * pushes the system message past its budget is a hard error, not a silent
 * truncation — a half-quoted instruction is worse than none.
 *
 * @module ai/trader-prompt
 */
import { ConfigError } from '../config/config-error.mjs';
import { assertNoSecretFields } from './prompts.mjs';
import { TRADER_ACTIONS } from './trader-contract.mjs';

/** Prompt version recorded with every decision (§5 cost accounting, §38). */
export const TRADER_PROMPT_VERSION = 'trader-decision-v1';

/** Maximum number of skills folded into one system message. */
export const MAX_TRADER_SKILLS = 3;

/** Hard budget for the rendered skill section of the system message. */
export const MAX_TRADER_SKILL_BYTES = 6 * 1024;

/**
 * The role and the output contract, in one place.
 *
 * It repeats what the machine enforces, because a model that is told the rules
 * produces fewer rejects — and the validator, not this text, remains the
 * authority.
 */
export const TRADER_SYSTEM_PROMPT = Object.freeze(
  [
    'You are the Trader of a deterministic trading system. You decide; the engine executes.',
    'You never place orders, never size a position and never set the account\'s leverage:',
    'you PROPOSE an entry, a stop, a target, a leverage request and a size request, and the',
    'deterministic Risk Engine accepts, reduces or rejects them.',
    '',
    'Answer with ONE JSON object and nothing else — no prose, no Markdown fences, no comments.',
    'Every field below is mandatory; use null for a field your action does not use.',
    'Unknown fields or unknown enum values are rejected by the validator, and a rejected',
    'decision is NO TRADE.',
    '',
    'Fields:',
    `- schema_version: "1"`,
    '- snapshot_id: the exact snapshot_id from the context you were given (echoed, not invented)',
    '- symbol: the instrument this decision is about (upper case, from the context)',
    `- action: one of ${TRADER_ACTIONS.join(', ')}`,
    '- rationale: short, concrete reasoning (max 2000 chars)',
    '- hypothesis: the falsifiable statement your decision bets on (max 1000 chars)',
    '- confidence: number in [0, 1]',
    '- entry_price, stop_loss, take_profit: prices. Required for an entry, otherwise null',
    '- leverage: integer. Required for an entry, otherwise null',
    '- margin_mode: "ISOLATED". Required for an entry, otherwise null',
    '- position_size_request: {mode, value} — RISK_PCT_OF_EQUITY | FIXED_MARGIN_USD | FIXED_NOTIONAL_USD',
    '- close_fraction: number in (0, 1). Required for PARTIAL_CLOSE, otherwise null',
    '- trade_plan: required for an entry, null for every other action',
    '- invalidation_conditions: array of conditions that kill the hypothesis',
    '- reevaluation_triggers: array of conditions that require a fresh decision',
    '',
    'Geometry is enforced: ENTER_LONG needs stop_loss < entry_price < take_profit;',
    'ENTER_SHORT needs take_profit < entry_price < stop_loss.',
    '',
    'Scalp methodology: entry timeframes are M1/M3/M5; M15/H1/H4 are context only. Do NOT require all timeframes to agree.',
    'Consider only an observable setup: momentum continuation, pullback entry, breakout, breakout retest, level bounce, or range trade.',
    'For every entry rationale name the setup, the observed trigger/level, invalidation beyond that level, and why the target exceeds spread + fees + slippage supplied in context.',
    'Continuation requires fresh directional structure and volume; pullback/retest requires a hold or rejection at the named level; breakout requires a close beyond level and volume; bounce requires rejection; range requires both observable boundaries.',
    'If candles, levels, volume, spread, liquidity, fee/slippage assumption, or price structure are unavailable, call them unavailable; never invent them. Return NO_TRADE when missing data prevents defensible post-cost geometry.',
    'NO_TRADE is normal. Do not chase extended moves and do not infer support/resistance from indicators alone.',
    '',
    'trade_plan (all four keys required):',
    '  breakeven:     {enabled, trigger_r, buffer_pct}  move the stop to the fee-aware break-even',
    '                 once the trade is trigger_r × initial risk in profit',
    '  trailing:      {enabled, activation_r, distance_pct} trail the stop at distance_pct of price',
    '                 after activation_r × initial risk in profit',
    '  partial_close: {enabled, trigger_r, size_pct}    close size_pct of the position at trigger_r R',
    '  max_hold_minutes: integer, the time stop for this trade',
    '',
    'Conditions are objects with a closed "kind". Include every listed condition key;',
    'use null for keys that do not apply to the chosen kind:',
    '  {kind: "PRICE_LEVEL_CROSS", direction: "ABOVE"|"BELOW", price}',
    '  {kind: "PRICE_MOVE_R", direction: "ADVERSE"|"FAVOURABLE", r_multiple}',
    '  {kind: "HOLDING_TIME", minutes}',
    '  {kind: "INDICATOR_THRESHOLD", indicator: "RSI_14"|"ATR_PCT"|"EMA_TREND", operator: "ABOVE"|"BELOW", value}',
    '  {kind: "FUNDING_SIGN", expected: "POSITIVE"|"NEGATIVE"}',
    '',
    'If the context does not justify a trade, answer action NO_TRADE with a high-level reason.',
    'If you already hold a position and nothing should change, answer HOLD.',
  ].join('\n'),
);

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Project a running position into the bounded shape the model may see.
 *
 * `quantity`, `notional`, `leverage` and account identifiers are deliberately
 * dropped: the model must not reason from a size it is not allowed to choose.
 *
 * @param {object | null | undefined} position
 * @param {number | undefined} [nowMs] clock value for `held_minutes`; when absent the
 *   field is null rather than read from the ambient clock
 * @returns {Readonly<object> | null}
 */
export function sanitizeTraderPosition(position, nowMs) {
  if (position === null || position === undefined || typeof position !== 'object') return null;
  const input = /** @type {Record<string, unknown>} */ (position);
  if (typeof input.symbol !== 'string' || input.symbol.trim() === '') return null;
  const side = input.side === 'LONG' || input.side === 'SHORT' ? input.side : null;
  const openedAt = finiteOrNull(input.openedAt);
  const clockValue = finiteOrNull(nowMs);
  const plan = input.tradePlan ?? input.trade_plan ?? null;
  const indicators = input.indicators;
  return Object.freeze({
    symbol: input.symbol.trim().toUpperCase(),
    side,
    entry_price: finiteOrNull(input.entryPrice),
    initial_stop_loss: finiteOrNull(input.initialStopLoss),
    stop_loss: finiteOrNull(input.stopLoss),
    take_profit: finiteOrNull(input.takeProfit),
    current_price: finiteOrNull(input.currentPrice),
    funding_rate: finiteOrNull(input.fundingRate),
    opened_at: openedAt === null ? null : new Date(openedAt).toISOString(),
    held_minutes:
      openedAt === null || clockValue === null ? null : Math.max(0, Math.floor((clockValue - openedAt) / 60000)),
    breakeven_applied: input.breakevenApplied === true,
    trailing_active: input.trailingActive === true,
    partial_closed: input.partialClosed === true,
    remaining_fraction: finiteOrNull(input.remainingFraction),
    trade_plan: plan !== null && typeof plan === 'object' ? plan : null,
    invalidation_conditions: Array.isArray(input.invalidationConditions)
      ? Object.freeze([...input.invalidationConditions])
      : Object.freeze([]),
    reevaluation_triggers: Array.isArray(input.reevaluationTriggers)
      ? Object.freeze([...input.reevaluationTriggers])
      : Object.freeze([]),
    indicators: indicators !== null && typeof indicators === 'object' ? Object.freeze({ ...indicators }) : null,
  });
}

/**
 * Render the caller-supplied skills into the bounded skill section.
 *
 * @param {readonly {id: string, version?: string, instructions: string}[]} skills
 * @returns {string}
 */
export function renderSkillSection(skills) {
  if (!Array.isArray(skills) || skills.length === 0) return '';
  if (skills.length > MAX_TRADER_SKILLS) {
    throw new ConfigError(`a trader prompt accepts at most ${MAX_TRADER_SKILLS} skills, got ${skills.length}`, {
      field: 'skills',
    });
  }
  /** @type {string[]} */
  const blocks = [];
  for (const skill of skills) {
    if (skill === null || typeof skill !== 'object') {
      throw new ConfigError('a trader skill must be an object', { field: 'skills' });
    }
    const id = typeof skill.id === 'string' ? skill.id.trim() : '';
    const instructions = typeof skill.instructions === 'string' ? skill.instructions.trim() : '';
    if (id === '' || instructions === '') {
      throw new ConfigError('a trader skill requires a non-empty id and instructions', { field: 'skills' });
    }
    const version = typeof skill.version === 'string' && skill.version.trim() !== '' ? skill.version.trim() : 'unversioned';
    blocks.push(`## Skill ${id}@${version}\n${instructions}`);
  }
  const rendered = blocks.join('\n\n');
  if (Buffer.byteLength(rendered, 'utf8') > MAX_TRADER_SKILL_BYTES) {
    throw new ConfigError(`trader skill section exceeds ${MAX_TRADER_SKILL_BYTES} bytes`, { field: 'skills' });
  }
  return rendered;
}

/**
 * Assemble the two-message prompt for one stateless decision.
 *
 * @param {{
 *   context: object,
 *   position?: object | null,
 *   skills?: readonly {id: string, version?: string, instructions: string}[],
 *   now?: number,
 * }} input
 * @returns {Readonly<{ version: string, system: string, user: string, system_bytes: number, user_bytes: number }>}
 * @throws {ConfigError} when the payload is malformed or carries secret-looking fields
 */
export function buildTraderPrompt(input) {
  if (input === null || typeof input !== 'object') {
    throw new ConfigError('buildTraderPrompt requires an input object');
  }
  const context = input.context;
  if (context === null || typeof context !== 'object' || Array.isArray(context)) {
    throw new ConfigError('buildTraderPrompt requires a context object', { field: 'context' });
  }
  if (typeof context.snapshot_id !== 'string' || context.snapshot_id === '') {
    throw new ConfigError('the trader context must carry a snapshot_id', { field: 'context.snapshot_id' });
  }

  const skillSection = renderSkillSection(input.skills ?? []);
  const system = skillSection === '' ? TRADER_SYSTEM_PROMPT : `${TRADER_SYSTEM_PROMPT}\n\n${skillSection}`;

  const position = sanitizeTraderPosition(input.position, input.now);
  const userPayload = {
    snapshot: context,
    position,
  };
  assertNoSecretFields(userPayload, 'trader');

  const user = JSON.stringify(userPayload);
  return Object.freeze({
    version: TRADER_PROMPT_VERSION,
    system,
    user,
    system_bytes: Buffer.byteLength(system, 'utf8'),
    user_bytes: Buffer.byteLength(user, 'utf8'),
  });
}
