/**
 * PAPER-only continuous Trader orchestrator.
 *
 * The engine owns scheduling, durable plan state and AI degradation policy. It
 * never sizes or admits an entry itself: every entry is sent to PaperSession,
 * whose Risk Engine remains the sole approval authority.
 */
import { ConfigError } from '../config/config-error.mjs';
import { createJournalEvent, JOURNAL_EVENT } from '../state/journal.mjs';
import { evaluateTradePlan, TRADE_PLAN_EVENT } from './trade-plan.mjs';
import { buildTraderContext } from './trader-context.mjs';
import { TRADER_ACTION } from './trader-contract.mjs';
import { budgetRefusal, replayEngineBudget } from './engine-budget.mjs';
import { AI_SKIP } from './market-gate.mjs';

const ENTRY_ACTIONS = new Set([TRADER_ACTION.ENTER_LONG, TRADER_ACTION.ENTER_SHORT]);

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function positionState(position, snapshot, state) {
  const price = finite(snapshot?.markPrice) ?? finite(snapshot?.lastPrice);
  if (price === null) return null;
  return {
    side: position.side,
    entryPrice: position.entryPrice,
    initialStopLoss: state.initial_stop_loss,
    stopLoss: position.stopLoss,
    takeProfit: position.takeProfit,
    currentPrice: price,
    openedAt: state.opened_at,
    breakevenApplied: state.breakeven_applied,
    trailingActive: state.trailing_active,
    partialClosed: state.partial_closed,
    fundingRate: snapshot.fundingRate ?? null,
    indicators: snapshot.indicators ?? null,
  };
}

/** A stable entry identity survives restart through the append-only journal. */
export function entryDedupeKey(decision) {
  return `${decision.symbol}|${decision.hypothesis}|${decision.decision_id}`;
}

export function decisionToProposal(decision, now) {
  return Object.freeze({
    symbol: decision.symbol,
    side: decision.action === TRADER_ACTION.ENTER_LONG ? 'LONG' : 'SHORT',
    entryPrice: decision.entry_price,
    stopLossPrice: decision.stop_loss,
    takeProfitPrice: decision.take_profit,
    confidence: decision.confidence,
    strategyId: `ai-trader:${decision.decision_id}`,
    timestamp: now,
  });
}

/** Replay the engine-owned state from journal records, without any exchange I/O. */
export function replayTradingEngine(events) {
  const plans = new Map();
  const entries = new Set();
  for (const event of events ?? []) {
    const meta = event?.metadata;
    if (event?.eventType === JOURNAL_EVENT.TRADE_PLAN_ACTION && meta?.kind === 'PLAN_STATE' && typeof meta.symbol === 'string') {
      plans.set(meta.symbol, meta.state);
    }
    if (event?.eventType === JOURNAL_EVENT.TRADE_PLAN_ACTION && meta?.kind === 'ENTRY_DEDUPE' && typeof meta.key === 'string') entries.add(meta.key);
    if (event?.eventType === JOURNAL_EVENT.TRADE_PLAN_ACTION && meta?.kind === 'ENTRY_DEDUPE_RELEASED' && typeof meta.key === 'string') entries.delete(meta.key);
    if (event?.eventType === JOURNAL_EVENT.POSITION_CLOSED && typeof event.symbol === 'string') plans.delete(event.symbol);
  }
  return Object.freeze({ plans, entries });
}

/**
 * @param {{
 *  session: object, marketData: { getSnapshots: () => Promise<object[]> }, trader: { decide: Function },
 *  journal?: { record: Function }, fees?: object, now?: () => number,
 *  maxSnapshotAgeMs?: number, minSnapshots?: number, contextMaxSymbols?: number, costModel?: object, logger?: object,
 *  sleep?: (ms: number) => Promise<void>, random?: () => number,
 *  beforeCycle?: () => Promise<void>, beforeSubmit?: () => Promise<void>,
 *  budget?: { maxCallsPerHour?: number, maxCallsPerDay?: number, maxCostPerDay?: number }
 * }} options
 */
export function createTradingEngine(options) {
  if (!options?.session || !options?.marketData || !options?.trader) throw new ConfigError('trading engine requires session, marketData and trader');
  const session = options.session;
  const now = options.now ?? (() => Date.now());
  const journal = options.journal ?? session.journal ?? null;
  if (session.mode === 'DEMO' && (!journal || typeof journal.record !== 'function' || typeof journal.read !== 'function')) {
    throw new ConfigError('DEMO trading engine requires a durable journal with record() and read()', { field: 'journal' });
  }
  const logger = options.logger ?? { warn() {}, info() {}, error() {} };
  const maxSnapshotAgeMs = options.maxSnapshotAgeMs ?? 30_000;
  const minSnapshots = options.minSnapshots ?? 1;
  // Demo-ops v1: event gating + purpose accounting. Both default to inert so
  // every existing caller (PAPER loop, tests) keeps its current behavior.
  const gate = options.gate ?? null;
  const callPurpose = options.purpose === 'test' ? 'test' : 'ops';
  if (gate !== null && typeof gate.evaluateEntry !== 'function') throw new ConfigError('trading engine gate requires evaluateEntry/commitEntry', { field: 'gate' });
  if (!Number.isSafeInteger(maxSnapshotAgeMs) || maxSnapshotAgeMs <= 0 || !Number.isSafeInteger(minSnapshots) || minSnapshots <= 0) {
    throw new ConfigError('trading engine snapshot limits must be positive integers');
  }
  const plans = new Map();
  const entryKeys = new Set();
  let budget = { hourlyCalls: 0, dailyCalls: 0, dailyCost: 0, estimatedDailyCost: 0, actualDailyCost: 0 };
  let recovering = false;
  let running = false;

  async function record(eventType, symbol, reason, metadata) {
    if (!journal?.record) return;
    await journal.record(createJournalEvent({ eventType, symbol, reason, metadata }));
  }
  async function persistPlan(symbol, state) {
    plans.set(symbol, state);
    await record(JOURNAL_EVENT.TRADE_PLAN_ACTION, symbol, 'PLAN_STATE', { kind: 'PLAN_STATE', symbol, state });
  }

  async function recover() {
    if (!journal?.read) return { plans: 0, entries: 0 };
    recovering = true;
    try {
      const { events, skippedTail = false } = await journal.read();
      if (skippedTail) {
        throw new ConfigError('Trading engine recovery refused: journal has a truncated final record; repair or reset it explicitly before trading.', { field: 'journal' });
      }
      const replay = replayTradingEngine(events);
      for (const [symbol, plan] of replay.plans) plans.set(symbol, plan);
      for (const key of replay.entries) entryKeys.add(key);
      budget = replayEngineBudget(events, now());
      return { plans: plans.size, entries: entryKeys.size, budget: { ...budget } };
    } finally {
      recovering = false;
    }
  }

  async function executePlan(position, snapshot, { allowAiService = true } = {}) {
    const planState = plans.get(position.symbol);
    if (!planState) return [];
    const state = positionState(position, snapshot, planState);
    if (!state) return [];
    const result = evaluateTradePlan({
      plan: planState.plan,
      state,
      now: now(),
      fees: options.fees,
      invalidation_conditions: planState.invalidation_conditions,
      reevaluation_triggers: planState.reevaluation_triggers,
      fired_keys: planState.fired_keys,
    });
    let next = {
      ...planState,
      fired_keys: [...planState.fired_keys],
    };
    for (const event of result.events) {
      let operation;
      if (event.type === TRADE_PLAN_EVENT.MOVE_STOP || event.type === TRADE_PLAN_EVENT.TRAIL_STOP) {
        operation = await session.modifyPositionProtection({ symbol: position.symbol, stopLoss: event.price });
        if (operation?.ok !== true) continue;
        next = { ...next, ...(event.type === TRADE_PLAN_EVENT.MOVE_STOP
          ? { breakeven_applied: true }
          : { trailing_active: true }) };
      } else if (event.type === TRADE_PLAN_EVENT.PARTIAL_CLOSE) {
        if (typeof session.reducePosition !== 'function') throw new ConfigError('PAPER session must expose reducePosition for a plan partial close');
        operation = await session.reducePosition({
          symbol: position.symbol,
          quantity: position.quantity * event.size_pct,
          market: snapshot,
          reason: 'TRADE_PLAN_PARTIAL_CLOSE',
        });
        if (operation?.ok === false) continue;
        next = { ...next, partial_closed: true };
      } else if (event.type === TRADE_PLAN_EVENT.MAX_HOLD_EXPIRED || event.type === TRADE_PLAN_EVENT.INVALIDATED) {
        operation = await session.closePosition({ symbol: position.symbol, market: snapshot, reason: event.type });
        if (operation?.ok === false) continue;
        if (typeof event.key === 'string') next = { ...next, fired_keys: [...new Set([...next.fired_keys, event.key])] };
      } else if (event.type === TRADE_PLAN_EVENT.REEVALUATE) {
        await record(JOURNAL_EVENT.TRADE_PLAN_REEVALUATE, position.symbol, event.reason, { event });
        // Goal 3(b)/4: a reevaluation trigger fired, but the Trader is asked
        // only when the position's material state actually changed since the
        // last analyzed call (bucketed R/SL/TP-distance fingerprint).
        let serviceTrigger = true;
        if (gate) {
          const evaluation = await gate.evaluateService(position, snapshot);
          serviceTrigger = evaluation.trigger;
          if (!serviceTrigger) await record(JOURNAL_EVENT.AI_DECISION_REJECTED, position.symbol, AI_SKIP.UNCHANGED, { kind: 'gate_skip', fingerprint: evaluation.fingerprint });
        }
        // OPS_PAUSE keeps deterministic plan execution active but must not
        // reach the model through a plan reevaluation trigger.
        if (serviceTrigger && allowAiService) await askTrader([snapshot], position, true);
        continue;
      }
      // Completion is journaled and made durable only after the session confirms
      // the mechanical operation. Explicit { ok: false } stays pending.
      await persistPlan(position.symbol, next);
      await record(JOURNAL_EVENT.TRADE_PLAN_ACTION, position.symbol, event.type, { event });
    }
    return result.events;
  }

  async function askTrader(snapshots, position = null, update = false, eventOnly = false) {
    let context;
    try {
      // Re-fold durable spend before every admission. This makes the hourly
      // sliding window and the UTC-day window reopen while the process stays
      // alive rather than only after a restart.
      if (journal?.read) {
        const replay = await journal.read();
        if (replay?.skippedTail) throw new ConfigError('Trading engine budget refresh refused: journal has a truncated final record.', { field: 'journal' });
        budget = replayEngineBudget(replay?.events ?? [], now());
      }
      // Purpose separation (AC7): a position-bearing call is a service call;
      // an entry scan is an entry call. Both are accounted inside the single
      // global daily cap, and entry calls respect the share/spacing gates.
      const callKind = position !== null ? 'service' : 'entry';
      context = buildTraderContext({ snapshots, maxSymbols: options.contextMaxSymbols ?? 10, costModel: options.costModel, now });
      // Reserve the *next* request's assembled prompt estimate before the
      // provider can be reached.  A cap is an admission envelope, not merely a
      // post-hoc alarm: admitting a request that crosses it is an overshoot.
      const nextEstimatedCost = typeof options.trader?.estimateCost === 'function'
        ? options.trader.estimateCost({ context, position })
        : 0;
      const refusal = budgetRefusal(budget, options.budget, {
        purpose: callPurpose,
        kind: callKind,
        nowMs: now(),
        nextEstimatedCost,
      });
      // Controlled evidence is an explicitly DEMO-only trader source. It never
      // invokes a provider and writes zero-spend telemetry, so model-call/cost
      // caps must not suppress the separately authorised mechanical proof.
      const controlledDemoEvidence = session.mode === 'DEMO' && options.trader?.controlledDemoEvidence === true;
      if (refusal !== null && !controlledDemoEvidence) {
        await record(JOURNAL_EVENT.AI_DECISION_CALL, null, refusal, { cost: { estimated: true, spent: false, input: 0, output: 0, unit: 'tokens' }, status: refusal, purpose: callPurpose, call_kind: callKind });
        return { status: 'BUDGET_REFUSED', reason: refusal };
      }
      const outcome = await options.trader.decide({ context, position });
      // Past this line the Trader was actually called: the market state behind
      // the call was presented, so callers may commit analysis fingerprints.
      const called = (result) => ({ ...result, traderCalled: true });
      // Goal 4: when a service call actually ran, the position's state is now
      // analyzed — persist its fingerprint so identical ticks skip later.
      if (gate && position !== null && outcome?.telemetry?.cost?.spent === true) {
        await gate.commitService(position, snapshots[0]).catch(() => {});
      }
      // A real service journals telemetry itself; re-read on the next recovery.
      // In-memory accounting is advanced only for a successful provider attempt.
      if (outcome?.telemetry?.cost?.spent === true) {
        const cost = outcome.telemetry.cost;
        const estimatedCost = Number(cost.estimate_input ?? cost.input ?? 0) + Number(cost.estimate_output ?? cost.output ?? 0);
        const actualCost = Number(cost.actual_input ?? cost.input ?? 0) + Number(cost.actual_output ?? cost.output ?? 0);
        const spentCost = budget.dailyCost + estimatedCost;
        budget = {
          ...budget,
          hourlyCalls: budget.hourlyCalls + 1,
          dailyCalls: budget.dailyCalls + 1,
          dailyCost: spentCost,
          estimatedDailyCost: (budget.estimatedDailyCost ?? budget.dailyCost) + estimatedCost,
          actualDailyCost: (budget.actualDailyCost ?? budget.dailyCost) + actualCost,
          // Purpose lanes stay consistent even when no journal re-read follows.
          opsCalls: callPurpose === 'ops' ? (budget.opsCalls ?? 0) + 1 : budget.opsCalls,
          testCalls: callPurpose === 'test' ? (budget.testCalls ?? 0) + 1 : budget.testCalls,
          entryCalls: callPurpose === 'ops' && callKind === 'entry' ? (budget.entryCalls ?? 0) + 1 : budget.entryCalls,
          lastEntryCallAt: callPurpose === 'ops' && callKind === 'entry' ? now() : budget.lastEntryCallAt,
        };
      }
      if (!outcome?.ok || !outcome.decision) return called({ status: outcome?.status ?? 'NO_DECISION' });
      const decision = outcome.decision;
      if (position !== null && update) {
        if (eventOnly) return called({ status: `EVENT_${decision.action}` });
        if (decision.action === TRADER_ACTION.UPDATE_SL) {
          await session.modifyPositionProtection({ symbol: position.symbol, stopLoss: decision.stop_loss });
        } else if (decision.action === TRADER_ACTION.UPDATE_TP) {
          await session.modifyPositionProtection({ symbol: position.symbol, takeProfit: decision.take_profit });
        } else if (decision.action === TRADER_ACTION.PARTIAL_CLOSE && typeof session.reducePosition === 'function') {
          await session.reducePosition({ symbol: position.symbol, quantity: position.quantity * decision.close_fraction, market: snapshots[0], reason: 'TRADER_PARTIAL_CLOSE' });
        } else if (decision.action === TRADER_ACTION.CLOSE) {
          await session.closePosition({ symbol: position.symbol, market: snapshots[0], reason: 'TRADER_CLOSE' });
        }
        return called({ status: decision.action });
      }
      if (!ENTRY_ACTIONS.has(decision.action)) return called({ status: decision.action });
      if (update || session.killSwitchState?.().engaged) return called({ status: update ? 'UPDATE_NO_ENTRY' : 'KILL_SWITCH' });
      // This is deliberately deterministic rather than a prompt-only policy.
      // A model response cannot admit a new position unless the exact request
      // carried an explicit fee + slippage model that permits a post-cost
      // outcome calculation. Position-protection actions above remain intact.
      if (context?.cost_model?.status !== 'CONFIGURED') {
        await record(JOURNAL_EVENT.TRADE_PLAN_ACTION, decision.symbol, 'COST_MODEL_UNAVAILABLE', {
          kind: 'ADMISSION_REFUSED',
          reasonCode: 'COST_MODEL_UNAVAILABLE',
          cost_model_status: context?.cost_model?.status ?? 'UNAVAILABLE',
        });
        return called({ status: 'COST_MODEL_UNAVAILABLE' });
      }
      const key = entryDedupeKey(decision);
      if (entryKeys.has(key)) return called({ status: 'DUPLICATE_ENTRY' });
      // A file-backed kill switch may have appeared while the provider was
      // deciding. Re-check at the admission boundary, not only at cycle start.
      await options.beforeSubmit?.();
      if (session.killSwitchState?.().engaged) return called({ status: 'KILL_SWITCH' });
      entryKeys.add(key);
      await record(JOURNAL_EVENT.TRADE_PLAN_ACTION, decision.symbol, 'ENTRY_DEDUPE', { kind: 'ENTRY_DEDUPE', key });
      const snapshot = snapshots.find((item) => item.symbol === decision.symbol);
      // This is the final, synchronous admission guard: every await needed to
      // reserve the entry has completed, and no await occurs before submit.
      // If the switch engaged during that reservation, release it durably so a
      // later cycle or recovery can retry cleanly after operator release.
      if (session.killSwitchState?.().engaged) {
        entryKeys.delete(key);
        await record(JOURNAL_EVENT.TRADE_PLAN_ACTION, decision.symbol, 'KILL_SWITCH', {
          kind: 'ENTRY_DEDUPE_RELEASED', key, admission: 'KILL_SWITCH',
        });
        return called({ status: 'KILL_SWITCH' });
      }
      const admitted = await session.submit({ proposal: decisionToProposal(decision, now()), market: snapshot });
      if (!admitted.executed) {
        await record(JOURNAL_EVENT.TRADE_PLAN_ACTION, decision.symbol, 'ADMISSION_REFUSED', {
          kind: 'ADMISSION_REFUSED',
          key,
          reasonCode: admitted?.reasonCode ?? null,
          message: admitted?.message ?? null,
        });
      }
      if (admitted.executed) {
        await persistPlan(decision.symbol, {
          decision_id: decision.decision_id,
          opened_at: now(),
          initial_stop_loss: decision.stop_loss,
          plan: decision.trade_plan,
          invalidation_conditions: decision.invalidation_conditions,
          reevaluation_triggers: decision.reevaluation_triggers,
          fired_keys: [], breakeven_applied: false, trailing_active: false, partial_closed: false,
        });
        // The position is now live. Ask the same Trader again in update mode so
        // it can react to the confirmed exchange/session state, but never admit
        // a second entry from this lifecycle event.
        const opened = await session.getPosition?.(decision.symbol);
        if (opened) await askTrader([snapshot], opened, true);
      }
      return called({ status: admitted.executed ? 'ENTERED' : 'RISK_REFUSED', admitted });
    } catch (error) {
      // ConfigError from prompt/context and provider failures are non-decisions:
      // protection keeps running and the next cadence is allowed to retry.
      logger.warn('trader call rejected; continuing deterministic protection', { error: error instanceof Error ? error.message : String(error) });
      await record(JOURNAL_EVENT.AI_DECISION_REJECTED, null, 'ENGINE_DECIDE_REJECTED', { issue_count: 1 });
      return { status: 'NO_TRADE' };
    }
  }

  async function cycle() {
    if (recovering) return { status: 'RECOVERING' };
    await options.beforeCycle?.();
    // Demo-ops v1 (goal 1): an operator pause (file-backed, loop-persistent)
    // stops new entries and AI service calls but NEVER the deterministic plan
    // protection below, so a paused loop keeps its positions covered.
    const paused = options.paused ? await options.paused() : false;
    // Entry scanning remains all-or-nothing, but an incomplete TOP-N scan must
    // never prevent an already-open position from receiving deterministic
    // protection. Fetch position snapshots independently below when necessary.
    let snapshots = null;
    let scanFailure = null;
    try {
      snapshots = await options.marketData.getSnapshots();
    } catch (error) {
      scanFailure = error;
      logger.warn('market scan unavailable; continuing per-position protection', { error: error instanceof Error ? error.message : String(error) });
    }
    const current = now();
    const usable = Array.isArray(snapshots) ? snapshots.filter((snapshot) => {
      const at = Date.parse(snapshot.timestamp);
      return Number.isFinite(at) && current - at <= maxSnapshotAgeMs;
    }) : [];
    const scanStatus = scanFailure
      ? 'INCOMPLETE_SNAPSHOT'
      : (!Array.isArray(snapshots) || snapshots.length < minSnapshots
        ? 'INCOMPLETE_SNAPSHOT'
        : (usable.length !== snapshots.length || usable.length < minSnapshots ? 'STALE_SNAPSHOT' : null));
    async function reconcilePositions() {
      try {
        return await session.getOpenPositions();
      } catch (error) {
        // A private-account read is the admission boundary. Do not guess that
        // the account is flat after a timeout/VPN loss: retain exchange-side
        // protection and try reconciliation again on the next cadence, but
        // block all new entries while the exchange state is unknown.
        const message = error instanceof Error ? error.message : String(error);
        logger.warn('exchange position state unavailable; entries blocked pending reconciliation', { error: message });
        await record(JOURNAL_EVENT.RUNTIME_ERROR, null, 'EXCHANGE_STATE_UNKNOWN', {
          stage: 'get_open_positions', retryable: true, message,
        }).catch((journalError) => logger.error('failed to persist exchange-state failure', { error: journalError instanceof Error ? journalError.message : String(journalError) }));
        return null;
      }
    }
    const positions = await reconcilePositions();
    if (positions === null) {
      return { status: 'EXCHANGE_STATE_UNKNOWN', events: [], protectionOnly: true, entry: { status: 'EXCHANGE_STATE_UNKNOWN' } };
    }
    const positionSnapshots = new Map(usable.map((snapshot) => [snapshot.symbol, snapshot]));
    for (const position of positions) {
      if (positionSnapshots.has(position.symbol) || typeof options.marketData.getSnapshot !== 'function') continue;
      try {
        const snapshot = await options.marketData.getSnapshot(position.symbol);
        const at = Date.parse(snapshot?.timestamp);
        if (snapshot?.symbol === position.symbol && Number.isFinite(at) && current - at <= maxSnapshotAgeMs) positionSnapshots.set(position.symbol, snapshot);
      } catch (error) {
        logger.warn('position market data unavailable; skipping only that position', { symbol: position.symbol, error: error instanceof Error ? error.message : String(error) });
      }
    }
    async function protectPositions(candidates) {
      const events = [];
      for (const position of candidates) {
        const snapshot = positionSnapshots.get(position.symbol);
        if (!snapshot) continue;
        try {
          const positionEvents = await executePlan(position, snapshot, { allowAiService: !paused });
          events.push(...positionEvents);
          if (!paused && positionEvents.some((event) => event.type === TRADE_PLAN_EVENT.PARTIAL_CLOSE)) {
            const currentPosition = await session.getPosition?.(position.symbol);
            if (currentPosition) await askTrader([snapshot], currentPosition, true);
          }
        } catch (error) {
          logger.warn('position protection failed; continuing other positions', { symbol: position.symbol, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return events;
    }
    // A ranked multi-symbol universe is atomic: trading on a surviving subset
    // would let an incomplete market cycle change the selection/context.
    if (scanStatus) return { status: scanStatus, events: await protectPositions(positions), protectionOnly: true };
    const marketOutcomes = [];
    for (const snapshot of usable) {
      try {
        marketOutcomes.push([snapshot, await session.onMarketUpdate(snapshot)]);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn('exchange market-update state unavailable; entries blocked pending reconciliation', { symbol: snapshot.symbol, error: message });
        await record(JOURNAL_EVENT.RUNTIME_ERROR, snapshot.symbol, 'EXCHANGE_STATE_UNKNOWN', {
          stage: 'on_market_update', retryable: true, message,
        }).catch((journalError) => logger.error('failed to persist market-update failure', { error: journalError instanceof Error ? journalError.message : String(journalError) }));
        return { status: 'EXCHANGE_STATE_UNKNOWN', events: await protectPositions(positions), protectionOnly: true, entry: { status: 'EXCHANGE_STATE_UNKNOWN' } };
      }
    }
    // Reconcile again after market updates. This read must have the same
    // fail-closed behavior as the initial admission check: a mid-cycle VPN/API
    // failure may not escape the loop or trigger an entry using stale state.
    const refreshedPositions = await reconcilePositions();
    if (refreshedPositions === null) return { status: 'EXCHANGE_STATE_UNKNOWN', events: [], protectionOnly: true, entry: { status: 'EXCHANGE_STATE_UNKNOWN' } };
    const events = await protectPositions(refreshedPositions);
    if (paused) {
      await record(JOURNAL_EVENT.AI_DECISION_REJECTED, null, AI_SKIP.PAUSED, { kind: 'gate_skip', detail: 'operator pause is armed; deterministic protection continues' });
      return { status: 'PAUSED', events };
    }
    // A stop or take-profit can close a position during the market update before
    // plan execution sees it. Notify the Trader in event-only update mode: it
    // records a fresh decision but cannot reopen exposure from a close event.
    for (const [snapshot, outcome] of marketOutcomes) {
      for (const closed of outcome?.closed ?? []) await askTrader([snapshot], closed, true, true);
    }
    // Goals 3+4: entry analysis runs only for snapshots that pass the
    // deterministic pre-screen AND whose (per-symbol cooldown, fingerprint)
    // gate opened. Skips are journaled as ONE aggregate event per cycle, so
    // the deterministic scan stays free of 10x-per-cycle log noise. Without
    // a gate the scan behaves exactly as before.
    if (gate) {
      const { candidates, skipped } = await gate.evaluateEntry(usable);
      if (candidates.length === 0) {
        if (skipped.length > 0) await record(JOURNAL_EVENT.AI_DECISION_REJECTED, null, skipped[0].reason, { kind: 'gate_skip', skips: skipped.map((skip) => ({ symbol: skip.symbol, reason: skip.reason, ...(skip.detail ?? {}) })) });
        return { status: 'GATED', events, entry: { status: skipped[0]?.reason ?? AI_SKIP.NO_SETUP, skipped: skipped.length } };
      }
      if (skipped.length > 0) await record(JOURNAL_EVENT.AI_DECISION_REJECTED, null, 'GATED_PARTIAL', { kind: 'gate_skip', skipped: skipped.length, analyzing: candidates.map((candidate) => candidate.snapshot.symbol) });
      // Preserve why a granular entry timeframe passed the deterministic gate
      // in the actual outbound context.  This is advisory evidence only: the
      // Trader still may return NO_TRADE and all risk admission remains below.
      const entrySnapshots = candidates.map((candidate) => ({
        ...candidate.snapshot,
        entrySetup: {
          name: candidate.setup, direction: candidate.direction, timeframe: candidate.timeframe,
          evidence: candidate.evidence,
        },
      }));
      const entry = await askTrader(entrySnapshots);
      // Commit analysis fingerprints only when the Trader call actually
      // happened. A budget refusal must NOT mark the state as analyzed — the
      // candidate stays eligible for analysis once budget reopens.
      if (entry.traderCalled === true) await gate.commitEntry(candidates);
      return { status: 'OK', events, entry };
    }
    const entry = await askTrader(usable);
    return { status: 'OK', events, entry };
  }

  /**
   * Run a bounded-cadence entry scanner without overlapping cycles. Plan
   * protection remains part of each cycle, while a failed model call backs off
   * instead of creating a retry storm. The injected sleep makes this fully
   * deterministic in tests and keeps timer ownership out of the core loop.
   *
   * @param {{ intervalMs: number, maxBackoffMs?: number, jitterRatio?: number }} config
   */
  async function run(config) {
    const intervalMs = config?.intervalMs;
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) throw new ConfigError('trading engine intervalMs must be a positive integer');
    if (running) throw new ConfigError('trading engine is already running');
    const maxBackoffMs = config.maxBackoffMs ?? intervalMs * 16;
    const jitterRatio = config.jitterRatio ?? 0.1;
    if (!Number.isSafeInteger(maxBackoffMs) || maxBackoffMs < intervalMs || !Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
      throw new ConfigError('invalid trading engine backoff configuration');
    }
    const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const random = options.random ?? Math.random;
    let failures = 0;
    running = true;
    try {
      while (running) {
        const result = await cycle();
        // Ops heartbeat seam: fires after every completed cycle with the cycle
        // result. A failing observer must never break the trading loop, so its
        // errors are logged and swallowed by design.
        if (options.afterCycle) {
          try { await options.afterCycle(result); } catch (error) {
            logger.warn('afterCycle observer failed; loop continues', { error: error instanceof Error ? error.message : String(error) });
          }
        }
        const failed = result.entry?.status === 'NO_TRADE';
        failures = failed ? failures + 1 : 0;
        const delay = Math.min(maxBackoffMs, intervalMs * (2 ** failures));
        const jitter = Math.floor(delay * jitterRatio * ((random() * 2) - 1));
        await sleep(Math.max(0, delay + jitter));
      }
    } finally {
      running = false;
    }
  }

  function stop() {
    running = false;
  }

  return Object.freeze({ cycle, recover, executePlan, run, stop, state: () => ({ plans: new Map(plans), entryKeys: new Set(entryKeys), budget: { ...budget }, running }) });
}
