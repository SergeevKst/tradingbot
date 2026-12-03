#!/usr/bin/env node
/** Owner-only journal audit command. No provider or exchange credentials are read. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runAudit } from '../src/ai/auditor/auditor.mjs';
import { createControlStore } from '../src/ai/coordination/control-store.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    since: { type: 'string' },
    symbol: { type: 'string' },
    'proposals-dir': { type: 'string' },
    'control-dir': { type: 'string' },
    'engine-state-dir': { type: 'string', multiple: true },
    // A test-only hermetic transport fixture. Production wiring must inject the
    // reviewed single-call runtime rather than loading a provider here.
    'stub-response': { type: 'string' },
  },
});

/**
 * The control record carries the active release as a binding whose
 * `manifestVersion` is the owner-chosen release identifier. The proposal chain
 * needs an integer version, so the release version is the numeric suffix of
 * that identifier ('release-7' -> 7). Anything else is refused loudly: the
 * auditor never fabricates a version.
 */
function activeReleaseVersion(record) {
  if (record === null || record.active === null) return null;
  const match = /^(\d+)$/.exec(record.active.manifestVersion)
    ?? /-(\d+)$/.exec(record.active.manifestVersion);
  if (match === null) {
    throw new Error(`AUDIT_REFUSED: active manifestVersion '${record.active.manifestVersion}' has no numeric release version`);
  }
  return { version: Number(match[1]) };
}

async function main() {
  const journalPath = positionals[0];
  if (!journalPath) throw new Error('usage: audit_run.mjs <journal-path> [--since ISO] [--symbol X] --proposals-dir DIR --stub-response FILE [--control-dir DIR] [--engine-state-dir DIR ...]');
  if (!values['proposals-dir']) throw new Error('--proposals-dir is required and must differ from the journal directory');
  if (!values['stub-response']) throw new Error('AUDIT_REFUSED: no reviewed transport is configured; --stub-response is test-only');
  const body = await fs.readFile(path.resolve(values['stub-response']), 'utf8');
  const controlDir = values['control-dir'] ? path.resolve(values['control-dir']) : null;
  const record = controlDir ? createControlStore({ controlDir }).readRecord({ allowMissing: true }) : null;
  const engineStateDirs = [...(values['engine-state-dir'] ?? []), ...(controlDir ? [controlDir] : [])].map((dir) => path.resolve(dir));
  const result = await runAudit({
    journalPath: path.resolve(journalPath),
    proposalsDir: path.resolve(values['proposals-dir']),
    since: values.since ?? null,
    symbol: values.symbol ?? null,
    engineStateDirs,
    activeRelease: activeReleaseVersion(record),
    transport: { complete: async () => ({ body }) },
  });
  process.stdout.write(`${JSON.stringify({ ok: true, reportPath: result.reportPath, proposals: result.proposalPaths })}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
