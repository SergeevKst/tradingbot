# AI Trader v3 — Target Architecture (Stage A record)

Status: owner-approved direction, recorded 2026-12-01 on branch `tradingbot/ai-trader-v3`
(base `613b2a17` + approved PR #7 chain `2276cca`). This document is a decision
record, not an implementation plan: Stages B–D implement it.

Scope change: the multi-agent Council build is abandoned. The target is ONE local
Node.js project with a deterministic Trading Engine and two AI roles (Trader,
Auditor). Reuse of existing code is the default; nothing is rewritten for style.

## 1. Topology

```
            ┌────────────────────────────────────────────────┐
 one process│  deterministic Trading Engine (no AI, always on)│
            │  market data → strategy gates → Risk Engine →  │
            │  execution port → journal → recovery           │
            └───────▲───────────────────────┬────────────────┘
        context     │                       │ journal (append-only)
                    │                       ▼
            ┌───────┴────────┐      ┌────────────────────────┐
            │ AI Trader      │      │ AI Auditor             │
            │ 1 model/lifecycle│     │ owner-triggered only   │
            │ decides, never   │     │ reads journal, writes  │
            │ executes         │     │ proposals, no execution│
            └────────────────┘      └────────────────────────┘
```

Invariant: every exchange write and every mechanical operation is deterministic.
AI output is an *input* to the engine, never an authority over it.

## 2. Deterministic Trading Engine

- Continuous loop (not one-shot bootstrap): tick on market events and a bounded
  cadence; per-symbol state machine; no chat/history in the loop.
- Universe: TOP-10 USDT perpetuals, dynamically re-selected (turnover / OI /
  liquidity filters) on a slow cadence, not a static config list.
- Context: M1–H4 candles, open interest, funding, orderbook depth/imbalance.
- Position management, all deterministic: SL/TP, trailing, breakeven, partial
  close, time-based exits.
- Restart recovery: journal replay + exchange reconciliation before trading
  resumes; unknown order state disables trading instead of guessing.
- Journaling: append-only JSONL for every decision, fill, refusal and AI call.
- Zero AI for mechanical ops: no AI involvement in sizing, protective-order
  maintenance, trailing, reconciliation or kill-switch handling.

## 3. AI Trader (single model per lifecycle)

- One model per trade lifecycle, phases: regime → strategy → decision.
  Allowed outputs: `ENTER_LONG`, `ENTER_SHORT`, `NO_TRADE`, `HOLD`,
  `UPDATE_SL`, `UPDATE_TP`, `PARTIAL_CLOSE`, `CLOSE`.
- Output includes a formal trade plan (entry, SL, TP ladder, invalidation,
  conditions). The engine executes the plan deterministically; the model never
  sizes a position and never prices an order.
- Event-driven re-evaluation: invalidated plan conditions, adverse regime
  change, or protective-order divergence triggers a fresh decision; otherwise
  the plan runs without model calls.
- Deterministic guards stay authoritative: Risk Engine approval is required
  before any planned entry reaches the execution port.

## 4. AI Auditor (owner-triggered only)

- Runs only on owner request; reads the journal, never the live loop.
- Produces findings + skill/prompt change proposals with explicit versions.
- Skill and prompt versioning with rollback; changes become active only through
  an explicit owner-approved transition.
- No execution access, no order path, no credentials; cannot change hard
  financial limits (those live in `src/config/risk.mjs` and require a human edit).

## 5. Economics of AI usage

- Stateless calls: no chat history accumulation, no multi-turn context.
- Compact context: pre-digested numeric snapshot, not raw dumps.
- No MCP tool dumps, no tool schemas in the prompt.
- Hard caps: calls per hour, per-decision timeout, per-decision token ceiling.
- Model outage: running plans continue deterministically; no new decisions are
  invented, no fallback model silently substitutes.
- Per-decision measurement: tokens in/out, duration and model id journaled with
  every decision.

## 6. Safety envelope

- Environment: Bybit Demo only. LIVE remains forbidden.
- Capital: 300 USDT isolated virtual capital, enforced locally regardless of the
  demo account balance.
- Margin: LONG/SHORT isolated margin.
- Protective orders: exchange-side SL/TP mandatory before a position is treated
  as open.
- No silent mainnet fallback on a Demo API error: an environment/credential
  failure halts the loop.
- Kill switch, daily loss limit, drawdown limit, max positions and per-symbol
  exposure stay in `src/config/risk.mjs` and the Risk Engine.

## 7. Component map

Legend: **reuse** = as-is, **extend** = keep and grow, **missing** = build in
Stages B–D.

| Target element | Existing component | Status |
|---|---|---|
| Public market data REST (tickers, klines, orderbook, instruments) | `src/adapters/bybit/rest-client.mjs`, `rest-market-data-adapter.mjs`, `src/market/*` | reuse |
| Public market data WS + cache | `src/adapters/bybit/websocket-client.mjs`, `src/market-data/market-data-service.mjs` | reuse |
| M1–H4 candles | `CANDLE_INTERVALS` in `src/market/market-snapshot.mjs`, `src/normalizers/bybit-kline.mjs` | reuse |
| Orderbook context | `src/domain/orderbook-snapshot.mjs`, `src/normalizers/bybit-orderbook.mjs` | reuse |
| Funding / open-interest context | public ticker inventory (funding/OI fields not yet normalized into context) | extend |
| TOP-10 dynamic universe selection | `src/market/top-universe.mjs` ranks public USDT ticker turnover and loads all requested TFs atomically | built (PAPER) |
| Continuous loop / scheduler | `scripts/paper_engine_loop.mjs` + `src/ai/trading-engine.mjs` bounded PAPER protection loop | built (PAPER; Trader disabled in operator command) |
| Risk Engine + kill switch | `src/risk/risk-engine.mjs`, `kill-switch.mjs`, `src/config/risk.mjs` | reuse |
| PAPER session, fills, fees, persistence | `src/session/paper-session*.mjs`, `src/execution/paper-execution-adapter.mjs`, `src/state/*` | reuse |
| Execution port + guards | `src/execution/execution-adapter.mjs` (capability allowlist) | extend |
| Exchange execution (Demo) | `src/execution/testnet-execution-adapter.mjs`, `src/testnet/*` | extend |
| Journal | `src/state/journal.mjs` (append-only JSONL, closed event allowlist) | extend |
| Restart recovery | `src/recovery/journal-replay.mjs`, `startup-reconciler.mjs`, `src/session/recovery-session.mjs` | reuse |
| Reconciliation / idempotency | `src/reconciliation/*` | reuse |
| AI transport (subscription, no API key) | `src/providers/codex/codex-cli-transport.mjs` | reuse |
| AI provider swap via config | `src/config/codex.mjs`, `src/ai/core-ai-composition.mjs`, `src/ai/operation-profiles.mjs` | extend |
| Trader decision contract (8 actions + plan) | `src/ai/trader-contract.mjs`, `src/ai/trade-plan.mjs` (built in B1) | extend |
| AI→session bridge admission pattern | `src/ai/paper-decision-sink.mjs` + `src/session/paper-session-identity*.mjs` | extend |
| SL/TP management | `paper-execution-adapter.mjs` stop/target handling, `modifyPositionProtection` | reuse |
| Trailing stop | `src/telegram/trailing.mjs` (pure, not engine-wired) | extend |
| Breakeven move | none in `src/` | missing |
| Partial close / reduce-only | none in `src/` | missing |
| Skill runtime (bounded, fail-closed) | `src/ai/skills/runtime.mjs`, `skills/trading.*/1.0.0/*` | extend |
| Skill/prompt versioning with rollback | `src/ai/skills/package-store.mjs`, `src/ai/coordination/release-state.mjs`, `generation-guard.mjs` | extend |
| Auditor (journal review, owner-triggered) | none; journal + skill runtime are the inputs | missing |
| Per-decision token/cost metering | `turn.completed` usage surfaced by the Codex transport, journaled by `src/ai/trader-decision-service.mjs` (built in B1) | extend |
| LIVE gate (must stay closed) | `src/safety/live-gate.mjs`, `src/config/live.mjs`, `TRADING_MODE.LIVE` | reuse |

## 8. Bybit Demo gaps (Stage C input, nothing implemented here)

Verified against the tree at `2276cca`:

1. No demo host. `src/testnet/endpoints.mjs` exports only
   `api-testnet.bybit.com`; `assertTestnetRestBaseUrl` and
   `checkTestnetMode` refuse every other host (`PRODUCTION_URL_REFUSED`).
   `src/adapters/bybit/endpoints.mjs` knows only MAINNET and TESTNET.
2. No demo trading mode. `TRADING_MODE` is BACKTEST/PAPER/TESTNET/TESTNET_ONCE/
   LIVE; config validation and tests assume exactly those.
3. No demo credential pair. Only `BYBIT_TESTNET_API_KEY/SECRET` exist
   (`src/config/testnet.mjs`, `src/safety/credential-separation.mjs`); a demo
   pair must be added without reintroducing any production fallback.
4. Private stream is testnet-pinned: `resolveTestnetPrivateWsUrl` returns the
   testnet host only. The demo private-stream endpoint must be confirmed against
   Bybit documentation before it is added — not guessed.
5. Execution adapter refuses non-testnet clients (`createTestnetExecutionAdapter`
   checks `client.testnet === true` and the exact host) and withholds
   `setTradingStop`, `amendOrder`, `cancelOrder`, `setLeverage`,
   `setMarginMode` (`FORBIDDEN_EXCHANGE_OPERATIONS`). The Demo target needs
   protective-stop updates, reduce orders and isolated-margin setup, so that
   capability list must be extended *for Demo explicitly and with tests*, never
   by relaxing the testnet guard.
6. `closePosition` and `modifyPositionProtection` in the testnet adapter fail
   closed by design; both must be armed for Demo (exit management is required).
7. No partial-close path exists anywhere (no `reduceOnly` code).
8. Journal event allowlist has no AI-decision or demo events; unknown
   `eventType` is refused, so new event types must be added deliberately.

## 9. Council artifacts

Existing Council material (skill packages under `skills/`, `docs/architecture/`,
SOUL/prompt assets kept outside this repo) may be mined for reusable trading
skills — prompts, risk heuristics, guard/monitor checklists — but only after a
relevance check. Nothing is adopted wholesale, and no Council runtime
(control store, generation guard, release rehearsal) is required by the new
design; those modules are used, if at all, as the versioning substrate for
Auditor-proposed skill changes.

## 10. Branch and stage plan

- `tradingbot/ai-trader-v3` is the development branch for Stages B–D.
- Stage B: Trader decision contract + continuous engine loop.
- Stage C: Bybit Demo execution (environment, credentials, adapter capability
  extension, exchange-side SL/TP).
- Stage D: Auditor (owner-triggered journal review, skill versioning/rollback).
- PR #7 (`Codex provider + AI→PAPER sink`) stays a draft PR and is the source of
  the AI transport and admission pattern; it is not merged without owner
  permission.

## 11. Stage B1 record (implemented 2026-12-01, PAPER/mock only)

Built on `tradingbot/ai-trader-v3`; no scheduler, no order path, no live
inference. Everything below is exercised only against mock providers and offline
fixtures.

| Element | Module | What it owns |
|---|---|---|
| Decision contract | `src/ai/trader-contract.mjs` | 8 actions, closed field set, per-action requirements, price geometry, condition vocabulary, versioned pin, strict parse, stamped finalization |
| Trade-plan evaluators | `src/ai/trade-plan.mjs` | fee-aware break-even, trailing, partial close, time stop, invalidation/re-evaluation conditions — all pure |
| Indicator summaries | `src/ai/indicators.mjs` | EMA/RSI/ATR/series summary (null, never a default, when history is short) |
| Compact context | `src/ai/trader-context.mjs` | ranked TOP-N, per-timeframe summary, instrument precision, byte cap with a deterministic reduction ladder, content-addressed `snapshot_id` |
| Prompt assembly | `src/ai/trader-prompt.mjs` | role + bounded Skills in the system message; snapshot + position state in the user payload; no history |
| Provider seam + telemetry | `src/ai/trader-decision-service.mjs` | one call path, strict parse → contract → snapshot **and symbol** binding, per-decision cost record, context/prompt byte budgets, Trader-layer rolling-hour call budget; `createTraderDecisionServiceFromConfig` wires `AI_TRADER_*` into it |
| Config | `src/config/codex.mjs` (`loadTraderProviderConfig`) | `AI_TRADER_*`, disabled by default, model pinned to the reviewed catalog |
| Journal | `src/state/journal.mjs` | allowlist extended with `AI_DECISION_CALL`, `AI_DECISION_ACCEPTED`, `AI_DECISION_REJECTED`, `TRADE_PLAN_ACTION`, `TRADE_PLAN_REEVALUATE` |

Decisions taken where this document left room, and why:

1. **The Trader proposes prices; the engine still decides.** §3 says the model
   "never sizes a position and never prices an order", while the Stage B card
   requires entry/stop/target/leverage/size-request. Resolution: those fields are
   *requests* — validated for internal geometry and sanity bounds here, and still
   subject to Risk Engine approval, instrument-precision rounding and execution
   checks later. There is no `quantity` field and no order id anywhere in the
   contract, so the model cannot state a size. This is a deliberate, recorded
   reading of §3, not a relaxation of it.
2. **Plan triggers are expressed in R, not percent.** Break-even, trailing
   activation and partial-close triggers are multiples of the trade's own initial
   risk (`|entry − initial SL|`). R is scale-free across instruments, computable
   from data the engine already has, and cannot drift when price changes.
   Fee-aware break-even is exact and analytic rather than iterative:
   `P = entry·(1+fee_in)/(1−fee_out)` for a long, mirrored for a short.
3. **Conditions reference only indicators the context actually carries**
   (`RSI_14`, `ATR_PCT`, `EMA_TREND`). ADX was dropped from the vocabulary
   because no existing data path computes it; a condition that can never be
   evaluated is worse than an absent one.
4. **A trade plan belongs to an entry only.** A non-entry action must not carry a
   `trade_plan`: the running plan stands until a new entry replaces it. This
   keeps "one lifecycle, one plan" true by construction.
5. **Telemetry cost keys are `cost.input` / `cost.output` with `unit: "tokens"`.**
   The journal's defensive redaction matches any key containing "token" and would
   replace measured token counts with `[REDACTED]`. The filter was left untouched
   (weakening it to accommodate a log field is not a trade worth making); the
   shape was chosen so the measurement survives it.
6. **`snapshot_id` is content-addressed plus timestamped**, and the model must
   echo it. A mismatch is refused (`SNAPSHOT_MISMATCH`), so a decision cannot be
   applied to market data it did not see — the binding §3 implies but does not
   spell out.
7. **Instrument precision travels in the context.** Not strictly §5's "numeric
   snapshot", but B2/C must round prices and sizes to `tick_size`/`qty_step`, and
   a model told the limits proposes fewer impossible orders.
8. **A decision must name a symbol the context actually carried.** `snapshot_id`
   binds the answer to a version of the data; the symbol binds it to a row of
   that data. Both are checked by the seam, and an out-of-context symbol is
   refused as `SYMBOL_NOT_IN_CONTEXT` with the cost record still written. Without
   it, a decision about an instrument that was never sent — no candles, no
   precision limits, no ranked universe entry, nothing the Risk Engine could
   price — would be accepted on the strength of a correctly echoed id. That is
   the same hole the `snapshot_id` binding exists to close.
9. **The advertised budgets are enforced in the seam, not merely parsed.**
   `AI_TRADER_MAX_CALLS_PER_HOUR` (default 6) is a rolling-hour window over actual
   attempts in `trader-decision-service`; a slot is reserved synchronously
   immediately before the call, so a locally refused attempt (over-budget
   context or prompt) costs nothing and two concurrent `decide()` calls cannot
   both pass the check. The transport keeps its own 30/hour window underneath,
   so the effective ceiling is the smaller of the two.
   `AI_TRADER_CONTEXT_MAX_BYTES` is held the same way (`CONTEXT_TOO_LARGE`
   before a prompt is built) instead of trusting the caller to have used the
   context builder's own cap. `createTraderDecisionServiceFromConfig` is the
   entry point that carries a loaded config into the seam, so a setting cannot
   be documented and then ignored.
10. **The reduction ladder sheds detail before coverage.** The context builder
    walks symbol count in the OUTER loop and the detail ladder (extra fields →
    extra timeframes → instrument limits → `ema`/`trend`) inside it, so a
    tightening cap strips per-symbol fields before it drops an instrument from
    the ranked universe: an instrument missing from the context cannot be
    decided on at all, a coarser summary of one can. Measured on the repository
    fixture (10 ranked symbols, 4 timeframes): 16 KB = 10 × 4 full detail;
    8 KB = 10 symbols on 60/240 without limits or volume; 2 KB is where the
    symbol count starts to fall (9); 1 KB = 3. A test pins this order.
11. **A locally refused attempt is costed as `spent: false`.** The telemetry
    record carries `cost.spent` so a refusal that never reached the provider
    (over-budget context/prompt, budget exhausted) cannot look like a call that
    was paid for. Refusals write both `AI_DECISION_CALL` and
    `AI_DECISION_REJECTED`; only a contract-valid, context-bound answer writes
    `AI_DECISION_ACCEPTED`.

## 12. Stage B2 record (PAPER-only)

The deterministic engine is now `src/ai/trading-engine.mjs`. It replays plan
state and entry identities from the append-only journal before cycles begin,
records a mechanical action as complete only after the PAPER session confirms
it, routes
entries exclusively through `PaperSession.submit()` (and therefore the Risk
Engine), performs reduce-only partial closes, and keeps protection running when
the provider is unavailable. A stale or incomplete ranked snapshot rejects the
whole cycle before either protection actions or entries.

The public TOP-N collector fetches M1–H4 candles without credentials. Its
snapshot adapter normalizes optional public `fundingRate`, `openInterestValue`
and turnover into the compact context; unavailable fields stay `null` rather
than inventing values or crashing a cycle.

`src/ai/engine-budget.mjs` folds `AI_DECISION_CALL` journal records at restart.
Only `cost.spent: true` records consume hourly/daily call or daily cost limits;
locally refused estimated records remain auditable but spend zero. The engine
writes a local refusal record before calling a provider when its durable ceiling
is exhausted.

`scripts/paper_engine_loop.mjs` runs the same `engine.run()` path tested by the
suite: durable hourly/daily/cost caps and configured exponential backoff are
applied by the operator command, and the file kill switch is checked both at
cycle start and immediately before admission. It remains Trader-disabled by
default. An operator may
inject a JSON outcome sequence with `PAPER_ENGINE_SCRIPTED_TRADER_FILE` for an
offline PAPER scenario; this is not a model transport and never reads model or
exchange credentials. The injected seam is also used by tests to model outages.

The acceptance suite includes `test/paper-engine-crash.test.mjs`, which starts a
real child Node process with a persisted `PaperSession`, waits for an admitted
PAPER position, then terminates it with `SIGKILL` (no graceful shutdown). A new
process restores the same state and journal, immediately refreshes fee-aware
protection, preserves the entry-dedupe key, reconstructs the spent AI budget,
and honors an on-disk kill-switch file. This is intentionally distinct from the
in-process engine recovery test: it verifies the process boundary and durable
files without network, exchange credentials, or model inference.

Remaining for Stage C/D: Demo execution capability and exchange-side protection,
real provider composition guarded by its existing configuration, and the
owner-triggered Auditor/skill lifecycle. No LIVE execution path is introduced.

## 13. Stage D record (journal-only, owner-triggered)

`src/ai/auditor/auditor.mjs` converts a JSONL journal into a deterministic,
compact aggregate before exactly one stateless injected transport call. The
aggregate carries outcomes, plan deviations, refusal reasons, kill-switch events
and AI metering; raw journal records and chat history never enter the prompt.
Unreadable journals, corrupt middle records and corrupted tails fail closed.

Reports and immutable `{id, version, parentVersion, target, contentRef,
rationale}` proposals go only into a separate `proposals/audits/` directory;
the journal and engine state are never writable by Auditor code. Static guards
pin the absence of execution/session/risk/demo/live imports and exchange
credential environment reads. Credential-shaped report values are redacted.

Operators run `node scripts/audit_run.mjs JOURNAL --proposals-dir DIR
--stub-response RESPONSE.json` for hermetic review, inspect the result, and use
`node scripts/audit_apply.mjs PROPOSAL_ID --confirm --proposals-dir DIR
--control-dir CONTROL --descriptor RELEASE.json --transition-id UUID` to begin
the existing owner-controlled release barrier. Roll back with `node
scripts/audit_rollback.mjs VERSION --control-dir CONTROL --descriptor
PREVIOUS_RELEASE.json --transition-id UUID`. These commands delegate to the
existing release-state/generation-fencing path; audit runs never auto-apply.

Known gap by design: no production transport composition and no live-loop
integration are introduced in this stage. The Auditor cannot alter
`src/config/risk.mjs`, credentials, or any order path.

