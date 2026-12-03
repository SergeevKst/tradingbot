/**
 * Explicit DEMO-only controlled-decision seam for operator-authorized evidence.
 *
 * It reuses the normal TradingEngine trader port, but makes provenance durable:
 * controlled outcomes are never presented as Codex calls and never consume model
 * budget. The composition root is responsible for refusing this seam outside
 * DEMO mode.
 */
import { ConfigError } from '../config/config-error.mjs';
import { createJournalEvent, JOURNAL_EVENT } from '../state/journal.mjs';
import { createScriptedTrader } from './scripted-trader.mjs';

export const CONTROLLED_DEMO_ORIGIN = 'controlled';

/**
 * Expand a bounded, operator-authored outage window before handing outcomes to
 * the generic scripted port. The generic port intentionally repeats its final
 * item forever; a controlled outage therefore must be followed by a normal
 * outcome and expanded explicitly rather than relying on retry timing.
 *
 * @param {unknown} artifact
 * @returns {unknown}
 */
function expandUnavailableWindows(artifact) {
  if (!Array.isArray(artifact)) return artifact;
  return artifact.flatMap((item) => {
    const iterations = item?.throw === 'CONTROLLED_MODEL_UNAVAILABLE_WINDOW'
      ? item.unavailable_window_iterations
      : undefined;
    if (iterations === undefined) return [item];
    if (!Number.isSafeInteger(iterations) || iterations < 1) {
      throw new ConfigError('controlled unavailable window iterations must be a positive integer');
    }
    const { unavailable_window_iterations: _windowIterations, ...outage } = item;
    return Array.from({ length: iterations }, () => outage);
  });
}

/**
 * @param {unknown} artifact Parsed JSON array in the existing scripted-trader outcome schema.
 * @param {{ record: (event: object) => Promise<void> }} journal
 */
export function createControlledDemoTrader(artifact, journal) {
  if (!journal || typeof journal.record !== 'function') {
    throw new ConfigError('controlled DEMO trader requires a durable journal');
  }
  const scripted = createScriptedTrader(expandUnavailableWindows(artifact));
  return Object.freeze({
    controlledDemoEvidence: true,
    async decide(request) {
      const outcome = await scripted.decide(request);
      const decision = outcome?.decision ?? null;
      const symbol = typeof decision?.symbol === 'string' ? decision.symbol : null;
      const action = typeof decision?.action === 'string' ? decision.action : null;
      const artifactRecord = Object.freeze({ origin: CONTROLLED_DEMO_ORIGIN, outcome });
      await journal.record(createJournalEvent({
        eventType: JOURNAL_EVENT.AI_DECISION_CALL,
        symbol,
        reason: 'CONTROLLED_TEST_DECISION',
        metadata: {
          origin: CONTROLLED_DEMO_ORIGIN,
          controlled_test_decision: true,
          artifact: artifactRecord,
          cost: { estimated: false, spent: false, input: 0, output: 0, unit: 'tokens' },
          status: outcome?.ok === true ? 'OK' : String(outcome?.status ?? 'CONTROLLED_REFUSAL'),
        },
      }));
      if (outcome?.ok === true && decision !== null) {
        await journal.record(createJournalEvent({
          eventType: JOURNAL_EVENT.AI_DECISION_ACCEPTED,
          symbol,
          reason: action,
          metadata: { origin: CONTROLLED_DEMO_ORIGIN, controlled_test_decision: true, artifact: artifactRecord },
        }));
      } else {
        await journal.record(createJournalEvent({
          eventType: JOURNAL_EVENT.AI_DECISION_REJECTED,
          symbol,
          reason: String(outcome?.status ?? 'CONTROLLED_REFUSAL'),
          metadata: { origin: CONTROLLED_DEMO_ORIGIN, controlled_test_decision: true, artifact: artifactRecord },
        }));
      }
      return outcome;
    },
    calls: () => scripted.calls(),
  });
}
