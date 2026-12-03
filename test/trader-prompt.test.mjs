/**
 * Trader prompt assembly — Stage B1.1 ("system prompt = role + relevant Skills
 * only; user payload = compact context + current position/plan state if any. No
 * chat history accumulation").
 *
 * These tests pin what the model is allowed to see and what it is not: no
 * credentials, no quantity, no history, no MCP tool dump, and a skill section
 * that is bounded rather than silently truncated.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_TRADER_SKILL_BYTES,
  MAX_TRADER_SKILLS,
  TRADER_PROMPT_VERSION,
  TRADER_SYSTEM_PROMPT,
  buildTraderPrompt,
  renderSkillSection,
  sanitizeTraderPosition,
} from '../src/ai/trader-prompt.mjs';
import { buildTraderContext } from '../src/ai/trader-context.mjs';
import { ConfigError } from '../src/config/config-error.mjs';
import { multiTimeframeSnapshot } from './fixtures/trader-context-snapshot.mjs';

const NOW = 1_767_225_600_000;
const CONTEXT = buildTraderContext({
  snapshots: [multiTimeframeSnapshot({ symbol: 'BTCUSDT', price: 86000, turnover24hUsd: 9e9 })],
  now: () => NOW,
});

const POSITION = Object.freeze({
  symbol: 'BTCUSDT',
  side: 'LONG',
  entryPrice: 86000,
  initialStopLoss: 85500,
  stopLoss: 86040,
  takeProfit: 87200,
  currentPrice: 86400,
  openedAt: NOW - 45 * 60000,
  breakevenApplied: true,
  trailingActive: false,
  partialClosed: false,
  remainingFraction: 1,
  fundingRate: 0.00012,
  indicators: { RSI_14: 58, ATR_PCT: 0.6, EMA_TREND: 0.2 },
  invalidationConditions: [{ kind: 'PRICE_LEVEL_CROSS', direction: 'BELOW', price: 85500 }],
  reevaluationTriggers: [{ kind: 'HOLDING_TIME', minutes: 60 }],
  tradePlan: { max_hold_minutes: 240 },
  // Deliberately present in the raw position: the projection must drop it.
  quantity: 0.25,
  notionalUsd: 21600,
  leverage: 2,
});

test('TRADER PROMPT: the system message states the role, the vocabulary and no tool surface', () => {
  const prompt = buildTraderPrompt({ context: CONTEXT, now: NOW });
  assert.equal(prompt.version, TRADER_PROMPT_VERSION);

  for (const action of ['ENTER_LONG', 'ENTER_SHORT', 'NO_TRADE', 'HOLD', 'UPDATE_SL', 'UPDATE_TP', 'PARTIAL_CLOSE', 'CLOSE']) {
    assert.ok(prompt.system.includes(action), `the contract must name ${action}`);
  }
  assert.ok(prompt.system.includes('never place orders'));
  assert.ok(prompt.system.includes('trade_plan'));
  // No MCP/tool dump, no chat scaffolding: ARCHITECTURE.md §5.
  assert.equal(/tool_call|function_call|mcp|available tools/i.test(prompt.system), false);
  assert.equal(/conversation|history|previous messages/i.test(prompt.system), false);
});

test('TRADER PROMPT: the user payload is the snapshot plus the position, nothing else', () => {
  const prompt = buildTraderPrompt({ context: CONTEXT, position: POSITION, now: NOW });
  const payload = JSON.parse(prompt.user);
  assert.deepEqual(Object.keys(payload).sort(), ['position', 'snapshot']);
  assert.equal(payload.snapshot.snapshot_id, CONTEXT.snapshot_id);
  assert.equal(payload.position.symbol, 'BTCUSDT');
  assert.equal(payload.position.side, 'LONG');
  assert.equal(payload.position.held_minutes, 45);
  assert.equal(payload.position.breakeven_applied, true);
});

test('TRADER PROMPT: the position projection drops every sizing field', () => {
  const position = sanitizeTraderPosition(POSITION, NOW);
  assert.equal('quantity' in position, false);
  assert.equal('notionalUsd' in position, false);
  assert.equal('leverage' in position, false);
  const serialized = JSON.stringify(position);
  assert.equal(serialized.includes('quantity'), false);
  assert.equal(serialized.includes('0.25'), false);
});

test('TRADER PROMPT: no secret-looking context field can be rendered', () => {
  const leaky = {
    ...CONTEXT,
    symbols: [{ ...CONTEXT.symbols[0], api_key: 'sk-live-abcdefgh' }],
  };
  assert.throws(() => buildTraderPrompt({ context: leaky, now: NOW }), (error) => error instanceof ConfigError && /secret-looking/.test(error.message));

  assert.throws(
    () => buildTraderPrompt({ context: { ...CONTEXT, secret_note: 'hunter2' }, now: NOW }),
    /secret-looking/,
  );
});

test('TRADER PROMPT: a context without a snapshot id is refused', () => {
  assert.throws(() => buildTraderPrompt({ context: { symbols: [] }, now: NOW }), /must carry a snapshot_id/);
  assert.throws(() => buildTraderPrompt({ context: null }), /requires a context object/);
  assert.throws(() => buildTraderPrompt(null), /requires an input object/);
});

test('TRADER PROMPT: skills are rendered into the system message, bounded and versioned', () => {
  const skills = [
    { id: 'trading.monitor', version: '1.0.0', instructions: 'Watch for failed breakouts.' },
    { id: 'trading.guard', version: '1.0.0', instructions: 'Never average into a loser.' },
  ];
  const prompt = buildTraderPrompt({ context: CONTEXT, skills, now: NOW });
  assert.ok(prompt.system.includes('## Skill trading.monitor@1.0.0'));
  assert.ok(prompt.system.includes('Never average into a loser.'));
  assert.ok(prompt.system.startsWith(TRADER_SYSTEM_PROMPT));

  assert.equal(renderSkillSection([]), '');
  assert.throws(() => renderSkillSection(new Array(MAX_TRADER_SKILLS + 1).fill({ id: 'a', instructions: 'b' })), /at most/);
  assert.throws(() => renderSkillSection([{ id: '', instructions: 'b' }]), /non-empty id/);
  assert.throws(
    () => renderSkillSection([{ id: 'big', instructions: 'x'.repeat(MAX_TRADER_SKILL_BYTES + 1) }]),
    /exceeds/,
  );
});

test('TRADER PROMPT: identical inputs give identical prompts, different positions do not', () => {
  const first = buildTraderPrompt({ context: CONTEXT, position: POSITION, now: NOW });
  const second = buildTraderPrompt({ context: CONTEXT, position: POSITION, now: NOW });
  assert.equal(first.user, second.user);

  const other = buildTraderPrompt({
    context: CONTEXT,
    position: { ...POSITION, currentPrice: 86800 },
    now: NOW,
  });
  assert.notEqual(other.user, first.user);
  // The instructions do not change with the payload — there is no history
  // appended to them.
  assert.equal(other.system, first.system);
});

test('TRADER PROMPT: a position on another instrument is projected as given, and no plan state is invented', () => {
  const bare = sanitizeTraderPosition({ symbol: 'ethusdt', side: 'SHORT' }, NOW);
  assert.equal(bare.symbol, 'ETHUSDT');
  assert.equal(bare.side, 'SHORT');
  assert.equal(bare.trade_plan, null);
  assert.deepEqual(bare.invalidation_conditions, []);
  assert.equal(bare.held_minutes, null);
  assert.equal(sanitizeTraderPosition(null), null);
  assert.equal(sanitizeTraderPosition({ side: 'LONG' }), null);
});
