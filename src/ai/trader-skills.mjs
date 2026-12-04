/** Resolve the reviewed, existing skill packages for Trader prompt inclusion. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConfigError } from '../config/config-error.mjs';

// These packages are current, compatible v1 packages.  They are rendered as
// advisory context only; the Trader's closed JSON contract remains authoritative.
export const TRADER_SKILL_IDS = Object.freeze(['trading.analyze', 'trading.guard', 'trading.monitor']);

export async function loadTraderSkills({ rootDir = process.cwd(), read = readFile } = {}) {
  const skills = [];
  for (const id of TRADER_SKILL_IDS) {
    const directory = join(rootDir, 'skills', id, '1.0.0');
    let manifest;
    let instructions;
    try {
      manifest = JSON.parse(await read(join(directory, 'skill.json'), 'utf8'));
      instructions = await read(join(directory, 'instructions.md'), 'utf8');
    } catch (error) {
      throw new ConfigError(`required Trader skill ${id}@1.0.0 is unavailable`, { field: 'skills', cause: error instanceof Error ? error.message : String(error) });
    }
    if (manifest?.packageId !== id || manifest?.version !== '1.0.0' || typeof instructions !== 'string' || instructions.trim() === '') {
      throw new ConfigError(`required Trader skill ${id}@1.0.0 is invalid`, { field: 'skills' });
    }
    skills.push(Object.freeze({
      id,
      version: manifest.version,
      // Skill output examples are advisory: emitting them would violate the
      // Trader contract, so the system prompt's JSON contract takes precedence.
      instructions: `Use this existing reviewed skill as advisory methodology. The Trader JSON contract and its output schema override any skill output example.\n${instructions.trim()}`,
    }));
  }
  return Object.freeze(skills);
}
