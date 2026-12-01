import { strict as assert } from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runAudit, buildAuditSnapshot } from '../src/ai/auditor/auditor.mjs';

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

test('audit snapshot applies deterministic filters without raw journal fields', () => {
  const snapshot = buildAuditSnapshot([{ timestamp: '2026-01-01T00:00:00.000Z', eventType: 'POSITION_CLOSED', symbol: 'ETHUSDT', pnl: -2, metadata: { token: 'hidden' } }], { symbol: 'BTCUSDT' });
  assert.equal(snapshot.eventCount, 0);
  assert.deepEqual(Object.keys(snapshot).sort(), ['aiMetering', 'eventCount', 'filters', 'killSwitchEvents', 'outcomes', 'planAdherenceDeviations', 'refusalsByReason', 'schemaVersion']);
});
