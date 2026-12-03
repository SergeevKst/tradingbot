/**
 * Gate t_d3b47979 MAJOR-3(b)/(c): owner-wrapper smoke tests and the empty-journal
 * fixture. Every command runs as a real subprocess against a real control store;
 * the only fake is the model transport (--stub-response) and the artifacts.
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { activateFixture, buildAck, buildReleaseFixture } from './fixtures/ai-release/factory.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRANSITION_ID = '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a';

/** Drive the opened rollback barrier to ACTIVE with synthetic participants. */
function completeRollbackBarrier(fixture, suffix) {
  const store = fixture.store;
  const descriptor = fixture.descriptor;
  let record = store.readRecord();
  assert.equal(record.phase, 'QUIESCING');
  const activeBinding = record.active;
  for (const member of record.transition.oldMembers) {
    const ack = buildAck({ record, slot: member.slot, instanceId: member.instanceId, status: 'QUIESCED', artifactSha256: member.artifactSha256, binding: activeBinding });
    const written = store.writeAck(record.transitionId, member.slot, member.instanceId, 'QUIESCED', ack);
    record = store.transact({ action: 'retire', slot: member.slot, instanceId: member.instanceId, kind: 'QUIESCED', evidenceSha256: written.sha256 }, { expectedRevision: record.revision }).record;
  }
  record = store.transact({ action: 'prepare' }, { expectedRevision: record.revision }).record;
  for (const entry of descriptor.inventory) {
    if (!entry.enabled) continue;
    const instanceId = `rollback-${entry.slot}-${suffix}`;
    const artifact = descriptor.artifacts.find((candidate) => candidate.slot === entry.slot).artifactSha256;
    record = store.transact({ action: 'register-target', descriptor, slot: entry.slot, instanceId, artifactSha256: artifact }, { expectedRevision: record.revision }).record;
    const ack = buildAck({ record, slot: entry.slot, instanceId, status: 'PREPARED', artifactSha256: artifact, binding: descriptor.binding });
    const written = store.writeAck(record.transitionId, entry.slot, instanceId, 'PREPARED', ack);
    record = store.transact({ action: 'prepare-ack', ack, evidenceSha256: written.sha256 }, { expectedRevision: record.revision }).record;
  }
  for (const observer of descriptor.observers) {
    const receipt = {
      schemaVersion: 1,
      deploymentId: record.deploymentId,
      transitionId: record.transitionId,
      observerId: observer.observerId,
      artifactSha256: observer.artifactSha256,
      manifestVersion: descriptor.binding.manifestVersion,
      manifestSha256: descriptor.binding.manifestSha256,
      capabilityProfileSha256: descriptor.binding.capabilityProfileSha256,
      status: 'VALIDATED',
      errorCode: null,
    };
    const written = store.writeObserverReceipt(record.transitionId, observer.observerId, receipt);
    record = store.transact({ action: 'observer-evidence', descriptor, receipt, evidenceSha256: written.sha256 }, { expectedRevision: record.revision }).record;
  }
  record = store.transact({ action: 'arm', descriptor }, { expectedRevision: record.revision }).record;
  record = store.transact({ action: 'activate', descriptor }, { expectedRevision: record.revision }).record;
  return store.readRecord();
}

function runScript(name, args) {
  return spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', name), ...args], { encoding: 'utf8', timeout: 30000, cwd: REPO_ROOT });
}

function parseLastLine(stdout) {
  const line = (stdout ?? '').trim().split('\n').filter(Boolean).pop() ?? '{}';
  return JSON.parse(line);
}

async function activeHarness(manifestVersion = 'release-1') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-wrappers-'));
  const controlDir = path.join(root, 'control');
  const fixture = buildReleaseFixture({ controlDir, manifestVersion });
  activateFixture(fixture);
  const descriptorFile = path.join(root, 'descriptor.json');
  await fs.writeFile(descriptorFile, JSON.stringify(fixture.descriptor));
  return { root, controlDir, fixture, descriptorFile };
}

test('audit_apply: without --confirm the wrapper refuses before touching the store', async (t) => {
  const h = await activeHarness();
  t.after(() => fs.rm(h.root, { recursive: true, force: true }));
  const proposal = { id: 'audit-x-1', version: 2, parentVersion: 1, target: 'prompt', contentRef: 'sha256:abc', rationale: 'fewer refusals', auditId: 'audit-x', createdAt: '2026-01-01T00:00:00.000Z' };
  const proposalsDir = path.join(h.root, 'proposals');
  await fs.mkdir(proposalsDir, { recursive: true });
  await fs.writeFile(path.join(proposalsDir, 'audit-x-1.proposal.json'), `${JSON.stringify(proposal)}\n`);
  const recordBefore = await fs.readFile(path.join(h.controlDir, 'control.json'));

  const refused = runScript('audit_apply.mjs', ['audit-x-1', '--proposals-dir', proposalsDir, '--control-dir', h.controlDir, '--descriptor', h.descriptorFile]);
  assert.notEqual(refused.status, 0, 'missing --confirm must exit nonzero');
  assert.match(refused.stderr, /usage: audit_apply/);
  assert.deepEqual(await fs.readFile(path.join(h.controlDir, 'control.json')), recordBefore, 'a refused apply never reaches the control store');

  const badProposal = { ...proposal, target: 'execute' };
  await fs.writeFile(path.join(proposalsDir, 'audit-y-1.proposal.json'), `${JSON.stringify(badProposal)}\n`);
  const rejected = runScript('audit_apply.mjs', ['audit-y-1', '--confirm', '--proposals-dir', proposalsDir, '--control-dir', h.controlDir, '--descriptor', h.descriptorFile]);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /AUDIT_REFUSED/);
  assert.deepEqual(await fs.readFile(path.join(h.controlDir, 'control.json')), recordBefore, 'an invalid proposal record is refused before any transition');
});

test('audit_apply: with --confirm it invokes quiesce on the real control store', async (t) => {
  const h = await activeHarness();
  t.after(() => fs.rm(h.root, { recursive: true, force: true }));
  const proposal = { id: 'audit-z-1', version: 2, parentVersion: 1, target: 'skill', contentRef: 'sha256:def', rationale: 'tighten metering', auditId: 'audit-z', createdAt: '2026-01-01T00:00:00.000Z' };
  const proposalsDir = path.join(h.root, 'proposals');
  await fs.mkdir(proposalsDir, { recursive: true });
  await fs.writeFile(path.join(proposalsDir, 'audit-z-1.proposal.json'), `${JSON.stringify(proposal)}\n`);
  assert.equal(h.fixture.store.readRecord().phase, 'ACTIVE');

  const applied = runScript('audit_apply.mjs', ['audit-z-1', '--confirm', '--proposals-dir', proposalsDir, '--control-dir', h.controlDir, '--descriptor', h.descriptorFile, '--transition-id', TRANSITION_ID]);
  assert.equal(applied.status, 0, JSON.stringify({ out: applied.stdout, err: applied.stderr }));
  const body = parseLastLine(applied.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.phase, 'QUIESCING', 'quiesce was actually invoked');
  assert.equal(body.transitionId, TRANSITION_ID);
  assert.equal(h.fixture.store.readRecord().phase, 'QUIESCING');
});

test('audit_rollback: the version argument is forwarded; an unknown version fails cleanly and a matching one starts the rollback', async (t) => {
  const h = await activeHarness('release-5');
  t.after(() => fs.rm(h.root, { recursive: true, force: true }));
  const recordBefore = await fs.readFile(path.join(h.controlDir, 'control.json'));

  const unknown = runScript('audit_rollback.mjs', ['release-999', '--control-dir', h.controlDir, '--descriptor', h.descriptorFile, '--transition-id', TRANSITION_ID]);
  assert.notEqual(unknown.status, 0, 'rollback to an unknown version must exit nonzero');
  const unknownBody = parseLastLine(unknown.stdout);
  assert.equal(unknownBody.ok, false);
  assert.match(unknownBody.error.message, /target version does not match/);
  assert.deepEqual(unknownBody.error.details, { targetVersion: 'release-999', descriptorVersion: 'release-5' });
  assert.equal(h.fixture.store.readRecord().phase, 'ACTIVE', 'a refused rollback opens no transition');
  assert.deepEqual(await fs.readFile(path.join(h.controlDir, 'control.json')), recordBefore);

  const matched = runScript('audit_rollback.mjs', ['release-5', '--control-dir', h.controlDir, '--descriptor', h.descriptorFile, '--transition-id', TRANSITION_ID]);
  assert.equal(matched.status, 0, JSON.stringify({ out: matched.stdout, err: matched.stderr }));
  const body = parseLastLine(matched.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.rollback, true);
  assert.equal(body.phase, 'QUIESCING');
});

function descriptorBytes(controlDir, sha256) {
  return fs.readFile(path.join(controlDir, 'releases', `${sha256}.json`));
}

test('active descriptor bytes round-trip unchanged through rollback -> re-activate -> rollback', async (t) => {
  const h = await activeHarness('release-3');
  t.after(() => fs.rm(h.root, { recursive: true, force: true }));
  const store = h.fixture.store;
  const first = runScript('audit_rollback.mjs', ['release-3', '--control-dir', h.controlDir, '--descriptor', h.descriptorFile, '--transition-id', 'aaaaaaaa-0000-4000-8000-000000000001']);
  assert.equal(first.status, 0, JSON.stringify({ out: first.stdout, err: first.stderr }));
  const gen2 = completeRollbackBarrier(h.fixture, 'rb-a');
  const descriptorA = await descriptorBytes(h.controlDir, gen2.releaseDescriptorSha256);
  assert.equal(gen2.generation, 2);

  const second = runScript('audit_rollback.mjs', ['release-3', '--control-dir', h.controlDir, '--descriptor', h.descriptorFile, '--transition-id', 'aaaaaaaa-0000-4000-8000-000000000002']);
  assert.equal(second.status, 0, JSON.stringify({ out: second.stdout, err: second.stderr }));
  const gen3 = completeRollbackBarrier(h.fixture, 'rb-b');
  assert.equal(gen3.generation, 3);

  const descriptorB = await descriptorBytes(h.controlDir, gen3.releaseDescriptorSha256);
  assert.deepEqual(descriptorB, descriptorA, 'rollback to the same release restores the exact active descriptor bytes');
});

test('audit_run on an empty journal produces a well-formed all-zero snapshot without fabricating numbers', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-empty-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const journal = path.join(root, 'engine', 'journal.jsonl');
  await fs.mkdir(path.dirname(journal), { recursive: true });
  await fs.writeFile(journal, '');
  const stub = path.join(root, 'stub.json');
  await fs.writeFile(stub, JSON.stringify({ findings: [], proposals: [] }));

  const run = runScript('audit_run.mjs', [journal, '--proposals-dir', path.join(root, 'proposals'), '--stub-response', stub]);
  assert.equal(run.status, 0, JSON.stringify({ out: run.stdout, err: run.stderr }));
  const result = parseLastLine(run.stdout);
  assert.equal(result.ok, true);
  assert.deepEqual(result.proposals, [], 'an empty model proposal list fabricates no files');
  const report = JSON.parse(await fs.readFile(result.reportPath, 'utf8'));
  const s = report.snapshot;
  assert.equal(s.schemaVersion, 1);
  assert.equal(s.eventCount, 0);
  assert.deepEqual(s.outcomes, { closed: 0, wins: 0, losses: 0, pnl: 0 });
  assert.deepEqual(s.planAdherenceDeviations, {});
  assert.deepEqual(s.refusalsByReason, {});
  assert.deepEqual(s.aiMetering, { calls: 0, inputTokens: 0, outputTokens: 0, durationMs: 0, models: {} });
  assert.equal(s.killSwitchEvents, 0);
});
