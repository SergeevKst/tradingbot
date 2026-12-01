/**
 * AI analysis layer (MASTER_SPEC §10, §11, §36–§39).
 *
 * Optional, model-independent, read-only. Nothing in this module can reach the
 * exchange or the execution path.
 * @module ai
 */
export * from './types.mjs';
export * from './interface.mjs';
export * from './analysis-schema.mjs';
export * from './context-builder.mjs';
export * from './prompts.mjs';
export * from './mock-provider.mjs';
// AI Trader (Stage B1): decision contract, deterministic trade plan, compact
// context, prompt assembly and the single provider path.
export * from './indicators.mjs';
export * from './trader-contract.mjs';
export * from './trade-plan.mjs';
export * from './trader-context.mjs';
export * from './trader-prompt.mjs';
export * from './trader-decision-service.mjs';
