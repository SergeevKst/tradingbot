/** Durable, journal-replayable AI decision accounting for the PAPER engine. */
import { JOURNAL_EVENT } from '../state/journal.mjs';

function finite(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0; }

/** Fold only actually-spent decision calls. Locally refused estimates remain observable but never consume budget. */
export function replayEngineBudget(events, now = Date.now()) {
  const hourAgo = now - 3_600_000;
  const dayAgo = now - 86_400_000;
  const attempts = [];
  for (const event of events ?? []) {
    if (event?.eventType !== JOURNAL_EVENT.AI_DECISION_CALL) continue;
    const at = Date.parse(event.timestamp);
    const cost = event?.metadata?.cost;
    if (!Number.isFinite(at) || cost?.spent !== true) continue;
    attempts.push({ at, cost: finite(cost.input) + finite(cost.output) });
  }
  return Object.freeze({
    hourlyCalls: attempts.filter((entry) => entry.at >= hourAgo).length,
    dailyCalls: attempts.filter((entry) => entry.at >= dayAgo).length,
    dailyCost: attempts.filter((entry) => entry.at >= dayAgo).reduce((sum, entry) => sum + entry.cost, 0),
  });
}

export function budgetRefusal(budget, limits) {
  if (!limits) return null;
  if (Number.isFinite(limits.maxCallsPerHour) && budget.hourlyCalls >= limits.maxCallsPerHour) return 'HOURLY_CALL_CAP';
  if (Number.isFinite(limits.maxCallsPerDay) && budget.dailyCalls >= limits.maxCallsPerDay) return 'DAILY_CALL_CAP';
  if (Number.isFinite(limits.maxCostPerDay) && budget.dailyCost >= limits.maxCostPerDay) return 'DAILY_COST_CAP';
  return null;
}
