import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entries = [
  path.join(root, 'scripts', 'audit_run.mjs'),
  path.join(root, 'scripts', 'audit_apply.mjs'),
  path.join(root, 'scripts', 'audit_rollback.mjs'),
];
const bannedPath = /(?:^|\/)src\/(?:execution|session|risk)(?:\/|$)|(?:^|\/)src\/config\/(?:demo|live)[^/]*(?:\/|$)/;
const importPattern = /(?:import\s+(?:[^'";]+?\s+from\s+)?|export\s+(?:[^'";]+?\s+from\s+)?)(['"])([^'"]+)\1/g;

function closureFrom(entryFiles) {
  const seen = new Set();
  const visit = (file) => {
    const resolved = path.resolve(file);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    const source = fs.readFileSync(resolved, 'utf8');
    for (const match of source.matchAll(importPattern)) {
      const specifier = match[2];
      if (!specifier.startsWith('.')) continue;
      const child = path.resolve(path.dirname(resolved), specifier);
      visit(path.extname(child) === '' ? `${child}.mjs` : child);
    }
  };
  for (const entry of entryFiles) visit(entry);
  return [...seen].sort();
}

test('SECURITY: audit entrypoints and their transitive import closure exclude execution, sessions, config modes, risk, and Bybit credentials', () => {
  const closure = closureFrom(entries);
  assert.ok(closure.length >= entries.length, 'all entrypoints are included');
  for (const file of closure) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    assert.doesNotMatch(`/${relative}`, bannedPath, `${relative} is a forbidden runtime surface`);
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /process\.env\s*(?:\?|\.)?\s*BYBIT_/i, `${relative} reads an exchange credential environment variable`);
  }
});
