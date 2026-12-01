import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScriptedTrader } from '../src/ai/scripted-trader.mjs';

test('SCRIPTED TRADER: deterministic outcomes and outage injection stay offline', async () => {
  const trader = createScriptedTrader([{ ok: true, decision: { action: 'HOLD' } }, { throw: 'provider unavailable' }]);
  assert.equal((await trader.decide({ context: {} })).decision.action, 'HOLD');
  await assert.rejects(() => trader.decide({ context: {} }), /provider unavailable/);
  await assert.rejects(() => trader.decide({ context: {} }), /provider unavailable/, 'last scripted outcome is retained');
  assert.equal(trader.calls(), 3);
});
