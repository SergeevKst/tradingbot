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
| Funding / open-interest context | only `src/telegram/sentiment.mjs` (Telegram helper, ticker-derived) | extend |
| TOP-10 dynamic universe selection | `src/market/instrument-info.mjs` + tickers; no ranking module | missing |
| Continuous loop / scheduler | `src/index.mjs` is one-shot; `scripts/paper_smoke_run.mjs` single pass | missing |
| Risk Engine + kill switch | `src/risk/risk-engine.mjs`, `kill-switch.mjs`, `src/config/risk.mjs` | reuse |
| PAPER session, fills, fees, persistence | `src/session/paper-session*.mjs`, `src/execution/paper-execution-adapter.mjs`, `src/state/*` | reuse |
| Execution port + guards | `src/execution/execution-adapter.mjs` (capability allowlist) | extend |
| Exchange execution (Demo) | `src/execution/testnet-execution-adapter.mjs`, `src/testnet/*` | extend |
| Journal | `src/state/journal.mjs` (append-only JSONL, closed event allowlist) | extend |
| Restart recovery | `src/recovery/journal-replay.mjs`, `startup-reconciler.mjs`, `src/session/recovery-session.mjs` | reuse |
| Reconciliation / idempotency | `src/reconciliation/*` | reuse |
| AI transport (subscription, no API key) | `src/providers/codex/codex-cli-transport.mjs` | reuse |
| AI provider swap via config | `src/config/codex.mjs`, `src/ai/core-ai-composition.mjs`, `src/ai/operation-profiles.mjs` | extend |
| Trader decision contract (8 actions + plan) | `src/ai/interface.mjs` yields `AIAnalysis` (bias/confidence/evidence) | extend |
| AI→session bridge admission pattern | `src/ai/paper-decision-sink.mjs` + `src/session/paper-session-identity*.mjs` | extend |
| SL/TP management | `paper-execution-adapter.mjs` stop/target handling, `modifyPositionProtection` | reuse |
| Trailing stop | `src/telegram/trailing.mjs` (pure, not engine-wired) | extend |
| Breakeven move | none in `src/` | missing |
| Partial close / reduce-only | none in `src/` | missing |
| Skill runtime (bounded, fail-closed) | `src/ai/skills/runtime.mjs`, `skills/trading.*/1.0.0/*` | extend |
| Skill/prompt versioning with rollback | `src/ai/skills/package-store.mjs`, `src/ai/coordination/release-state.mjs`, `generation-guard.mjs` | extend |
| Auditor (journal review, owner-triggered) | none; journal + skill runtime are the inputs | missing |
| Per-decision token/cost metering | `turn.completed` usage surfaced by the Codex transport | extend |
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
