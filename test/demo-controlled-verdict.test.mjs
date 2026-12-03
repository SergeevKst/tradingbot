import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createDemoTrader } from '../scripts/demo_loop.mjs';

const providerConfig = { enabled: true, model: 'gpt-6.1-terra' };
const transport = { complete: async () => { throw new Error('transport must not be called'); } };
const logger = { info() {}, warn() {}, error() {}, debug() {} };

function config({ tradingMode = 'DEMO', controlledFile = '' } = {}) {
  return { tradingMode, engine: { demoControlledVerdictFile: controlledFile } };
}

function journal() {
  const events = [];
  return { events, journal: { async record(event) { events.push(event); } } };
}

test('DEMO CONTROLLED VERDICT: flag-off leaves the Codex trader path byte-for-byte inert', async () => {
  const calls = [];
  const sentinel = { decide: async () => ({ ok: false, status: 'SENTINEL' }) };
  const source = await createDemoTrader({
    config: config(), providerConfig, transport, journal: journal().journal, logger,
    createCodexTrader(input) { calls.push(input); return sentinel; },
    readArtifact: async () => { throw new Error('artifact read must not occur when flag is absent'); },
  });
  assert.equal(source.trader, sentinel);
  assert.equal(source.name, 'codex:gpt-6.1-terra');
  assert.equal(calls.length, 1);
});

test('DEMO CONTROLLED VERDICT: flag-on consumes the committed outcome verbatim and journals controlled origin', async () => {
  const captured = journal();
  const fixture = new URL('./fixtures/controlled-demo-verdict.json', import.meta.url);
  const source = await createDemoTrader({
    config: config({ controlledFile: fixture.pathname }), providerConfig, transport, journal: captured.journal, logger,
    createCodexTrader: () => { throw new Error('Codex factory must be inert for a controlled verdict'); },
    readArtifact: readFile,
  });
  const expected = JSON.parse(await readFile(fixture, 'utf8'))[0];
  const result = await source.trader.decide({ context: { snapshot_id: 'not-used-by-scripted-port' } });
  assert.deepEqual(result, expected);
  assert.equal(source.name, 'controlled-demo-verdict');
  assert.equal(captured.events.length, 2);
  for (const event of captured.events) {
    assert.equal(event.metadata.origin, 'controlled');
    assert.equal(event.metadata.controlled_test_decision, true);
    assert.deepEqual(event.metadata.artifact.outcome, expected);
  }
  assert.equal(captured.events[0].metadata.cost.spent, false, 'controlled evidence must consume no model budget');
  assert.equal(captured.events[1].eventType, 'AI_DECISION_ACCEPTED');
});

test('DEMO CONTROLLED VERDICT: refuses every non-DEMO composition', async () => {
  await assert.rejects(
    () => createDemoTrader({ config: config({ tradingMode: 'PAPER', controlledFile: 'fixture.json' }), providerConfig, transport, journal: journal().journal, logger, readArtifact: async () => '[]' }),
    /DEMO-only/,
  );
});
