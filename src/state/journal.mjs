/**
 * Append-only trading journal.
 *
 * Every paper-trading event is written as one JSON object per line (JSONL), so
 * the file can be appended to without parsing it, survives partial writes at the
 * tail, and can be replayed with `readline`. No database dependency: the volume
 * here is a handful of records per trade.
 *
 * The journal is the historical record. It is never rewritten or truncated by
 * normal operation — only `paper:reset`, with an explicit confirmation flag,
 * removes it.
 *
 * @module state/journal
 */
import { ConfigError } from '../config/config-error.mjs';
import { appendLine, ensureDirectory, fileExists, readLines } from './jsonl-file.mjs';

/** The complete set of event types this stage emits. */
export const JOURNAL_EVENT = Object.freeze({
  SIGNAL_RECEIVED: 'SIGNAL_RECEIVED',
  RISK_ACCEPTED: 'RISK_ACCEPTED',
  RISK_REJECTED: 'RISK_REJECTED',
  ORDER_SUBMITTED: 'ORDER_SUBMITTED',
  ORDER_FILLED: 'ORDER_FILLED',
  // A market order that only partly filled; the remainder was cancelled. Kept
  // separate from ORDER_FILLED so the shortfall is explicit in the history.
  PARTIAL_FILL: 'PARTIAL_FILL',
  POSITION_OPENED: 'POSITION_OPENED',
  POSITION_UPDATED: 'POSITION_UPDATED',
  // A reduce-only PAPER fill; the residual position remains open and protected.
  POSITION_PARTIALLY_CLOSED: 'POSITION_PARTIALLY_CLOSED',
  STOP_LOSS_FILLED: 'STOP_LOSS_FILLED',
  TAKE_PROFIT_FILLED: 'TAKE_PROFIT_FILLED',
  POSITION_CLOSED: 'POSITION_CLOSED',
  // Strategy layer (MASTER_SPEC §20-21, §25): the auditable record of what a
  // strategy decided, including a deliberate "no signal".
  STRATEGY_DECISION: 'STRATEGY_DECISION',
  // Emergency stop (MASTER_SPEC §44): engaging/releasing the kill switch is an
  // operational act, so it belongs in the same append-only history.
  KILL_SWITCH_ENGAGED: 'KILL_SWITCH_ENGAGED',
  KILL_SWITCH_DISENGAGED: 'KILL_SWITCH_DISENGAGED',
  // One-shot TESTNET_ONCE. A second submission is refused by the execution-layer
  // guard, and the session records its graceful shutdown, so the at-most-once
  // invariant is auditable from the same history.
  TESTNET_ONCE_ORDER_BLOCKED: 'TESTNET_ONCE_ORDER_BLOCKED',
  TESTNET_ONCE_SHUTDOWN: 'TESTNET_ONCE_SHUTDOWN',
  // Market-data observability (MASTER_SPEC §20-21). The market-data layer never
  // writes to disk itself; it emits these to an injected observer, which may be
  // this journal.
  MARKET_DATA_CONNECTED: 'MARKET_DATA_CONNECTED',
  MARKET_DATA_DISCONNECTED: 'MARKET_DATA_DISCONNECTED',
  MARKET_DATA_TICK: 'MARKET_DATA_TICK',
  MARKET_DATA_ERROR: 'MARKET_DATA_ERROR',
  // Backtesting (MASTER_SPEC §27-28). A backtest replays the same trading
  // events as PAPER plus its own run boundaries and per-bar anomalies, so the
  // whole run is auditable from one append-only history.
  BACKTEST_STARTED: 'BACKTEST_STARTED',
  BACKTEST_BAR: 'BACKTEST_BAR',
  BACKTEST_COMPLETED: 'BACKTEST_COMPLETED',
  // Reconciliation and recovery (MASTER_SPEC §13-15, Phase 9). Every decision
  // the recovery layer makes is auditable from the same append-only history:
  // an intent was reserved, an order was accepted, a duplicate was refused, a
  // state could not be determined, or local and exchange state disagreed.
  ORDER_SUBMIT_ATTEMPTED: 'ORDER_SUBMIT_ATTEMPTED',
  ORDER_SUBMITTED: 'ORDER_SUBMITTED',
  ORDER_SUBMIT_FAILED: 'ORDER_SUBMIT_FAILED',
  ORDER_SUBMIT_UNKNOWN: 'ORDER_SUBMIT_UNKNOWN',
  DUPLICATE_ORDER_BLOCKED: 'DUPLICATE_ORDER_BLOCKED',
  ORDER_RECONCILED: 'ORDER_RECONCILED',
  ORDER_RECONCILE_MISMATCH: 'ORDER_RECONCILE_MISMATCH',
  RECOVERY_STARTED: 'RECOVERY_STARTED',
  RECOVERY_COMPLETED: 'RECOVERY_COMPLETED',
  RECOVERY_FAILED: 'RECOVERY_FAILED',
  // Live safety gate (MASTER_SPEC Phase 10, §46). Live is the one mode where an
  // unlogged action is unacceptable, so activation attempts, their outcome, the
  // gate evaluation and every emergency-control act are append-only history.
  LIVE_ACTIVATION_ATTEMPTED: 'LIVE_ACTIVATION_ATTEMPTED',
  LIVE_ACTIVATION_GRANTED: 'LIVE_ACTIVATION_GRANTED',
  LIVE_ACTIVATION_REFUSED: 'LIVE_ACTIVATION_REFUSED',
  LIVE_GATE_EVALUATED: 'LIVE_GATE_EVALUATED',
  LIVE_SUBMIT_REFUSED: 'LIVE_SUBMIT_REFUSED',
  LIVE_EMERGENCY_ENGAGED: 'LIVE_EMERGENCY_ENGAGED',
  LIVE_EMERGENCY_RELEASED: 'LIVE_EMERGENCY_RELEASED',
  // AI Trader (ARCHITECTURE.md §3, §5). An AI decision is an input to the
  // engine, so the history must show what was asked, what came back, what was
  // accepted and what was refused — including the cost of a call that produced
  // nothing usable. `AI_DECISION_CALL` carries the per-decision telemetry
  // (provider, model, wall time, tokens, snapshot size, schema version).
  AI_DECISION_CALL: 'AI_DECISION_CALL',
  AI_DECISION_ACCEPTED: 'AI_DECISION_ACCEPTED',
  AI_DECISION_REJECTED: 'AI_DECISION_REJECTED',
  // Deterministic trade-plan execution (ARCHITECTURE.md §2): a protective move,
  // a trailing update, a partial close or a time stop taken without any AI call
  // in the path. `TRADE_PLAN_REEVALUATE` records why a fresh decision is needed.
  TRADE_PLAN_ACTION: 'TRADE_PLAN_ACTION',
  TRADE_PLAN_REEVALUATE: 'TRADE_PLAN_REEVALUATE',
  // Runtime boundaries are persisted independently from stdout so an operator
  // can reconstruct outages and launchd restarts after the fact.
  RUNTIME_ERROR: 'RUNTIME_ERROR',
  PROCESS_EXIT: 'PROCESS_EXIT',
});

/** @type {readonly string[]} */
export const JOURNAL_EVENT_TYPES = Object.freeze(Object.values(JOURNAL_EVENT));

/**
 * @typedef {object} JournalEvent
 * @property {string} timestamp ISO timestamp
 * @property {string} eventType one of JOURNAL_EVENT
 * @property {string | null} symbol
 * @property {string | null} side
 * @property {number | null} quantity
 * @property {number | null} price
 * @property {number | null} pnl
 * @property {number | null} fee
 * @property {string | null} reason reason code or short explanation
 * @property {object} metadata free-form structured detail
 */

/**
 * Build a journal event with every field present (nulls rather than omissions),
 * so downstream consumers can rely on a stable shape.
 *
 * @param {{ eventType: string, timestamp?: string, symbol?: string | null, side?: string | null, quantity?: number | null, price?: number | null, pnl?: number | null, fee?: number | null, reason?: string | null, metadata?: object }} input
 * @returns {JournalEvent}
 */
export function createJournalEvent(input) {
  if (!JOURNAL_EVENT_TYPES.includes(input.eventType)) {
    throw new ConfigError(`Unknown journal eventType ${JSON.stringify(input.eventType)}; expected one of ${JOURNAL_EVENT_TYPES.join(', ')}`, {
      field: 'eventType',
      value: input.eventType,
    });
  }

  return {
    timestamp: input.timestamp ?? new Date().toISOString(),
    eventType: input.eventType,
    symbol: input.symbol ?? null,
    side: input.side ?? null,
    quantity: finite(input.quantity),
    price: finite(input.price),
    pnl: finite(input.pnl),
    fee: finite(input.fee),
    reason: input.reason ?? null,
    metadata: sanitizeMetadata(input.metadata ?? {}),
  };
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function finite(value) {
  if (value === undefined || value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Redact anything that looks like a credential before it reaches the disk.
 *
 * The paper layer never receives secrets, but the journal is long-lived and
 * appending raw metadata is an easy way to leak one later. This is defence in
 * depth, matching the logger's policy.
 *
 * @param {object} metadata
 * @returns {object}
 */
function sanitizeMetadata(metadata) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (/secret|apikey|api_key|password|token|authorization|signature|privatekey|credential/i.test(key)) {
      out[key] = '[REDACTED]';
      continue;
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = sanitizeMetadata(/** @type {object} */ (value));
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Read every event from a journal file.
 *
 * A malformed *final* line is tolerated (it is the signature of a crash mid
 * append); a malformed line anywhere else means the file is corrupt and throws,
 * because silently skipping records would falsify the trading history.
 *
 * @param {string} filePath
 * @returns {Promise<{ events: JournalEvent[], skippedTail: boolean }>}
 * @throws {ConfigError}
 */
export async function readJournal(filePath) {
  if (!(await fileExists(filePath))) {
    return { events: [], skippedTail: false };
  }

  const lines = await readLines(filePath);
  const events = [];
  let skippedTail = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === '') continue;

    try {
      const parsed = JSON.parse(line);
      if (parsed === null || typeof parsed !== 'object' || typeof parsed.eventType !== 'string') {
        throw new Error('missing eventType');
      }
      events.push(/** @type {JournalEvent} */ (parsed));
    } catch (error) {
      const isLast = index === lines.length - 1;
      if (isLast) {
        skippedTail = true;
        break;
      }
      throw new ConfigError(
        `Journal ${filePath} is corrupt at line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
        { field: 'journal' },
      );
    }
  }

  return { events, skippedTail };
}

/**
 * Append-only journal writer.
 *
 * @param {{ filePath: string, fs?: object }} options
 * @returns {{
 *   filePath: string,
 *   record: (event: JournalEvent) => Promise<void>,
 *   recordMany: (events: JournalEvent[]) => Promise<void>,
 *   read: () => Promise<{ events: JournalEvent[], skippedTail: boolean }>,
 *   count: () => Promise<number>,
 * }}
 */
export function createJournal(options) {
  if (options === null || typeof options !== 'object' || typeof options.filePath !== 'string') {
    throw new ConfigError('createJournal requires a filePath');
  }
  const filePath = options.filePath;
  const fs = options.fs;

  return {
    filePath,

    /** Append one event. Serialized as a single line; never rewrites history. */
    async record(event) {
      if (event === null || typeof event !== 'object') {
        throw new ConfigError('Journal.record requires an event object');
      }
      if (!JOURNAL_EVENT_TYPES.includes(/** @type {any} */ (event).eventType)) {
        throw new ConfigError(`Journal.record refuses unknown eventType ${JSON.stringify(/** @type {any} */ (event).eventType)}`);
      }
      await ensureDirectory(filePath, fs);
      await appendLine(filePath, JSON.stringify(event), fs);
    },

    async recordMany(events) {
      for (const event of events) {
        await this.record(event);
      }
    },

    async read() {
      return readJournal(filePath);
    },

    async count() {
      const { events } = await readJournal(filePath);
      return events.length;
    },
  };
}