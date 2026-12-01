#!/usr/bin/env node
/** Owner-only journal audit command. No provider or exchange credentials are read. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runAudit } from '../src/ai/auditor/auditor.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    since: { type: 'string' },
    symbol: { type: 'string' },
    'proposals-dir': { type: 'string' },
    // A test-only hermetic transport fixture. Production wiring must inject the
    // reviewed single-call runtime rather than loading a provider here.
    'stub-response': { type: 'string' },
  },
});

async function main() {
  const journalPath = positionals[0];
  if (!journalPath) throw new Error('usage: audit_run.mjs <journal-path> [--since ISO] [--symbol X] --proposals-dir DIR --stub-response FILE');
  if (!values['proposals-dir']) throw new Error('--proposals-dir is required and must differ from the journal directory');
  if (!values['stub-response']) throw new Error('AUDIT_REFUSED: no reviewed transport is configured; --stub-response is test-only');
  const body = await fs.readFile(path.resolve(values['stub-response']), 'utf8');
  const result = await runAudit({
    journalPath: path.resolve(journalPath),
    proposalsDir: path.resolve(values['proposals-dir']),
    since: values.since ?? null,
    symbol: values.symbol ?? null,
    transport: { complete: async () => ({ body }) },
  });
  process.stdout.write(`${JSON.stringify({ ok: true, reportPath: result.reportPath, proposals: result.proposalPaths })}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
