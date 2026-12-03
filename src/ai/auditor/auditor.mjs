/**
 * Owner-triggered, journal-only AI auditor.
 *
 * This module deliberately has no execution, session, risk, configuration or
 * credential dependency. It converts an append-only journal into a compact,
 * deterministic snapshot before making exactly one injected model call.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJournal } from '../../state/journal.mjs';
import { ensureDirectory, writeExclusive as writeArtifactExclusive } from '../../state/jsonl-file.mjs';

const MAX_REPORT_BYTES = 64 * 1024;
const SECRET_VALUE = /(?:sk-[A-Za-z0-9_-]{12,}|(?:api|secret|token|password|authorization|signature|private)[=:]\s*[^\s,;]{6,})/gi;
const SECRET_KEY = /^(?:secret|api[_-]?key|password|authorization|signature|private[_-]?key|credential)$/i;

function fail(message) {
  const error = new Error(`AUDIT_REFUSED: ${message}`);
  error.code = 'AUDIT_REFUSED';
  throw error;
}

function redact(value) {
  if (typeof value === 'string') return value.replace(SECRET_VALUE, '[REDACTED]');
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, SECRET_KEY.test(key) ? '[REDACTED]' : redact(entry)]));
  }
  return value;
}

function safeInt(value) {
  return Number.isFinite(value) ? value : 0;
}

function increment(map, key) {
  map[key] = (map[key] ?? 0) + 1;
}

/** Build the only journal-derived input that can reach the model. */
export function buildAuditSnapshot(events, { since = null, symbol = null } = {}) {
  const after = since === null ? null : Date.parse(since);
  if (since !== null && !Number.isFinite(after)) fail('--since must be an ISO timestamp');
  const selected = events.filter((event) => {
    if (symbol !== null && event.symbol !== symbol) return false;
    return after === null || Date.parse(event.timestamp) >= after;
  });
  const closed = selected.filter((event) => event.eventType === 'POSITION_CLOSED' || event.eventType === 'STOP_LOSS_FILLED' || event.eventType === 'TAKE_PROFIT_FILLED');
  const wins = closed.filter((event) => safeInt(event.pnl) > 0).length;
  const losses = closed.filter((event) => safeInt(event.pnl) < 0).length;
  const refusalReasons = {};
  const deviations = {};
  const models = {};
  const metering = { calls: 0, inputTokens: 0, outputTokens: 0, durationMs: 0 };
  let killSwitchEvents = 0;

  for (const event of selected) {
    if (event.eventType === 'AI_DECISION_REJECTED' || event.eventType === 'RISK_REJECTED') increment(refusalReasons, event.reason ?? 'UNSPECIFIED');
    if (event.eventType === 'TRADE_PLAN_REEVALUATE' || event.eventType === 'TRADE_PLAN_ACTION') increment(deviations, event.reason ?? event.eventType);
    if (event.eventType === 'KILL_SWITCH_ENGAGED' || event.eventType === 'KILL_SWITCH_DISENGAGED') killSwitchEvents += 1;
    if (event.eventType === 'AI_DECISION_CALL') {
      metering.calls += 1;
      const metadata = event.metadata && typeof event.metadata === 'object' ? event.metadata : {};
      metering.inputTokens += safeInt(metadata.cost?.input ?? metadata.inputTokens);
      metering.outputTokens += safeInt(metadata.cost?.output ?? metadata.outputTokens);
      metering.durationMs += safeInt(metadata.durationMs ?? metadata.latencyMs);
      if (typeof metadata.model === 'string') increment(models, metadata.model);
    }
  }
  return Object.freeze(redact({
    schemaVersion: 1,
    eventCount: selected.length,
    filters: { since, symbol },
    outcomes: { closed: closed.length, wins, losses, pnl: closed.reduce((total, event) => total + safeInt(event.pnl), 0) },
    planAdherenceDeviations: deviations,
    refusalsByReason: refusalReasons,
    killSwitchEvents,
    aiMetering: { ...metering, models },
  }));
}

async function assertWritableProposalRoot(proposalsDir, forbiddenDirs) {
  const root = path.resolve(proposalsDir);
  for (const forbidden of forbiddenDirs) {
    const resolved = path.resolve(forbidden);
    if (root === resolved || root.startsWith(`${resolved}${path.sep}`)) fail('proposal output must not be inside an engine journal or state directory');
  }
  await ensureDirectory(path.join(root, '.audit-directory-sentinel'));
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('proposal directory must be a real directory');
  return root;
}

/**
 * Final containment check for every artifact the auditor writes. The root check
 * alone is not sufficient: the audit id and proposal ids feed the filename, so
 * each resolved artifact path is re-checked against the proposal root AND the
 * full engine state deny-list before any filesystem call happens.
 */
function assertWritableArtifactPath(file, root, forbiddenDirs) {
  const resolved = path.resolve(file);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) fail('proposal output must remain inside the proposal directory');
  for (const forbidden of forbiddenDirs) {
    const protectedDir = path.resolve(forbidden);
    if (resolved === protectedDir || resolved.startsWith(`${protectedDir}${path.sep}`)) {
      fail('proposal output must not be inside an engine journal or state directory');
    }
  }
  return resolved;
}

async function writeExclusive(file, value) {
  const body = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(body, 'utf8') > MAX_REPORT_BYTES) fail('report exceeds the bounded output size');
  await writeArtifactExclusive(file, body);
}

function parseModelReport(response) {
  if (!response || typeof response.body !== 'string') fail('transport returned no response body');
  let parsed;
  try { parsed = JSON.parse(response.body); } catch { fail('transport response is not JSON'); }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.findings) || !Array.isArray(parsed.proposals)) {
    fail('transport response must contain findings and proposals arrays');
  }
  for (const proposal of parsed.proposals) {
    if (!proposal || !['skill', 'prompt'].includes(proposal.target) || typeof proposal.contentRef !== 'string' || typeof proposal.rationale !== 'string') {
      fail('transport returned an invalid proposal');
    }
  }
  return redact(parsed);
}

/**
 * Run one stateless review. `transport` is injected: this module never loads a
 * provider or credentials and production composition must supply a reviewed seam.
 */
export async function runAudit({ journalPath, proposalsDir, transport, since = null, symbol = null, now = () => new Date().toISOString(), idFactory = randomUUID, engineStateDirs = [], activeRelease = null }) {
  if (typeof journalPath !== 'string' || journalPath === '') fail('a journal path is required');
  if (!transport || typeof transport.complete !== 'function') fail('a one-shot injected transport is required');
  if (activeRelease !== null && (!Number.isSafeInteger(activeRelease.version) || activeRelease.version < 1)) {
    fail('active release metadata has an invalid version');
  }
  let journal;
  try {
    const stat = await fs.lstat(journalPath);
    if (!stat.isFile() || stat.isSymbolicLink()) fail('journal is not a readable regular file');
    journal = await readJournal(journalPath);
  } catch (error) {
    if (error?.code === 'AUDIT_REFUSED') throw error;
    fail(`journal is unreadable or corrupt (${error.message})`);
  }
  if (journal.skippedTail) fail('journal has a truncated/corrupted tail; review refused');
  const snapshot = buildAuditSnapshot(journal.events, { since, symbol });
  const response = await transport.complete({ system: 'Return strict JSON: {findings:[],proposals:[]}. Use only the supplied numeric snapshot.', user: JSON.stringify(snapshot), tools: [] });
  const model = parseModelReport(response);
  const protectedDirs = [journalPath, path.dirname(journalPath), ...engineStateDirs];
  const root = await assertWritableProposalRoot(proposalsDir, protectedDirs);
  const auditId = idFactory();
  if (typeof auditId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(auditId)) fail('audit id must be a safe filename token');
  const createdAt = now();
  const report = Object.freeze({ id: auditId, createdAt, snapshot, findings: model.findings, proposalIds: [] });
  const proposalRecords = model.proposals.map((proposal, index) => ({
    id: `${auditId}-${index + 1}`,
    version: activeRelease === null ? 1 : activeRelease.version + 1,
    parentVersion: activeRelease?.version ?? null,
    target: proposal.target,
    contentRef: proposal.contentRef,
    rationale: proposal.rationale,
    auditId,
    createdAt,
  }));
  const finalReport = { ...report, proposalIds: proposalRecords.map((proposal) => proposal.id) };
  const reportPath = assertWritableArtifactPath(path.join(root, `${auditId}.report.json`), root, protectedDirs);
  const proposalPaths = proposalRecords.map((proposal) => assertWritableArtifactPath(path.join(root, `${proposal.id}.proposal.json`), root, protectedDirs));
  await writeExclusive(reportPath, finalReport);
  for (let index = 0; index < proposalRecords.length; index += 1) await writeExclusive(proposalPaths[index], proposalRecords[index]);
  return Object.freeze({ report: finalReport, reportPath, proposalPaths });
}

export const AUDITOR_REDACT = redact;
