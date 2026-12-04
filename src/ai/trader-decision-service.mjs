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
 *     violating, snapshot-mismatched or out-of-context answer yields
 *     `decision: null` and no `AI_DECISION_ACCEPTED` record. What is written is
 *     telemetry: a refused attempt is costed (`AI_DECISION_CALL`) and named
 *     (`AI_DECISION_REJECTED`);
 *   - the model cannot bind a decision to data it did not see: `snapshot_id` is
 *     echoed by the model and verified against the context that was sent, and
 *     `symbol` must be one of the symbols that context actually carried;
 *   - bounded three ways: the context has a byte budget, the prompt has one, and
 *     the Trader-layer hourly call budget is enforced here rather than merely
 *     configured (the transport keeps its own lower-level window below it);
 *   - stateless: nothing is retained between calls, and the prompt for call N
 *     contains no fragment of call N-1 (no history accumulation). The only state
 *     this module keeps is the call-budget window, which is in-process and
 *     deliberately not per-symbol;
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
  decisionMatchesSymbol,
  decisionSymbol,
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
  /** The answer is about an instrument the context did not carry. */
  SYMBOL_NOT_IN_CONTEXT: 'SYMBOL_NOT_IN_CONTEXT',
  /** The provider never produced a usable answer (timeout, auth, transport). */
  PROVIDER_ERROR: 'PROVIDER_ERROR',
  /** The context itself is over the deployment's byte budget. */
  CONTEXT_TOO_LARGE: 'CONTEXT_TOO_LARGE',
  /** The assembled prompt itself is over the deployment's byte budget. */
  PROMPT_TOO_LARGE: 'PROMPT_TOO_LARGE',
  /** The Trader-layer hourly call budget is spent. */
  BUDGET_EXHAUSTED: 'BUDGET_EXHAUSTED',
});

/** Default hard cap on the model's raw response, before any parsing. */
export const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024;

/** Default per-call prompt budget, matching the transport's own default. */
export const DEFAULT_MAX_PROMPT_BYTES = 64 * 1024;

/**
 * Default budget for the serialized context, matching the context builder's own
 * default cap (`DEFAULT_TRADER_CONTEXT_BYTES`). The seam does not trust its
 * caller to have applied it.
 */
export const DEFAULT_MAX_CONTEXT_BYTES = 16 * 1024;

/** Default Trader-layer call budget, matching `TRADER_PROVIDER_DEFAULTS`. */
export const DEFAULT_MAX_CALLS_PER_HOUR = 6;

/** Conservative output reservation used for cost-cap admission. */
export const DEFAULT_ADMISSION_ESTIMATED_OUTPUT_TOKENS = 1024;

/** Width of one call-budget window: a rolling hour. */
export const CALL_BUDGET_WINDOW_MS = 60 * 60 * 1000;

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
 *   spent?: boolean,
 * }} input
 * @returns {Readonly<object>}
 */
export function buildTelemetryRecord(input) {
  const usage = input.usage ?? null;
  const measuredInput = typeof usage?.inputTokens === 'number' && usage.inputTokens > 0 ? usage.inputTokens : null;
  const measuredOutput = typeof usage?.outputTokens === 'number' && usage.outputTokens > 0 ? usage.outputTokens : null;
  const estimated = measuredInput === null || measuredOutput === null;
  // v1.3 (owner condition 1): BOTH numbers are journaled per genuine call —
  // the assemble-time byte heuristic (`estimate_*`) and the provider-reported
  // real consumption (`actual_*`, null when the provider exposed none). The
  // accounting fields `input`/`output` keep their historical meaning (measured
  // when available, estimate otherwise) so budget replay stays stable.
  const estimateInput = estimateTokens(input.promptText);
  const estimateOutput = estimateTokens(input.responseText ?? '');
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
      input: measuredInput ?? estimateInput,
      output: measuredOutput ?? estimateOutput,
      unit: 'tokens',
      estimated,
      estimate_input: estimateInput,
      estimate_output: estimateOutput,
      actual_input: measuredInput,
      actual_output: measuredOutput,
      // True only when the provider was actually invoked. A locally refused
      // attempt (context/prompt over budget, budget exhausted) costs nothing,
      // and the record must not look like a spent call in a cost analysis.
      spent: input.spent ?? true,
    }),
    status: input.status,
    decision_id: input.decisionId,
    issues: Object.freeze([...(input.issues ?? [])].slice(0, 5)),
    // AC7 purpose routing: which accounting lane consumed this call, and
    // whether it was entry analysis or position service (goal 5 reserve).
    purpose: input.purpose === 'test' ? 'test' : 'ops',
    call_kind: input.callKind === 'service' ? 'service' : 'entry',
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
 * @property {number} [maxContextBytes] hard cap on the serialized context (default 16 KB);
 *   a context over it is refused with CONTEXT_TOO_LARGE before the prompt is built
 * @property {number} [maxCallsPerHour] Trader-layer rolling-hour call budget (default 6)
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
  const maxContextBytes = options.maxContextBytes ?? DEFAULT_MAX_CONTEXT_BYTES;
  if (!Number.isSafeInteger(maxContextBytes) || maxContextBytes <= 0) {
    throw new ConfigError('the trader decision service maxContextBytes must be a positive integer', {
      field: 'maxContextBytes',
    });
  }
  const maxCallsPerHour = options.maxCallsPerHour ?? DEFAULT_MAX_CALLS_PER_HOUR;
  if (!Number.isSafeInteger(maxCallsPerHour) || maxCallsPerHour <= 0) {
    throw new ConfigError('the trader decision service maxCallsPerHour must be a positive integer', {
      field: 'maxCallsPerHour',
    });
  }
  const skills = Array.isArray(options.skills) ? Object.freeze([...options.skills]) : Object.freeze([]);
  const journal = options.journal ?? null;
  if (journal !== null && typeof journal.record !== 'function') {
    throw new ConfigError('the trader decision service journal must expose record(event)', { field: 'journal' });
  }
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
  const logger = options.logger ?? silentLogger;
  // AC7: the deployment purpose lane this service stamps on every telemetry
  // record. Default 'ops'; verification harnesses construct with 'test'.
  const callPurpose = options.callPurpose === 'test' ? 'test' : 'ops';
  const admissionEstimatedOutputTokens = options.admissionEstimatedOutputTokens ?? DEFAULT_ADMISSION_ESTIMATED_OUTPUT_TOKENS;
  if (!Number.isSafeInteger(admissionEstimatedOutputTokens) || admissionEstimatedOutputTokens < 0) {
    throw new ConfigError('admissionEstimatedOutputTokens must be a non-negative integer', { field: 'admissionEstimatedOutputTokens' });
  }

  /** In-memory sequence, only used to make decision ids unique within a run. */
  let sequence = 0;

  /**
   * Times of the calls that consumed a slot in the rolling window.
   *
   * The transport keeps its own window below this one; this is the decision
   * layer's ceiling, and it exists because "how often is the model asked" is a
   * decision-layer policy, not a transport detail. In-process by design: a
   * restart forgets the window exactly like every other budget in this system,
   * and that limitation is recorded in ARCHITECTURE.md §11 rather than hidden.
   *
   * @type {number[]}
   */
  const callTimestamps = [];

  /** @returns {number} calls still allowed inside the current window */
  function remainingCalls() {
    const nowMs = Number(clock());
    const windowStart = nowMs - CALL_BUDGET_WINDOW_MS;
    while (callTimestamps.length > 0 && callTimestamps[0] <= windowStart) callTimestamps.shift();
    return Math.max(0, maxCallsPerHour - callTimestamps.length);
  }

  /**
   * Reserve one call slot, or refuse.
   *
   * Synchronous on purpose: check-then-record cannot interleave with another
   * `decide()` that is awaiting the transport, so two concurrent callers cannot
   * both pass the check and then both spend.
   *
   * @returns {boolean} true when a slot was taken
   */
  function reserveCallSlot() {
    if (remainingCalls() <= 0) return false;
    callTimestamps.push(Number(clock()));
    return true;
  }

  /** Estimate the exact assembled request plus a bounded output reservation. */
  function estimateCost(request) {
    if (request === null || typeof request !== 'object' || request.context === null || typeof request.context !== 'object') {
      throw new ConfigError('estimateCost() requires a request object carrying a context', { field: 'context' });
    }
    const prompt = buildTraderPrompt({ context: request.context, position: request.position ?? null, skills, now: Number(clock()) });
    return estimateTokens(`${prompt.system}\n\n${prompt.user}`) + admissionEstimatedOutputTokens;
  }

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
    /** The symbols actually sent. A decision about anything else is refused. */
    const contextSymbols = Array.isArray(context.symbols)
      ? context.symbols
          .map((entry) => (typeof entry?.symbol === 'string' ? entry.symbol : null))
          .filter((symbol) => symbol !== null)
      : [];
    const contextBytes = Buffer.byteLength(JSON.stringify(context), 'utf8');
    const startedAt = Number(clock());
    sequence += 1;
    // Goal 5: a position-bearing decision services an open position; anything
    // else is entry analysis. The budget gate treats these lanes differently.
    const callKind = request.position != null ? 'service' : 'entry';

    /**
     * Finish an attempt that produced no decision.
     *
     * Cost record first, rejection second, acceptance never: a refused attempt
     * is an audit fact even when it spent nothing, and `cost.spent` says which
     * of the two it was.
     *
     * @param {string} status
     * @param {readonly string[]} issues
     * @param {{
     *   symbol?: string | null,
     *   responseText?: string | null,
     *   promptBytes?: number,
     *   promptVersion?: string,
     *   promptText?: string,
     *   transportDurationMs?: number | null,
     *   usage?: object | null,
     *   spent?: boolean,
     * }} [detail]
     */
    const refuse = async (
      status,
      issues,
      {
        symbol = null,
        responseText = null,
        promptBytes: promptByteLength = 0,
        promptVersion = TRADER_PROMPT_VERSION,
        promptText: sentPrompt = '',
        transportDurationMs: duration = null,
        usage: usageRecord = null,
        spent = false,
      } = {},
    ) => {
      const telemetry = buildTelemetryRecord({
        provider: providerId,
        model,
        promptVersion,
        schemaVersion: TRADER_SCHEMA_VERSION,
        snapshotId,
        contextBytes,
        promptBytes: promptByteLength,
        wallTimeMs: Number(clock()) - startedAt,
        transportDurationMs: duration,
        usage: usageRecord,
        promptText: sentPrompt,
        responseText,
        status,
        decisionId: null,
        issues,
        spent,
        purpose: callPurpose,
        callKind,
      });
      const artifact = Object.freeze({ request: sentPrompt, response: responseText });
      await writeJournal(TRADER_DECISION_EVENT.CALL, { symbol, reason: status, metadata: { ...telemetry, artifact } });
      await writeJournal(TRADER_DECISION_EVENT.REJECTED, {
        symbol,
        reason: status,
        metadata: { ...telemetry, artifact, issues: telemetry.issues },
      });
      logger.warn('trader decision rejected', {
        status,
        provider: providerId,
        ...(issues.length > 0 ? { first: issues[0] } : {}),
      });
      return Object.freeze({
        ok: false,
        status,
        decision: null,
        issues: Object.freeze([...issues]),
        telemetry,
      });
    };

    /**
     * The symbol an answer names, in the only shape this service will journal:
     * normalized like the context normalizes it, and bounded so a hostile answer
     * cannot write a 4 KB "symbol" into the journal.
     *
     * @param {unknown} raw
     * @returns {string | null}
     */
    const answeredSymbol = (raw) => {
      const symbol = decisionSymbol(raw);
      return symbol === null ? null : symbol.slice(0, 32);
    };

    // 1. The context itself is over the deployment's budget. The builder caps
    //    what it assembles, but this seam does not trust its caller to have used
    //    it, and a context that is too large is not sent at all.
    if (contextBytes > maxContextBytes) {
      return refuse(TRADER_DECISION_STATUS.CONTEXT_TOO_LARGE, [
        `context is ${contextBytes} bytes; the budget is ${maxContextBytes}`,
      ]);
    }

    // 2. A malformed or leaky context is a programming error: `buildTraderPrompt`
    //    throws, and nothing is sent and nothing is journaled as a call.
    const prompt = buildTraderPrompt({
      context,
      position: request.position ?? null,
      skills,
      now: startedAt,
    });

    const promptText = `${prompt.system}\n\n${prompt.user}`;
    const promptBytes = Buffer.byteLength(promptText, 'utf8');

    if (promptBytes > maxPromptBytes) {
      return refuse(
        TRADER_DECISION_STATUS.PROMPT_TOO_LARGE,
        [`prompt is ${promptBytes} bytes; the budget is ${maxPromptBytes}`],
        { promptBytes, promptVersion: prompt.version },
      );
    }

    // 3. The Trader-layer budget. A slot is taken before the call, so a locally
    //    refused attempt never spends one, and an attempt that reaches the
    //    provider counts even if it fails (the provider may have billed it).
    if (!reserveCallSlot()) {
      return refuse(
        TRADER_DECISION_STATUS.BUDGET_EXHAUSTED,
        [`the Trader-layer budget of ${maxCallsPerHour} calls per rolling hour is exhausted`],
        { promptBytes, promptVersion: prompt.version },
      );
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

    const transportDurationMs =
      typeof result?.durationMs === 'number' && Number.isFinite(result.durationMs) ? result.durationMs : null;
    const usage = result?.usage && typeof result.usage === 'object' ? result.usage : null;

    /**
     * What every branch after the call shares: the call was attempted, so the
     * cost record is measured (or flagged as an estimate), and the prompt is
     * what a token estimate is computed from.
     */
    const spentDetail = {
      spent: true,
      promptBytes,
      promptVersion: prompt.version,
      promptText,
      transportDurationMs,
      usage,
    };

    if (result === null || typeof result !== 'object' || result.ok !== true) {
      const reason = typeof result?.reason === 'string' ? result.reason : 'UNKNOWN';
      const detail = typeof result?.detail === 'string' && result.detail !== '' ? `: ${result.detail}` : '';
      return refuse(TRADER_DECISION_STATUS.PROVIDER_ERROR, [`CODEX_${reason}${detail}`], spentDetail);
    }

    const responseText = typeof result.content === 'string' ? result.content : '';
    if (Buffer.byteLength(responseText, 'utf8') > maxResponseBytes) {
      // Hostile or runaway output: refuse before parsing anything.
      return refuse(
        TRADER_DECISION_STATUS.INVALID_JSON,
        [`model response is ${Buffer.byteLength(responseText, 'utf8')} bytes; the cap is ${maxResponseBytes}`],
        { ...spentDetail, responseText },
      );
    }

    const parsed = parseTraderResponse(responseText, { maxBytes: maxResponseBytes });
    if (!parsed.ok) {
      return refuse(TRADER_DECISION_STATUS.INVALID_JSON, parsed.issues, { ...spentDetail, responseText });
    }

    const raw = /** @type {Record<string, unknown>} */ (parsed.value);
    if (snapshotId !== null && raw.snapshot_id !== snapshotId) {
      return refuse(
        TRADER_DECISION_STATUS.SNAPSHOT_MISMATCH,
        [
          `decision.snapshot_id ${JSON.stringify(raw.snapshot_id)} does not match the snapshot that was sent (${JSON.stringify(snapshotId)})`,
        ],
        { ...spentDetail, responseText, symbol: answeredSymbol(raw) },
      );
    }

    // The decision must be about an instrument the model was actually given:
    // `snapshot_id` binds the answer to the context, `symbol` binds it to a row
    // of that context. Without this, an answer about an instrument that was
    // never sent — no candles, no precision limits, nothing the Risk Engine could
    // price — would be accepted on the strength of a correctly echoed id.
    if (!decisionMatchesSymbol(raw, contextSymbols)) {
      const named = typeof raw.symbol === 'string' ? JSON.stringify(raw.symbol) : 'absent';
      return refuse(
        TRADER_DECISION_STATUS.SYMBOL_NOT_IN_CONTEXT,
        [`decision.symbol ${named} is not one of the ${contextSymbols.length} symbols in the context that was sent`],
        { ...spentDetail, responseText, symbol: answeredSymbol(raw) },
      );
    }

    const validated = validateTraderDecision(raw, { expectedSnapshotId: snapshotId });
    if (!validated.valid) {
      return refuse(TRADER_DECISION_STATUS.CONTRACT_VIOLATION, validated.issues, {
        ...spentDetail,
        responseText,
        symbol: answeredSymbol(raw),
      });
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
      return refuse(
        TRADER_DECISION_STATUS.CONTRACT_VIOLATION,
        [error instanceof Error ? error.message : 'decision could not be finalised'],
        { ...spentDetail, responseText, symbol: answeredSymbol(raw) },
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
      spent: true,
      purpose: callPurpose,
      callKind,
    });
    const artifact = Object.freeze({ request: promptText, response: responseText });
    await writeJournal(TRADER_DECISION_EVENT.CALL, { symbol: decision.symbol, reason: 'OK', metadata: { ...telemetry, artifact } });
    await writeJournal(TRADER_DECISION_EVENT.ACCEPTED, {
      symbol: decision.symbol,
      reason: decision.action,
      metadata: {
        decision_id: decisionId,
        action: decision.action,
        confidence: decision.confidence,
        snapshot_id: snapshotId,
        schema_version: TRADER_SCHEMA_VERSION,
        artifact,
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
    estimateCost,
    enabled: () => enabled,
    modelId: model,
    providerId,
    promptVersion: TRADER_PROMPT_VERSION,
    /**
     * Introspection for tests, health checks and audit records — the same shape
     * the transport exposes for its own window.
     */
    stats: () =>
      Object.freeze({
        remainingCalls: remainingCalls(),
        maxCallsPerHour,
        maxContextBytes,
      }),
  });
}

/**
 * Build the service from the reviewed Trader config, so the `AI_TRADER_*` values
 * a deployment sets are the ones actually enforced.
 *
 * This exists because a parsed-but-unused setting is worse than an absent one:
 * `AI_TRADER_MAX_CALLS_PER_HOUR` and `AI_TRADER_CONTEXT_MAX_BYTES` are advertised
 * as ceilings, and this is the seam that has to hold them. Nothing here enables
 * the feature — `config.enabled` is false unless the operator opted in.
 *
 * @param {{
 *   config: { enabled: boolean, model: string, contextMaxBytes: number, maxCallsPerHour: number, timeoutMs: number },
 *   transport: { complete: (request: object) => Promise<object> },
 *   journal?: { record: (event: object) => Promise<void> | void } | null,
 *   clock?: () => number,
 *   logger?: object,
 *   skills?: readonly object[],
 *   reasoningEffort?: 'low' | 'medium' | 'high' | null,
 * }} options
 * @returns {ReturnType<typeof createTraderDecisionService>}
 */
export function createTraderDecisionServiceFromConfig(options) {
  if (options === null || typeof options !== 'object') {
    throw new ConfigError('createTraderDecisionServiceFromConfig requires an options object');
  }
  const config = options.config;
  if (config === null || typeof config !== 'object') {
    throw new ConfigError('createTraderDecisionServiceFromConfig requires a loaded Trader config', {
      field: 'config',
    });
  }
  return createTraderDecisionService({
    enabled: config.enabled,
    model: config.model,
    transport: options.transport,
    journal: options.journal ?? null,
    clock: options.clock,
    logger: options.logger,
    skills: options.skills,
    reasoningEffort: options.reasoningEffort ?? null,
    callPurpose: options.callPurpose ?? config.callPurpose,
    // The two budgets the config advertises, enforced rather than merely parsed.
    maxContextBytes: config.contextMaxBytes,
    maxCallsPerHour: config.maxCallsPerHour,
    timeoutMs: config.timeoutMs,
  });
}
