/** Explicit Demo cost-assumption configuration must never be silently invented. */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadPaperConfig } from '../src/config/paper.mjs';
import { ConfigError } from '../src/config/config-error.mjs';

test('PAPER cost assumptions: slippage is unavailable unless explicitly configured', () => {
  assert.equal(loadPaperConfig({}).slippageBps, null);
  assert.equal(loadPaperConfig({ PAPER_SLIPPAGE_BPS: '1.25' }).slippageBps, 1.25);
});

test('PAPER cost assumptions: invalid slippage is refused before a Demo loop can start', () => {
  assert.throws(() => loadPaperConfig({ PAPER_SLIPPAGE_BPS: '-1' }), ConfigError);
  assert.throws(() => loadPaperConfig({ PAPER_SLIPPAGE_BPS: 'not-a-number' }), ConfigError);
});
