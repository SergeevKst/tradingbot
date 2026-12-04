import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadTraderSkills, TRADER_SKILL_IDS } from '../src/ai/trader-skills.mjs';
import { buildTraderPrompt } from '../src/ai/trader-prompt.mjs';
import { buildTraderContext } from '../src/ai/trader-context.mjs';
import { multiTimeframeSnapshot } from './fixtures/trader-context-snapshot.mjs';

test('Trader skill inventory: existing current skills are loaded into an assembled outbound request', async () => {
  const skills = await loadTraderSkills({ rootDir: process.cwd() });
  assert.deepEqual(skills.map((skill) => skill.id), TRADER_SKILL_IDS);
  const context = buildTraderContext({ snapshots: [multiTimeframeSnapshot({ symbol: 'BTCUSDT', price: 86000 })], now: () => 1_767_225_600_000 });
  const prompt = buildTraderPrompt({ context, skills, now: 1_767_225_600_000 });
  for (const id of TRADER_SKILL_IDS) assert.match(prompt.system, new RegExp(`## Skill ${id.replace('.', '\\.')}`));
  assert.match(prompt.system, /Scalp methodology/);
  assert.equal(/api[_-]?key|secret/i.test(prompt.system), false);
});
