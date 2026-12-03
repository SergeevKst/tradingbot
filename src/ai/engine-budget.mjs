/** Durable, journal-replayable AI decision accounting for the PAPER engine. */
import { JOURNAL_EVENT } from '../state/journal.mjs';

function finite(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0; }

/** Fold only actually-spent decision calls. Locally refused estimates remain observable but never consume budget. */
export function replayEngineBudget(events, now = Date.now()) {
  const hourAgo = now - 3_600_000;
  const utcDay = new Date(now).toISOString().slice(0, 10);
  const attempts = [];
  const seenDecisionIds = new Set();
  for (const event of events ?? []) {
    if (event?.eventType !== JOURNAL_EVENT.AI_DECISION_CALL) continue;
    const at = Date.parse(event.timestamp);
    const cost = event?.metadata?.cost;
    if (!Number.isFinite(at) || cost?.spent !== true) continue;
    // A replay may see a duplicated JSONL record after an interrupted append or
    // operator repair. Spent decisions carry a stable service-generated ID, so
    // count that economic event once rather than silently inflating a limit.
    const decisionId = event?.metadata?.decision_id;
    if (typeof decisionId === 'string' && decisionId !== '') {
      if (seenDecisionIds.has(decisionId)) continue;
      seenDecisionIds.add(decisionId);
    }
    attempts.push({ at, cost: finite(cost.input) + finite(cost.output) });
  }
  return Object.freeze({
    hourlyCalls: attempts.filter((entry) => entry.at >= hourAgo).length,
    dailyCalls: attempts.filter((entry) => new Date(entry.at).toISOString().slice(0, 10) === utcDay).length,
    dailyCost: attempts.filter((entry) => new Date(entry.at).toISOString().slice(0, 10) === utcDay).reduce((sum, entry) => sum + entry.cost, 0),
  });
}

export function budgetRefusal(budget, limits) {
  if (!limits) return null;
  if (Number.isFinite(limits.maxCallsPerHour) && budget.hourlyCalls >= limits.maxCallsPerHour) return 'HOURLY_CALL_CAP';
  if (Number.isFinite(limits.maxCallsPerDay) && budget.dailyCalls >= limits.maxCallsPerDay) return 'DAILY_CALL_CAP';
  if (Number.isFinite(limits.maxCostPerDay) && budget.dailyCost >= limits.maxCostPerDay) return 'DAILY_COST_CAP';
  return null;
}
