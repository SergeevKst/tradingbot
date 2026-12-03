import { test } from 'node:test';
import assert from 'node:assert/strict';

import { budgetRefusal, replayEngineBudget } from '../src/ai/engine-budget.mjs';
import { JOURNAL_EVENT } from '../src/state/journal.mjs';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

function call(at, cost) {
  return { eventType: JOURNAL_EVENT.AI_DECISION_CALL, timestamp: new Date(at).toISOString(), metadata: { cost } };
}

test('ENGINE BUDGET: journal replay carries spent calls across restart and excludes local estimates', () => {
  const budget = replayEngineBudget([
    call(NOW - 1_000, { spent: true, input: 12, output: 8 }),
    call(NOW - 2_000, { spent: false, estimated: true, input: 999, output: 999 }),
    call(NOW - 2 * 3_600_000, { spent: true, input: 2, output: 3 }),
  ], NOW);
  assert.deepEqual(budget, { hourlyCalls: 1, dailyCalls: 2, dailyCost: 25 });
  assert.equal(budgetRefusal(budget, { maxCallsPerHour: 1 }), 'HOURLY_CALL_CAP');
  assert.equal(budgetRefusal(budget, { maxCallsPerHour: 2, maxCallsPerDay: 2 }), 'DAILY_CALL_CAP');
  assert.equal(budgetRefusal(budget, { maxCallsPerHour: 2, maxCallsPerDay: 3, maxCostPerDay: 25 }), 'DAILY_COST_CAP');
});
