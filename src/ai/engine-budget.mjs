/** Durable, journal-replayable AI decision accounting for the PAPER engine. */
import { JOURNAL_EVENT } from '../state/journal.mjs';

function finite(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0; }

/**
 * The configured daily cost ceiling is an assemble-time estimated-token
 * envelope (the owner-approved Demo v1.3 value is 160,000), not a proxy for
 * opaque Codex harness/context tokens. New telemetry keeps those real provider
 * values separately as `actual_*` for audit, while budget admission consumes
 * the explicit `estimate_*` pair. Legacy records predate the split and retain
 * their historical input/output accounting.
 */
function accountingCost(cost) {
  if (Number.isFinite(cost?.estimate_input) || Number.isFinite(cost?.estimate_output)) {
    return finite(cost.estimate_input) + finite(cost.estimate_output);
  }
  return finite(cost?.input) + finite(cost?.output);
}

function actualCost(cost) {
  if (Number.isFinite(cost?.actual_input) || Number.isFinite(cost?.actual_output)) {
    return finite(cost.actual_input) + finite(cost.actual_output);
  }
  // Legacy/provider-error telemetry has no separately labelled actual value.
  // Preserve the fallback rather than inventing a provider measurement.
  return accountingCost(cost);
}

/**
 * Purpose routing (Demo-ops v1, AC7 owner correction 2026-12-03): total daily
 * AI spend never increases. The global caps (`maxCallsPerDay`, `maxCostPerDay`)
 * stay hard caps across test+ops combined; purposes are separated WITHIN that
 * total by per-purpose sub-caps. Every spent AI_DECISION_CALL carries
 * `metadata.purpose` = 'ops' | 'test' and `metadata.call_kind` = 'entry' |
 * 'service'. A record without a purpose label is an OPS call: the constrained
 * lane. An unlabeled record can therefore consume ops budget (the ledger stays
 * honest for legacy rows) but can never be counted as TEST, so a verification
 * harness cannot silently buy extra spend by omitting its label.
 */
export const CALL_PURPOSE = Object.freeze({ OPS: 'ops', TEST: 'test' });
export const CALL_KIND = Object.freeze({ ENTRY: 'entry', SERVICE: 'service' });

/** @param {unknown} purpose @returns {'ops'|'test'} */
export function normalizeCallPurpose(purpose) {
  return purpose === CALL_PURPOSE.TEST ? CALL_PURPOSE.TEST : CALL_PURPOSE.OPS;
}

/** @param {unknown} kind @returns {'entry'|'service'} */
export function normalizeCallKind(kind) {
  return kind === CALL_KIND.SERVICE ? CALL_KIND.SERVICE : CALL_KIND.ENTRY;
}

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
    attempts.push({
      at,
      cost: accountingCost(cost),
      actualCost: actualCost(cost),
      purpose: normalizeCallPurpose(event?.metadata?.purpose),
      kind: normalizeCallKind(event?.metadata?.call_kind),
    });
  }
  const todays = attempts.filter((entry) => new Date(entry.at).toISOString().slice(0, 10) === utcDay);
  const lane = (purpose) => todays.filter((entry) => entry.purpose === purpose);
  const opsEntries = lane(CALL_PURPOSE.OPS).filter((entry) => entry.kind === CALL_KIND.ENTRY);
  return Object.freeze({
    // Aggregate fields keep their historical meaning: totals across purposes.
    hourlyCalls: attempts.filter((entry) => entry.at >= hourAgo).length,
    dailyCalls: todays.length,
    // `dailyCost` is the historical estimate-ledger alias. Explicit counters
    // stop status/reporting from calling provider telemetry the configured cap.
    dailyCost: todays.reduce((sum, entry) => sum + entry.cost, 0),
    estimatedDailyCost: todays.reduce((sum, entry) => sum + entry.cost, 0),
    actualDailyCost: todays.reduce((sum, entry) => sum + entry.actualCost, 0),
    // Per-purpose sub-lanes inside the unchanged global total (AC7).
    opsCalls: lane(CALL_PURPOSE.OPS).length,
    testCalls: lane(CALL_PURPOSE.TEST).length,
    // Goal 5: entry-analysis spend within the ops lane, plus the last entry
    // timestamp for the deterministic spacing gate.
    entryCalls: opsEntries.length,
    lastEntryCallAt: opsEntries.reduce((latest, entry) => Math.max(latest, entry.at), 0) || null,
  });
}

/**
 * Admission refusal for one call under a purpose/kind (AC7 + goal 5).
 *
 * Order of checks:
 *   1. the unchanged hourly cap;
 *   2. the unchanged GLOBAL daily call cap (test+ops combined — the hard 30);
 *   3. the purpose sub-cap: test reads `testMaxCallsPerDay`, ops reads
 *      `maxCallsPerDay - testMaxCallsPerDay` (or an explicit
 *      `opsMaxCallsPerDay`). An unused test share never transfers to ops;
 *   4. the unchanged global cost backstop (test+ops combined cost);
 *   5. goal 5: the ops ENTRY share (`maxEntryCallsPerDay`) and the minimum
 *      spacing between entry-analysis calls. Service calls (position upkeep,
 *      operator audits) are the only way to spend the reserve beyond it.
 *
 * A budget folded before the per-purpose fields existed falls back to the
 * aggregate counters for the ops lane, so an unlabeled caller keeps the
 * historical behavior.
 *
 * @param {ReturnType<typeof replayEngineBudget>} budget
 * @param {{ maxCallsPerHour?: number, maxCallsPerDay?: number, maxCostPerDay?: number,
 *   testMaxCallsPerDay?: number, opsMaxCallsPerDay?: number,
 *   maxEntryCallsPerDay?: number, entryMinSpacingMs?: number } | null | undefined} limits
 * @param {{ purpose?: string, kind?: string, nowMs?: number, nextEstimatedCost?: number }} [options]
 */
export function budgetRefusal(budget, limits, options = {}) {
  if (!limits) return null;
  const purpose = normalizeCallPurpose(options.purpose);
  const kind = normalizeCallKind(options.kind);
  if (Number.isFinite(limits.maxCallsPerHour) && budget.hourlyCalls >= limits.maxCallsPerHour) return 'HOURLY_CALL_CAP';
  if (Number.isFinite(limits.maxCallsPerDay) && budget.dailyCalls >= limits.maxCallsPerDay) return 'DAILY_CALL_CAP';
  if (purpose === CALL_PURPOSE.TEST) {
    if (Number.isFinite(limits.testMaxCallsPerDay) && Number.isFinite(budget.testCalls) && budget.testCalls >= limits.testMaxCallsPerDay) return 'TEST_DAILY_CAP';
  } else {
    const opsCap = Number.isFinite(limits.opsMaxCallsPerDay)
      ? limits.opsMaxCallsPerDay
      : (Number.isFinite(limits.maxCallsPerDay) && Number.isFinite(limits.testMaxCallsPerDay) ? limits.maxCallsPerDay - limits.testMaxCallsPerDay : null);
    const opsCalls = Number.isFinite(budget.opsCalls) ? budget.opsCalls : budget.dailyCalls;
    if (Number.isFinite(opsCap) && opsCalls >= opsCap) return 'OPS_DAILY_CAP';
  }
  const nextEstimatedCost = finite(options.nextEstimatedCost);
  if (Number.isFinite(limits.maxCostPerDay) && (budget.dailyCost >= limits.maxCostPerDay || budget.dailyCost + nextEstimatedCost > limits.maxCostPerDay)) return 'DAILY_COST_CAP';
  // Goal 5: the entry-analysis share may never eat the service reserve. Only
  // position upkeep and explicit operator audits (kind 'service') unlock it.
  // The per-symbol cooldown (budget v1.2) is enforced by the market gate, not
  // here: dedup + fingerprint + cooldown are the event-driven throttle.
  if (purpose === CALL_PURPOSE.OPS && kind === CALL_KIND.ENTRY) {
    if (Number.isFinite(limits.maxEntryCallsPerDay) && Number.isFinite(budget.entryCalls) && budget.entryCalls >= limits.maxEntryCallsPerDay) return 'ENTRY_SHARE_EXHAUSTED';
  }
  return null;
}
