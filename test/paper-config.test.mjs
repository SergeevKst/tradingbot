/** Explicit Demo cost-assumption configuration must never be silently invented. */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadPaperConfig } from '../src/config/paper.mjs';
import { ConfigError } from '../src/config/config-error.mjs';

test('PAPER cost assumptions: only all three explicit values enable the Trader cost contract', () => {
  const absent = loadPaperConfig({});
  assert.equal(absent.slippageBps, null);
  assert.equal(absent.costAssumptionsExplicit, false);

  const partial = loadPaperConfig({ PAPER_SLIPPAGE_BPS: '1.25' });
  assert.equal(partial.slippageBps, 1.25);
  assert.equal(partial.costAssumptionsExplicit, false, 'synthetic fee defaults do not become explicit assumptions');

  const configured = loadPaperConfig({ PAPER_TAKER_FEE_RATE: '0.001', PAPER_EXIT_FEE_RATE: '0.0011', PAPER_SLIPPAGE_BPS: '1.25' });
  assert.equal(configured.costAssumptionsExplicit, true);
});

test('PAPER cost assumptions: invalid slippage is refused before a Demo loop can start', () => {
  assert.throws(() => loadPaperConfig({ PAPER_SLIPPAGE_BPS: '-1' }), ConfigError);
  assert.throws(() => loadPaperConfig({ PAPER_SLIPPAGE_BPS: 'not-a-number' }), ConfigError);
});
