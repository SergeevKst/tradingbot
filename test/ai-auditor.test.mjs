import { strict as assert } from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runAudit, buildAuditSnapshot } from '../src/ai/auditor/auditor.mjs';
import { activateFixture, buildReleaseFixture } from './fixtures/ai-release/factory.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUDIT_RUN = path.join(REPO_ROOT, 'scripts', 'audit_run.mjs');

function runAuditCli(args) {
  return spawnSync(process.execPath, [AUDIT_RUN, ...args], { encoding: 'utf8', timeout: 30000 });
}

function parseLastLine(stdout) {
  const line = (stdout ?? '').trim().split('\n').filter(Boolean).pop() ?? '{}';
  return JSON.parse(line);
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'auditor-'));
  const journal = path.join(root, 'engine', 'journal.jsonl');
  const proposals = path.join(root, 'proposals', 'audits');
  await fs.mkdir(path.dirname(journal), { recursive: true });
  await fs.writeFile(journal, [
    JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', eventType: 'POSITION_CLOSED', symbol: 'BTCUSDT', pnl: 5, metadata: {} }),
    JSON.stringify({ timestamp: '2026-01-01T01:00:00.000Z', eventType: 'AI_DECISION_REJECTED', symbol: 'BTCUSDT', reason: 'RISK_LIMIT', metadata: {} }),
    JSON.stringify({ timestamp: '2026-01-01T02:00:00.000Z', eventType: 'AI_DECISION_CALL', symbol: 'BTCUSDT', metadata: { model: 'stub', cost: { input: 7, output: 3 }, durationMs: 12 } }),
  ].join('\n') + '\n');
  return { root, journal, proposals };
}

const modelResponse = JSON.stringify({
  findings: [{ severity: 'info', text: 'reviewed' }],
  proposals: [{ target: 'prompt', contentRef: 'sha256:abc', rationale: 'reduce refusals' }],
});

test('auditor compacts a journal and writes only separate versioned proposals', async (t) => {
  const f = await fixture();
  t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  let request;
  const before = await fs.readFile(f.journal, 'utf8');
  const result = await runAudit({
    journalPath: f.journal,
    proposalsDir: f.proposals,
    idFactory: () => 'audit-1',
    now: () => '2026-01-02T00:00:00.000Z',
    transport: { complete: async (input) => { request = input; return { body: modelResponse }; } },
  });
  assert.equal(result.report.proposalIds[0], 'audit-1-1');
  assert.equal(result.report.snapshot.aiMetering.inputTokens, 7);
  assert.equal(result.report.snapshot.refusalsByReason.RISK_LIMIT, 1);
  assert.equal((await fs.readFile(f.journal, 'utf8')), before, 'the journal is read-only');
  assert.ok(request.user.includes('"eventCount":3'));
  assert.ok(!request.user.includes('POSITION_CLOSED'), 'raw journal rows never reach the transport');
  const proposal = JSON.parse(await fs.readFile(result.proposalPaths[0], 'utf8'));
  assert.deepEqual(Object.keys(proposal).slice(0, 6), ['id', 'version', 'parentVersion', 'target', 'contentRef', 'rationale']);
  assert.equal(proposal.version, 1);
  assert.equal(proposal.parentVersion, null);
});

test('auditor fails closed for missing, corrupt-middle, or truncated journals', async (t) => {
  const f = await fixture();
  t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const transport = { complete: async () => ({ body: modelResponse }) };
  await assert.rejects(runAudit({ journalPath: path.join(f.root, 'missing.jsonl'), proposalsDir: f.proposals, transport }), /AUDIT_REFUSED/);
  await fs.writeFile(f.journal, '{bad}\n{}\n');
  await assert.rejects(runAudit({ journalPath: f.journal, proposalsDir: f.proposals, transport }), /AUDIT_REFUSED/);
  await fs.writeFile(f.journal, `${JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', eventType: 'X', metadata: {} })}\n{bad`);
  await assert.rejects(runAudit({ journalPath: f.journal, proposalsDir: f.proposals, transport }), /truncated/);
});

test('auditor refuses journal/state output and redacts credential-shaped findings', async (t) => {
  const f = await fixture();
  t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  await assert.rejects(runAudit({ journalPath: f.journal, proposalsDir: path.dirname(f.journal), transport: { complete: async () => ({ body: modelResponse }) } }), /must not be inside/);
  const result = await runAudit({
    journalPath: f.journal, proposalsDir: f.proposals, idFactory: () => 'audit-redact',
    transport: { complete: async () => ({ body: JSON.stringify({ findings: [{ text: 'token=supersecretvalue' }], proposals: [] }) }) },
  });
  assert.equal(result.report.findings[0].text, '[REDACTED]');
});

test('auditor refuses writes into every configured engine-state directory before any fs call', async (t) => {
  const f = await fixture();
  t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const stateDirs = [path.join(f.root, 'engine-state-a'), path.join(f.root, 'engine-state-b')];
  await Promise.all(stateDirs.map((dir) => fs.mkdir(dir, { recursive: true })));
  for (const stateDir of stateDirs) {
    await assert.rejects(
      runAudit({ journalPath: f.journal, proposalsDir: path.join(stateDir, 'audit-output'), engineStateDirs: stateDirs, transport: { complete: async () => ({ body: modelResponse }) } }),
      /must not be inside/,
    );
    assert.deepEqual(await fs.readdir(stateDir), [], 'refusal occurs before any filesystem write');
  }
});

test('auditor fails closed for an audit id that is not a safe filename token', async (t) => {
  const f = await fixture();
  t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  await assert.rejects(
    runAudit({
      journalPath: f.journal,
      proposalsDir: f.proposals,
      engineStateDirs: [],
      idFactory: () => '../../escape',
      transport: { complete: async () => ({ body: modelResponse }) },
    }),
    /safe filename token/,
  );
  await assert.rejects(
    runAudit({
      journalPath: f.journal,
      proposalsDir: f.proposals,
      engineStateDirs: [f.root],
      idFactory: () => 'ok-id',
      transport: { complete: async () => ({ body: modelResponse }) },
    }),
    /must not be inside/,
  );
  assert.deepEqual(await fs.readdir(f.root), ['engine', 'proposals'], 'the root-check refusal also precedes any write');
  await assert.rejects(
    runAudit({
      journalPath: f.journal,
      proposalsDir: f.proposals,
      engineStateDirs: [],
      idFactory: () => 42,
      transport: { complete: async () => ({ body: modelResponse }) },
    }),
    /safe filename token/,
  );
});

test('auditor chains proposal versions from active release metadata without mutating it', async (t) => {
  const f = await fixture();
  t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const activeDescriptor = path.join(f.root, 'active-release.json');
  const activeBytes = Buffer.from('{"manifestVersion":"release-7","immutable":true}\n');
  await fs.writeFile(activeDescriptor, activeBytes);
  const result = await runAudit({
    journalPath: f.journal,
    proposalsDir: f.proposals,
    activeRelease: { version: 7 },
    idFactory: () => 'audit-chain',
    transport: { complete: async () => ({ body: modelResponse }) },
  });
  const proposal = JSON.parse(await fs.readFile(result.proposalPaths[0], 'utf8'));
  assert.equal(proposal.version, 8);
  assert.equal(proposal.parentVersion, 7);
  assert.deepEqual(await fs.readFile(activeDescriptor), activeBytes, 'creating a proposal must not alter the active release');
});

test('auditor starts the chain at version 1 without an active release and refuses fabricated versions', async (t) => {
  const f = await fixture();
  t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const transport = { complete: async () => ({ body: modelResponse }) };
  const first = await runAudit({ journalPath: f.journal, proposalsDir: path.join(f.root, 'p1'), idFactory: () => 'audit-v1', transport, activeRelease: null });
  const firstProposal = JSON.parse(await fs.readFile(first.proposalPaths[0], 'utf8'));
  assert.equal(firstProposal.version, 1);
  assert.equal(firstProposal.parentVersion, null);
  for (const bad of [{ version: 0 }, { version: -3 }, { version: 1.5 }, { version: '7' }, {}]) {
    await assert.rejects(
      runAudit({ journalPath: f.journal, proposalsDir: path.join(f.root, 'p2'), transport, activeRelease: bad }),
      /invalid version/,
      `activeRelease ${JSON.stringify(bad)} must be refused, not guessed`,
    );
  }
});

test('audit_run chains from the real control record and refuses output inside it', async (t) => {
  const f = await fixture();
  const controlDir = path.join(f.root, 'control');
  const fixtureRelease = buildReleaseFixture({ controlDir, manifestVersion: 'release-7' });
  activateFixture(fixtureRelease);
  const record = fixtureRelease.store.readRecord();
  assert.equal(record.phase, 'ACTIVE');
  const recordBefore = await fs.readFile(path.join(controlDir, 'control.json'));
  const stub = path.join(f.root, 'stub.json');
  await fs.writeFile(stub, modelResponse);

  // Refused: writing inside the control dir (it is denied by construction).
  const denied = runAuditCli([f.journal, '--proposals-dir', path.join(controlDir, 'out'), '--stub-response', stub, '--control-dir', controlDir]);
  assert.notEqual(denied.status, 0, JSON.stringify({ out: denied.stdout, err: denied.stderr }));
  assert.match(`${denied.stderr}${denied.stdout}`, /must not be inside/);
  await assert.rejects(fs.stat(path.join(controlDir, 'out')), /ENOENT/, 'refusal creates nothing inside the control dir');

  // Accepted: proposal chained from the active release version.
  const ok = runAuditCli([f.journal, '--proposals-dir', path.join(f.root, 'proposals-cli'), '--stub-response', stub, '--control-dir', controlDir]);
  assert.equal(ok.status, 0, JSON.stringify({ out: ok.stdout, err: ok.stderr }));
  const result = parseLastLine(ok.stdout);
  assert.equal(result.ok, true);
  const proposal = JSON.parse(await fs.readFile(result.proposals[0], 'utf8'));
  assert.equal(proposal.version, 8);
  assert.equal(proposal.parentVersion, 7);
  assert.deepEqual(await fs.readFile(path.join(controlDir, 'control.json')), recordBefore, 'the audit never touches the control record');

  // A non-numeric active manifestVersion is refused rather than guessed.
  const control2 = path.join(f.root, 'control2');
  const fixture2 = buildReleaseFixture({ controlDir: control2, manifestVersion: 'release-edge' });
  activateFixture(fixture2);
  const stub2 = path.join(f.root, 'stub2.json');
  await fs.writeFile(stub2, modelResponse);
  const bad = runAuditCli([f.journal, '--proposals-dir', path.join(f.root, 'proposals-cli2'), '--stub-response', stub2, '--control-dir', control2]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /no numeric release version/);
  await fs.rm(f.root, { recursive: true, force: true });
});

test('audit snapshot applies deterministic filters without raw journal fields', () => {
  const snapshot = buildAuditSnapshot([{ timestamp: '2026-01-01T00:00:00.000Z', eventType: 'POSITION_CLOSED', symbol: 'ETHUSDT', pnl: -2, metadata: { token: 'hidden' } }], { symbol: 'BTCUSDT' });
  assert.equal(snapshot.eventCount, 0);
  assert.deepEqual(Object.keys(snapshot).sort(), ['aiMetering', 'eventCount', 'filters', 'killSwitchEvents', 'outcomes', 'planAdherenceDeviations', 'refusalsByReason', 'schemaVersion']);
});
