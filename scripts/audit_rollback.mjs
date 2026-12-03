#!/usr/bin/env node
/** Owner-only rollback launcher. It delegates to the existing fenced release CLI. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  'control-dir': { type: 'string' }, descriptor: { type: 'string' }, 'transition-id': { type: 'string' },
} });
const version = positionals[0];
if (!version || !values['control-dir'] || !values.descriptor || !values['transition-id']) {
  process.stderr.write('usage: audit_rollback.mjs <version> --control-dir ABS_DIR --descriptor FILE --transition-id UUID\n');
  process.exitCode = 1;
} else {
  // The release descriptor is explicit: version is an auditable owner intent,
  // never a "latest" lookup. ai_release enforces generation fencing and keeps
  // previous package-store objects immutable.
  const child = spawnSync(process.execPath, ['scripts/ai_release.mjs', 'rollback', '--target-version', version, '--control-dir', path.resolve(values['control-dir']), '--descriptor', path.resolve(values.descriptor), '--transition-id', values['transition-id']], { encoding: 'utf8' });
  process.stdout.write(child.stdout);
  process.stderr.write(child.stderr);
  process.exitCode = child.status ?? 1;
}
