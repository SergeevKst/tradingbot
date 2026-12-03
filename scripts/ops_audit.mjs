#!/usr/bin/env node
/**
 * ops:audit — owner-triggered, single-batch Auditor over the DEMO journal
 * (goal 6, AC5). Reuses the reviewed runAudit module and the SAME Codex CLI
 * transport the Trader uses; it consumes ONLY from the reserved service share
 * (budget kind 'service') and journals exactly one AI_DECISION_CALL record.
 *
 *   node --env-file=.env scripts/ops_audit.mjs [--limit N] [--stub-response FILE]
 *
 * --stub-response makes the run fully offline (test/labelled evidence); without
 * it a genuine provider call is made, which counts against the daily caps.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config/env.mjs';
import { loadTraderProviderConfig } from '../src/config/codex.mjs';
import { createCodexCliTransport } from '../src/providers/codex/codex-cli-transport.mjs';
import { buildTelemetryRecord, estimateTokens } from '../src/ai/trader-decision-service.mjs';
import { budgetRefusal, replayEngineBudget } from '../src/ai/engine-budget.mjs';
import { createJournal, createJournalEvent, JOURNAL_EVENT } from '../src/state/journal.mjs';
import { runAudit } from '../src/ai/auditor/auditor.mjs';
import { createLogger } from '../src/util/logger.mjs';

const { values } = parseArgs({
  options: {
    limit: { type: 'string' },
    'stub-response': { type: 'string' },
    'proposals-dir': { type: 'string' },
  },
});

const logger = createLogger('OPS_AUDIT');
const config = loadConfig();
if (config.tradingMode !== 'DEMO') throw new Error('ops:audit is DEMO-only.');
const journalFile = `${config.paper.journalFile}.demo`;
const proposalsDir = path.resolve(values['proposals-dir'] ?? 'data/auditor');
const closedTrades = Number(values.limit ?? 10);

// Reserve check: the auditor is a SERVICE call inside the ops lane. Refuse
// BEFORE spending if the global caps (calls/hour/cost) leave no room.
const journal = createJournal({ filePath: journalFile });
const replay = await journal.read();
if (replay.skippedTail) throw new Error('ops:audit refuses: the journal tail is corrupt.');
const budget = replayEngineBudget(replay.events, Date.now());
const limits = {
  maxCallsPerHour: config.engine.maxCallsPerHour,
  maxCallsPerDay: config.engine.maxCallsPerDay,
  maxCostPerDay: config.engine.maxCostPerDay,
  testMaxCallsPerDay: config.engine.testMaxCallsPerDay,
  opsMaxCallsPerDay: config.engine.opsMaxCallsPerDay,
};
const refusal = budgetRefusal(budget, limits, { purpose: 'ops', kind: 'service' });
if (refusal !== null) {
  process.stdout.write(`${JSON.stringify({ ok: false, status: refusal, budget })}\n`);
  process.exit(3);
}

const providerConfig = loadTraderProviderConfig();
const startedAt = Date.now();
let transport;
let stubbed = false;
// The audited provider's real usage is captured by the transport wrapper:
// runAudit only consumes {body}, so this is where genuine-call telemetry
// becomes observable (v1.3 condition 1: estimated vs actual, both journaled).
let observedUsage = null;
let observedDurationMs = null;
if (values['stub-response']) {
  stubbed = true;
  const body = await fs.readFile(path.resolve(values['stub-response']), 'utf8');
  transport = { complete: async () => ({ body }) };
} else {
  if (!providerConfig.enabled) throw new Error('ops:audit requires AI_TRADER_ENABLED=true, or --stub-response for a labelled offline run.');
  const codex = createCodexCliTransport({ command: providerConfig.command, timeoutMs: providerConfig.timeoutMs, maxCallsPerHour: providerConfig.maxCallsPerHour, env: providerConfig.childEnv, logger });
  transport = {
    complete: async (request) => {
      const result = await codex.complete({ prompt: `${request.system}\n\n${request.user}`, model: providerConfig.model, schema: { type: 'object', properties: { findings: { type: 'array' }, proposals: { type: 'array' } }, required: ['findings', 'proposals'] }, additionalProperties: false });
      if (result.ok !== true) throw new Error(`AUDIT transport failed: ${result.reason} ${result.detail ?? ''}`.trim());
      observedUsage = result.usage ?? null;
      observedDurationMs = result.durationMs ?? null;
      return { body: result.content };
    },
  };
}

// Bound the batch: runAudit consumes the whole journal; --limit narrows the
// closed trades analyzed via `since` derived from the Nth-last close event.
const closes = replay.events.filter((event) => ['POSITION_CLOSED', 'STOP_LOSS_FILLED', 'TAKE_PROFIT_FILLED'].includes(event.eventType));
const since = Number.isSafeInteger(closedTrades) && closedTrades > 0 && closes.length > closedTrades ? closes[closes.length - closedTrades].timestamp : null;

const outcome = await runAudit({
  journalPath: journalFile,
  proposalsDir,
  since,
  engineStateDirs: [path.dirname(path.resolve(`${config.paper.stateFile}.demo`))],
  transport,
});

// Journal the economic event exactly once, in the ops SERVICE lane, so the
// daily budget replay sees it. Stub runs are labelled and spend nothing.
if (!stubbed) {
  const telemetry = buildTelemetryRecord({
    provider: 'codex',
    model: providerConfig.model,
    promptVersion: 'auditor-batch-v1',
    schemaVersion: '1',
    snapshotId: null,
    contextBytes: JSON.stringify(outcome.report.snapshot).length,
    promptBytes: JSON.stringify(outcome.report.snapshot).length,
    wallTimeMs: Date.now() - startedAt,
    transportDurationMs: observedDurationMs,
    usage: observedUsage,
    promptText: JSON.stringify(outcome.report.snapshot),
    responseText: '',
    status: 'OK',
    decisionId: outcome.report.id,
    spent: true,
    purpose: 'ops',
    callKind: 'service',
  });
  await journal.record(createJournalEvent({
    eventType: JOURNAL_EVENT.AI_DECISION_CALL,
    symbol: null,
    reason: 'AUDIT_BATCH',
    metadata: { ...telemetry, auditor: true, report_path: outcome.reportPath, closed_trades_analyzed: since === null ? closes.length : replay.events.filter((event) => ['POSITION_CLOSED', 'STOP_LOSS_FILLED', 'TAKE_PROFIT_FILLED'].includes(event.eventType) && Date.parse(event.timestamp) >= Date.parse(since)).length, estimate_note: { prompt_units_estimated: estimateTokens(JSON.stringify(outcome.report.snapshot)) } },
  }));
}

process.stdout.write(`${JSON.stringify({
  ok: true,
  stubbed,
  reportPath: outcome.reportPath,
  proposals: outcome.proposalPaths,
  snapshot: outcome.report.snapshot,
  findings: outcome.report.findings,
  ai_metrics: stubbed ? null : { provider: 'codex', model: providerConfig.model, latencyMs: observedDurationMs ?? (Date.now() - startedAt), contextIn: observedUsage?.inputTokens ?? null, contextOut: observedUsage?.outputTokens ?? null, costUnits: (observedUsage?.inputTokens ?? 0) + (observedUsage?.outputTokens ?? 0) },
  budget,
}, null, 2)}\n`);
