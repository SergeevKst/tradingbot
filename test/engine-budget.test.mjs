import { test } from 'node:test';
import assert from 'node:assert/strict';

import { budgetRefusal, normalizeCallPurpose, replayEngineBudget, CALL_PURPOSE } from '../src/ai/engine-budget.mjs';
import { JOURNAL_EVENT } from '../src/state/journal.mjs';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

function call(at, cost, extra = {}) {
  return { eventType: JOURNAL_EVENT.AI_DECISION_CALL, timestamp: new Date(at).toISOString(), metadata: { cost, ...extra } };
}

test('ENGINE BUDGET: journal replay carries spent calls across restart and excludes local estimates', () => {
  const budget = replayEngineBudget([
    call(NOW - 1_000, { spent: true, input: 12, output: 8 }),
    call(NOW - 2_000, { spent: false, estimated: true, input: 999, output: 999 }),
    call(NOW - 2 * 3_600_000, { spent: true, input: 2, output: 3 }),
  ], NOW);
  // Unlabeled legacy records fold into the OPS lane (fail-closed default).
  assert.deepEqual(budget, { hourlyCalls: 1, dailyCalls: 2, dailyCost: 25, estimatedDailyCost: 25, actualDailyCost: 25, opsCalls: 2, testCalls: 0, entryCalls: 2, lastEntryCallAt: NOW - 1_000 });
  assert.equal(budgetRefusal(budget, { maxCallsPerHour: 1 }), 'HOURLY_CALL_CAP');
  assert.equal(budgetRefusal(budget, { maxCallsPerHour: 2, maxCallsPerDay: 2 }), 'DAILY_CALL_CAP');
  assert.equal(budgetRefusal(budget, { maxCallsPerHour: 2, maxCallsPerDay: 3, maxCostPerDay: 25 }), 'DAILY_COST_CAP');
});

test('BUDGET v1.3: provider actual telemetry is audited but cannot shrink the approved estimated-token envelope', () => {
  const budget = replayEngineBudget([
    call(NOW - 1_000, {
      spent: true,
      input: 18_000,
      output: 300,
      estimate_input: 1_400,
      estimate_output: 80,
      actual_input: 18_000,
      actual_output: 300,
    }),
  ], NOW);
  assert.equal(budget.dailyCost, 1_480, 'admission uses the documented estimated-token envelope');
  assert.equal(budgetRefusal(budget, { maxCostPerDay: 1_480 }), 'DAILY_COST_CAP');
});

test('BUDGET v1.4: admission refuses the next assembled estimate before it would cross the cap', () => {
  const budget = replayEngineBudget([
    call(NOW - 1_000, { spent: true, estimate_input: 900, estimate_output: 0, actual_input: 9_000, actual_output: 10 }),
  ], NOW);
  assert.equal(budget.estimatedDailyCost, 900);
  assert.equal(budget.actualDailyCost, 9_010);
  assert.equal(budgetRefusal(budget, { maxCostPerDay: 1_000 }, { nextEstimatedCost: 101 }), 'DAILY_COST_CAP');
  assert.equal(budgetRefusal(budget, { maxCostPerDay: 1_000 }, { nextEstimatedCost: 100 }), null);
});

test('AC7: unlabeled spent calls count as ops; a test record needs an explicit purpose', () => {
  assert.equal(normalizeCallPurpose(undefined), CALL_PURPOSE.OPS);
  assert.equal(normalizeCallPurpose('ops'), CALL_PURPOSE.OPS);
  assert.equal(normalizeCallPurpose('test'), CALL_PURPOSE.TEST);
  assert.equal(normalizeCallPurpose('anything-else'), CALL_PURPOSE.OPS);
  const budget = replayEngineBudget([
    call(NOW - 1_000, { spent: true, input: 5, output: 5 }),
    call(NOW - 2_000, { spent: true, input: 5, output: 5 }, { purpose: 'test' }),
    call(NOW - 3_000, { spent: true, input: 5, output: 5 }, { purpose: 'ops' }),
  ], NOW);
  assert.equal(budget.dailyCalls, 3);
  assert.equal(budget.opsCalls, 2);
  assert.equal(budget.testCalls, 1);
});

test('AC7: purpose separation inside one global total — the test share never feeds ops and vice versa', () => {
  // Owner ruling 2026-12-03: maxCallsPerDay is the GLOBAL hard cap; the test
  // sub-cap and the ops sub-cap split it WITHIN the total, non-transferable.
  const limits = { maxCallsPerDay: 100, testMaxCallsPerDay: 5, opsMaxCallsPerDay: 95 };
  const opsHeavy = replayEngineBudget(Array.from({ length: 60 }, (_, index) => call(NOW - 1_000 - index, { spent: true, input: 1, output: 1 }, { purpose: 'ops' })), NOW);
  // Ops spent 60 of 95: an ops entry call is still admissible, and the TEST
  // lane keeps its own budget even though ops spent most of the day.
  assert.equal(budgetRefusal(opsHeavy, limits, { purpose: 'ops', kind: 'entry' }), null);
  assert.equal(budgetRefusal(opsHeavy, limits, { purpose: 'test', kind: 'entry' }), null);

  const testHeavy = replayEngineBudget([
    ...Array.from({ length: 60 }, (_, index) => call(NOW - 1_000 - index, { spent: true, input: 1, output: 1 }, { purpose: 'ops' })),
    ...Array.from({ length: 5 }, (_, index) => call(NOW - 2_000 - index, { spent: true, input: 1, output: 1 }, { purpose: 'test' })),
  ], NOW);
  // Test sub-cap reached: test calls refuse even with global budget left.
  assert.equal(budgetRefusal(testHeavy, limits, { purpose: 'test', kind: 'entry' }), 'TEST_DAILY_CAP');
  // The unused test share does NOT transfer to ops: ops is capped by its own
  // sub-cap while the global cap still bounds everything combined.
  const opsFull = replayEngineBudget([
    ...Array.from({ length: 95 }, (_, index) => call(NOW - 1_000 - index, { spent: true, input: 1, output: 1 }, { purpose: 'ops' })),
    ...Array.from({ length: 3 }, (_, index) => call(NOW - 2_000 - index, { spent: true, input: 1, output: 1 }, { purpose: 'test' })),
  ], NOW);
  assert.equal(budgetRefusal(opsFull, limits, { purpose: 'ops', kind: 'entry' }), 'OPS_DAILY_CAP');
  // Test calls may still spend their own lane up to its sub-cap.
  assert.equal(budgetRefusal(opsFull, limits, { purpose: 'test', kind: 'entry' }), null);
  // The GLOBAL daily cap bounds the combined total independently of the lanes.
  assert.equal(budgetRefusal(opsFull, { maxCallsPerDay: 98 }, { purpose: 'test', kind: 'entry' }), 'DAILY_CALL_CAP');
});

test('AC7: default purpose is ops for admission too', () => {
  const budget = replayEngineBudget(Array.from({ length: 95 }, (_, index) => call(NOW - 1_000 - index, { spent: true, input: 0, output: 0 })), NOW);
  // No options at all: the call is ops by default and meets the ops sub-cap.
  assert.equal(budgetRefusal(budget, { maxCallsPerDay: 100, testMaxCallsPerDay: 5, opsMaxCallsPerDay: 95 }), 'OPS_DAILY_CAP');
});

test('BUDGET v1.2: the entry share cannot eat the service reserve; service unlocks it', () => {
  const limits = { maxCallsPerDay: 100, testMaxCallsPerDay: 5, opsMaxCallsPerDay: 95, maxEntryCallsPerDay: 80 };
  const entryHeavy = replayEngineBudget(
    Array.from({ length: 80 }, (_, index) => call(NOW - 1_000 - index, { spent: true, input: 1, output: 1 }, { purpose: 'ops', call_kind: 'entry' })),
    NOW,
  );
  assert.equal(entryHeavy.entryCalls, 80);
  assert.equal(budgetRefusal(entryHeavy, limits, { purpose: 'ops', kind: 'entry' }), 'ENTRY_SHARE_EXHAUSTED');
  // Position service and operator audit calls keep the reserve lane open.
  assert.equal(budgetRefusal(entryHeavy, limits, { purpose: 'ops', kind: 'service' }), null);
  // Test calls never count toward the ops entry lane.
  const mixed = replayEngineBudget([
    ...Array.from({ length: 78 }, (_, index) => call(NOW - 1_000 - index, { spent: true, input: 1, output: 1 }, { purpose: 'ops', call_kind: 'entry' })),
    ...Array.from({ length: 5 }, (_, index) => call(NOW - 2_000 - index, { spent: true, input: 1, output: 1 }, { purpose: 'test', call_kind: 'entry' })),
  ], NOW);
  assert.equal(mixed.entryCalls, 78);
  assert.equal(mixed.testCalls, 5);
  assert.equal(budgetRefusal(mixed, limits, { purpose: 'ops', kind: 'entry' }), null);
});

test('BUDGET v1.2: hourly and cost caps are purpose-blind global backstops', () => {
  const budget = replayEngineBudget([
    ...Array.from({ length: 3 }, (_, index) => call(NOW - 1_000 - index, { spent: true, input: 10_000, output: 10_000 }, { purpose: 'test' })),
  ], NOW);
  // The TEST lane alone pushed the GLOBAL cost backstop: ops refuses on cost,
  // too — a harness cannot launder spend past the cost cap by labeling itself.
  assert.equal(budgetRefusal(budget, { maxCallsPerDay: 100, maxCostPerDay: 50_000, testMaxCallsPerDay: 5, opsMaxCallsPerDay: 95 }, { purpose: 'ops', kind: 'entry' }), 'DAILY_COST_CAP');
  assert.equal(budgetRefusal(budget, { maxCallsPerHour: 3, maxCallsPerDay: 100 }, { purpose: 'ops', kind: 'service' }), 'HOURLY_CALL_CAP');
});

test('BUDGET v1.2: replay counts entry kind and last entry time', () => {
  const budget = replayEngineBudget([
    call(NOW - 7_200_000, { spent: true, input: 1, output: 1 }, { purpose: 'ops', call_kind: 'entry' }),
    call(NOW - 60_000, { spent: true, input: 1, output: 1 }, { purpose: 'ops', call_kind: 'service' }),
    call(NOW - 30_000, { spent: true, input: 1, output: 1 }, { purpose: 'ops', call_kind: 'entry' }),
  ], NOW);
  assert.equal(budget.entryCalls, 2);
  assert.equal(budget.lastEntryCallAt, NOW - 30_000);
});

test('ENGINE BUDGET: duplicate decision ids are counted once per lane', () => {
  const event = call(NOW - 1_000, { spent: true, input: 5, output: 5 }, { purpose: 'test', decision_id: 'dup-1' });
  assert.deepEqual(replayEngineBudget([event, structuredClone(event)], NOW), { hourlyCalls: 1, dailyCalls: 1, dailyCost: 10, estimatedDailyCost: 10, actualDailyCost: 10, opsCalls: 0, testCalls: 1, entryCalls: 0, lastEntryCallAt: null });
});
