import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const auditorDir = path.join(root, 'src', 'ai', 'auditor');
const bannedImports = [
  /from\s+['"][^'"]*\/execution\//,
  /from\s+['"][^'"]*\/session\//,
  /from\s+['"][^'"]*\/config\/demo/,
  /from\s+['"][^'"]*\/config\/live/,
  /from\s+['"][^'"]*\/risk\//,
];

test('SECURITY: auditor is isolated from execution, sessions, risk, and exchange credentials', () => {
  const files = fs.readdirSync(auditorDir).filter((name) => name.endsWith('.mjs'));
  assert.ok(files.length > 0);
  for (const name of files) {
    const source = fs.readFileSync(path.join(auditorDir, name), 'utf8');
    for (const pattern of bannedImports) assert.doesNotMatch(source, pattern, `${name} imports a forbidden runtime surface`);
    assert.doesNotMatch(source, /process\.env\s*(?:\?|\.)?\s*BYBIT_/i, `${name} reads an exchange credential environment variable`);
  }
});

test('SECURITY: audit command does not introduce credential or execution imports', () => {
  const source = fs.readFileSync(path.join(root, 'scripts', 'audit_run.mjs'), 'utf8');
  assert.doesNotMatch(source, /BYBIT_/);
  assert.doesNotMatch(source, /from\s+['"][^'"]*(?:execution|session|risk)\//);
});
