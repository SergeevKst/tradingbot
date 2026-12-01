/**
 * Trader decision service — the single call path from context to decision
 * (Stage B1.3, ARCHITECTURE.md §3 and §5).
 *
 *   compact context (+ position state)
 *        → Codex transport (`src/providers/codex/codex-cli-transport.mjs`)
 *        → strict JSON
 *        → trader contract validator
 *        → frozen, stamped decision + a cost telemetry record in the journal
 *
 * WHY ONE PATH: an AI call is the most expensive and least trustworthy step in
 * the system, so there is exactly one function that can make it, and every
 * branch of that function is explicit. A failed call is a non-decision, never a
 * default, and its cost is recorded anyway — the record of a rejected call is
 * just as much an audit fact as the record of an accepted one.
 *
 * SAFETY PROPERTIES (asserted by tests):
 *   - disabled by default. `enabled: false` means the transport is never called
 *     and nothing is journaled; production opt-in is a config decision
 *     (`loadTraderProviderConfig`), not a default;
 *   - no side effects on a bad answer. An unparseable, over-sized, contract-
 *     violating or snapshot-mismatched answer yields `decision: null` and no
 *     `AI_DECISION_ACCEPTED` record. The only record written is telemetry;
 *   - the model cannot bind a decision to data it did not see: `snapshot_id` is
 *     echoed by the model and verified against the context that was sent;
 *   - stateless: nothing is retained between calls, and the prompt for call N
 *     contains no fragment of call N-1 (no history accumulation);
 *   - the transport is injected, so this module cannot read a credential, spawn a
 *     process on its own, or reach an exchange. It imports no execution code.
 *
 * @module ai/trader-decision-service
 */
import { ConfigError } from '../config/config-error.mjs';
import { isAppError } from '../errors/index.mjs';
import { sha256Hex } from '../config/jcs.mjs';
import { createJournalEvent } from '../state/journal.mjs';
import { silentLogger } from '../util/logger.mjs';
import {
  CODEX_TRADER_DECISION_OUTPUT_SCHEMA,
  TRADER_SCHEMA_VERSION,
  finalizeTraderDecision,
  parseTraderResponse,
  validateTraderDecision,
} from './trader-contract.mjs';
import { TRADER_PROMPT_VERSION, buildTraderPrompt } from './trader-prompt.mjs';

/** Terminal status of one decision attempt. */
export const TRADER_DECISION_STATUS = Object.freeze({
  /** A contract-valid, snapshot-bound decision was produced. */
  OK: 'OK',
  /** AI decisions are switched off in this deployment. */
  DISABLED: 'DISABLED',
  /** The model's answer was not strict JSON, or was over the response cap. */
  INVALID_JSON: 'INVALID_JSON',
  /** The answer parsed but did not satisfy the trader contract. */
  CONTRACT_VIOLATION: 'CONTRACT_VIOLATION',
  /** The answer claimed a different snapshot than the one it was given. */
  SNAPSHOT_MISMATCH: 'SNAPSHOT_MISMATCH',
  /** The provider never produced a usable answer (timeout, auth, transport). */
  PROVIDER_ERROR: 'PROVIDER_ERROR',
  /** The assembled prompt itself is over the deployment's byte budget. */
  PROMPT_TOO_LARGE: 'PROMPT_TOO_LARGE',
});

/** Default hard cap on the model's raw response, before any parsing. */
export const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024;

/** Default per-call prompt budget, matching the transport's own default. */
export const DEFAULT_MAX_PROMPT_BYTES = 64 * 1024;

/** Journal event types this service writes (see `src/state/journal.mjs`). */
export const TRADER_DECISION_EVENT = Object.freeze({
  CALL: 'AI_DECISION_CALL',
  ACCEPTED: 'AI_DECISION_ACCEPTED',
  REJECTED: 'AI_DECISION_REJECTED',
});

/**
 * Rough token estimate used ONLY when the CLI reports no usage. Four characters
 * per token is the standard heuristic; the record is flagged `tokens_estimated`
 * so a cost analysis can never mistake an estimate for a measurement.
 *
 * @param {unknown} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text === '') return 0;
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

/**
 * Build the cost telemetry record for one attempt.
 *
 * Pure and exported so a test can assert the shape without running a call.
 *
 * NOTE ON FIELD NAMES: the record is written to the journal, and the journal
 * redacts any *key* that looks like a credential — which includes anything
 * containing "token". The cost numbers are therefore nested under `cost` with
 * keys `input`/`output` and an explicit `unit`, so the measurement survives the
 * redaction filter instead of being replaced by `[REDACTED]`. The filter itself
 * is NOT weakened for this.
 *
 * @param {{
 *   provider: string,
 *   model: string,
 *   promptVersion: string,
 *   schemaVersion: string,
 *   snapshotId: string | null,
 *   contextBytes: number,
 *   promptBytes: number,
 *   wallTimeMs: number,
 *   transportDurationMs: number | null,
 *   usage: { inputTokens?: number, outputTokens?: number } | null,
 *   promptText: string,
 *   responseText: string | null,
 *   status: string,
 *   decisionId: string | null,
 *   issues?: readonly string[],
 * }} input
 * @returns {Readonly<object>}
 */
export function buildTelemetryRecord(input) {
  const usage = input.usage ?? null;
  const measuredInput = typeof usage?.inputTokens === 'number' && usage.inputTokens > 0 ? usage.inputTokens : null;
  const measuredOutput = typeof usage?.outputTokens === 'number' && usage.outputTokens > 0 ? usage.outputTokens : null;
  const estimated = measuredInput === null || measuredOutput === null;
  return Object.freeze({
    provider: input.provider,
    model: input.model,
    prompt_version: input.promptVersion,
    schema_version: input.schemaVersion,
    snapshot_id: input.snapshotId,
    context_bytes: input.contextBytes,
    prompt_bytes: input.promptBytes,
    wall_time_ms: input.wallTimeMs,
    transport_duration_ms: input.transportDurationMs,
    cost: Object.freeze({
      input: measuredInput ?? estimateTokens(input.promptText),
      output: measuredOutput ?? estimateTokens(input.responseText ?? ''),
      unit: 'tokens',
      estimated,
    }),
    status: input.status,
    decision_id: input.decisionId,
    issues: Object.freeze([...(input.issues ?? [])].slice(0, 5)),
  });
}

/**
 * @typedef {object} TraderDecisionServiceOptions
 * @property {boolean} [enabled] default false
 * @property {string} model codex model id
 * @property {{ complete: (request: object) => Promise<object> }} transport
 * @property {string} [providerId] default 'codex'
 * @property {'low' | 'medium' | 'high' | null} [reasoningEffort]
 * @property {number} [timeoutMs]
 * @property {number} [maxPromptBytes]
 * @property {number} [maxResponseBytes]
 * @property {number} [maxContextBytes] used for the telemetry bound check only
 * @property {readonly object[]} [skills] skill excerpts folded into the system message
 * @property {{ record: (event: object) => Promise<void> | void }} [journal]
 * @property {() => number} [clock]
 * @property {object} [logger]
 */

/**
 * @param {TraderDecisionServiceOptions} options
 */
export function createTraderDecisionService(options) {
  if (options === null || typeof options !== 'object') {
    throw new ConfigError('createTraderDecisionService requires an options object');
  }
  const transport = options.transport;
  if (transport === null || typeof transport !== 'object' || typeof transport.complete !== 'function') {
    throw new ConfigError('the trader decision service requires a transport with complete(request)', {
      field: 'transport',
    });
  }
  if (typeof options.model !== 'string' || options.model.trim() === '') {
    throw new ConfigError('the trader decision service requires a model id', { field: 'model' });
  }
  const enabled = options.enabled === undefined ? false : options.enabled;
  if (typeof enabled !== 'boolean') {
    throw new ConfigError('the trader decision service enabled flag must be a boolean', { field: 'enabled' });
  }
  const providerId = typeof options.providerId === 'string' && options.providerId.trim() !== ''
    ? options.providerId.trim()
    : 'codex';
  const model = options.model.trim();
  const reasoningEffort = options.reasoningEffort ?? null;
  const timeoutMs = options.timeoutMs ?? 120000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ConfigError('the trader decision service timeoutMs must be a positive integer', { field: 'timeoutMs' });
  }
  const maxPromptBytes = options.maxPromptBytes ?? DEFAULT_MAX_PROMPT_BYTES;
  if (!Number.isSafeInteger(maxPromptBytes) || maxPromptBytes <= 0) {
    throw new ConfigError('the trader decision service maxPromptBytes must be a positive integer', {
      field: 'maxPromptBytes',
    });
  }
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new ConfigError('the trader decision service maxResponseBytes must be a positive integer', {
      field: 'maxResponseBytes',
    });
  }
  const skills = Array.isArray(options.skills) ? Object.freeze([...options.skills]) : Object.freeze([]);
  const journal = options.journal ?? null;
  if (journal !== null && typeof journal.record !== 'function') {
    throw new ConfigError('the trader decision service journal must expose record(event)', { field: 'journal' });
  }
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
  const logger = options.logger ?? silentLogger;

  /** In-memory sequence, only used to make decision ids unique within a run. */
  let sequence = 0;

  /**
   * Write one journal event, never letting an audit failure change the outcome
   * but never hiding it either.
   *
   * @param {string} eventType
   * @param {{ symbol?: string | null, reason?: string | null, metadata?: object }} fields
   */
  async function writeJournal(eventType, fields = {}) {
    if (journal === null) return;
    try {
      await journal.record(
        createJournalEvent({
          eventType,
          symbol: fields.symbol ?? null,
          reason: fields.reason ?? null,
          metadata: fields.metadata ?? {},
        }),
      );
    } catch (error) {
      logger.warn('trader decision journal write failed', {
        eventType,
        reason: isAppError(error) ? error.code : 'JOURNAL_WRITE_FAILED',
      });
    }
  }

  /**
   * Ask the Trader for one decision.
   *
   * @param {{ context: object, position?: object | null }} request
   * @returns {Promise<Readonly<{ ok: boolean, status: string, decision: object | null, issues: readonly string[], telemetry: object | null }>>}
   */
  async function decide(request) {
    if (request === null || typeof request !== 'object' || request.context === null || typeof request.context !== 'object') {
      throw new ConfigError('decide() requires a request object carrying a context', { field: 'context' });
    }
    if (!enabled) {
      return Object.freeze({
        ok: false,
        status: TRADER_DECISION_STATUS.DISABLED,
        decision: null,
        issues: Object.freeze(['trader decisions are disabled in this deployment']),
        telemetry: null,
      });
    }

    const context = request.context;
    const snapshotId = typeof context.snapshot_id === 'string' ? context.snapshot_id : null;
    const contextBytes = Buffer.byteLength(JSON.stringify(context), 'utf8');
    const startedAt = Number(clock());
    sequence += 1;

    // A malformed or leaky context is a programming error: `buildTraderPrompt`
    // throws, and nothing is sent and nothing is journaled as a call.
    const prompt = buildTraderPrompt({
      context,
      position: request.position ?? null,
      skills,
      now: startedAt,
    });

    const promptText = `${prompt.system}\n\n${prompt.user}`;
    const promptBytes = Buffer.byteLength(promptText, 'utf8');

    if (promptBytes > maxPromptBytes) {
      const telemetry = buildTelemetryRecord({
        provider: providerId,
        model,
        promptVersion: prompt.version,
        schemaVersion: TRADER_SCHEMA_VERSION,
        snapshotId,
        contextBytes,
        promptBytes,
        wallTimeMs: Number(clock()) - startedAt,
        transportDurationMs: null,
        usage: null,
        promptText,
        responseText: null,
        status: TRADER_DECISION_STATUS.PROMPT_TOO_LARGE,
        decisionId: null,
        issues: [`prompt is ${promptBytes} bytes; the budget is ${maxPromptBytes}`],
      });
      await writeJournal(TRADER_DECISION_EVENT.CALL, {
        reason: TRADER_DECISION_STATUS.PROMPT_TOO_LARGE,
        metadata: telemetry,
      });
      return Object.freeze({
        ok: false,
        status: TRADER_DECISION_STATUS.PROMPT_TOO_LARGE,
        decision: null,
        issues: Object.freeze(telemetry.issues),
        telemetry,
      });
    }

    // ── the one outbound call ─────────────────────────────────────────────────
    /** @type {any} */
    let result;
    try {
      result = await transport.complete({
        prompt: promptText,
        model,
        schema: CODEX_TRADER_DECISION_OUTPUT_SCHEMA,
        reasoningEffort,
        timeoutMs,
      });
    } catch (error) {
      result = {
        ok: false,
        reason: isAppError(error) ? error.code : 'TRANSPORT_THREW',
        detail: error instanceof Error ? error.message : String(error),
      };
    }

    const wallTimeMs = Number(clock()) - startedAt;
    const transportDurationMs =
      typeof result?.durationMs === 'number' && Number.isFinite(result.durationMs) ? result.durationMs : null;
    const usage = result?.usage && typeof result.usage === 'object' ? result.usage : null;

    /** @param {string} status @param {readonly string[]} issues @param {string | null} responseText */
    const finishFailure = async (status, issues, responseText) => {
      const telemetry = buildTelemetryRecord({
        provider: providerId,
        model,
        promptVersion: prompt.version,
        schemaVersion: TRADER_SCHEMA_VERSION,
        snapshotId,
        contextBytes,
        promptBytes,
        wallTimeMs,
        transportDurationMs,
        usage,
        promptText,
        responseText,
        status,
        decisionId: null,
        issues,
      });
      await writeJournal(TRADER_DECISION_EVENT.CALL, { reason: status, metadata: telemetry });
      await writeJournal(TRADER_DECISION_EVENT.REJECTED, {
        symbol: typeof context.symbols?.[0]?.symbol === 'string' ? context.symbols[0].symbol : null,
        reason: status,
        metadata: { ...telemetry, issues: telemetry.issues },
      });
      logger.warn('trader decision rejected', { status, provider: providerId, ...(issues.length > 0 ? { first: issues[0] } : {}) });
      return Object.freeze({
        ok: false,
        status,
        decision: null,
        issues: Object.freeze([...issues]),
        telemetry,
      });
    };

    if (result === null || typeof result !== 'object' || result.ok !== true) {
      const reason = typeof result?.reason === 'string' ? result.reason : 'UNKNOWN';
      const detail = typeof result?.detail === 'string' && result.detail !== '' ? `: ${result.detail}` : '';
      return finishFailure(TRADER_DECISION_STATUS.PROVIDER_ERROR, [`CODEX_${reason}${detail}`], null);
    }

    const responseText = typeof result.content === 'string' ? result.content : '';
    if (Buffer.byteLength(responseText, 'utf8') > maxResponseBytes) {
      // Hostile or runaway output: refuse before parsing anything.
      return finishFailure(
        TRADER_DECISION_STATUS.INVALID_JSON,
        [`model response is ${Buffer.byteLength(responseText, 'utf8')} bytes; the cap is ${maxResponseBytes}`],
        null,
      );
    }

    const parsed = parseTraderResponse(responseText, { maxBytes: maxResponseBytes });
    if (!parsed.ok) {
      return finishFailure(TRADER_DECISION_STATUS.INVALID_JSON, parsed.issues, responseText);
    }

    const raw = /** @type {Record<string, unknown>} */ (parsed.value);
    if (snapshotId !== null && raw.snapshot_id !== snapshotId) {
      return finishFailure(
        TRADER_DECISION_STATUS.SNAPSHOT_MISMATCH,
        [
          `decision.snapshot_id ${JSON.stringify(raw.snapshot_id)} does not match the snapshot that was sent (${JSON.stringify(snapshotId)})`,
        ],
        responseText,
      );
    }

    const validated = validateTraderDecision(raw, { expectedSnapshotId: snapshotId });
    if (!validated.valid) {
      return finishFailure(TRADER_DECISION_STATUS.CONTRACT_VIOLATION, validated.issues, responseText);
    }

    const receivedAt = Number(clock());
    const decisionId = `dec_${sha256Hex(`${snapshotId ?? 'none'}|${model}|${startedAt}|${sequence}`).slice(0, 16)}`;
    /** @type {any} */
    let decision;
    try {
      decision = finalizeTraderDecision(validated.value, {
        decisionId,
        provider: providerId,
        modelId: model,
        receivedAt,
        expectedSnapshotId: snapshotId,
      });
    } catch (error) {
      return finishFailure(
        TRADER_DECISION_STATUS.CONTRACT_VIOLATION,
        [error instanceof Error ? error.message : 'decision could not be finalised'],
        responseText,
      );
    }

    const telemetry = buildTelemetryRecord({
      provider: providerId,
      model,
      promptVersion: prompt.version,
      schemaVersion: TRADER_SCHEMA_VERSION,
      snapshotId,
      contextBytes,
      promptBytes,
      wallTimeMs: receivedAt - startedAt,
      transportDurationMs,
      usage,
      promptText,
      responseText,
      status: TRADER_DECISION_STATUS.OK,
      decisionId,
      issues: [],
    });
    await writeJournal(TRADER_DECISION_EVENT.CALL, { symbol: decision.symbol, reason: 'OK', metadata: telemetry });
    await writeJournal(TRADER_DECISION_EVENT.ACCEPTED, {
      symbol: decision.symbol,
      reason: decision.action,
      metadata: {
        decision_id: decisionId,
        action: decision.action,
        confidence: decision.confidence,
        snapshot_id: snapshotId,
        schema_version: TRADER_SCHEMA_VERSION,
      },
    });

    return Object.freeze({
      ok: true,
      status: TRADER_DECISION_STATUS.OK,
      decision,
      issues: Object.freeze([]),
      telemetry,
    });
  }

  return Object.freeze({
    decide,
    enabled: () => enabled,
    modelId: model,
    providerId,
    promptVersion: TRADER_PROMPT_VERSION,
  });
}
