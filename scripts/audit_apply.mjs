#!/usr/bin/env node
/** Explicit owner-only proposal transition launcher; never called by audit_run. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  confirm: { type: 'boolean', default: false }, 'proposals-dir': { type: 'string' }, 'control-dir': { type: 'string' }, descriptor: { type: 'string' }, 'transition-id': { type: 'string' },
} });
async function main() {
  const id = positionals[0];
  if (!id || !values.confirm || !values['proposals-dir'] || !values['control-dir'] || !values.descriptor) {
    throw new Error('usage: audit_apply.mjs <proposal-id> --confirm --proposals-dir DIR --control-dir ABS_DIR --descriptor FILE [--transition-id UUID]');
  }
  const file = path.resolve(values['proposals-dir'], `${id}.proposal.json`);
  const proposal = JSON.parse(await fs.readFile(file, 'utf8'));
  if (proposal.id !== id || !['skill', 'prompt'].includes(proposal.target) || !Number.isSafeInteger(proposal.version)) throw new Error('AUDIT_REFUSED: invalid immutable proposal record');
  const args = ['scripts/ai_release.mjs', 'quiesce', '--control-dir', path.resolve(values['control-dir']), '--descriptor', path.resolve(values.descriptor)];
  if (values['transition-id']) args.push('--transition-id', values['transition-id']);
  const child = spawnSync(process.execPath, args, { encoding: 'utf8' });
  process.stdout.write(child.stdout);
  process.stderr.write(child.stderr);
  process.exitCode = child.status ?? 1;
}
main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
