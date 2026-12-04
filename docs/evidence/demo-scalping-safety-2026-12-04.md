# Demo scalping safety correction report

## Scope and safety

This change is prepared only for the Bybit Demo loop. It neither starts a loop nor
removes `OPS_PAUSE`; autonomous trading remains paused pending independent review.
The 300 USDT capital, 100-request daily ceiling, and existing risk admission are
unchanged.

## Skill inventory and root cause

Current existing packages were inventoried under `skills/`: `trading.analyze`,
`trading.guard`, `trading.monitor`, `trading.scout`, `trading.stopcheck`, and
`trading.reflect`, all at 1.0.0. The applicable Trader advisory packages are
`trading.analyze`, `trading.guard`, and `trading.monitor`; their package IDs and
versions are verified before they are included in each normal Codex Trader
construction. The other packages use incompatible proposal/reflection contracts
and are not duplicated or silently repurposed.

The overnight audit (`.runtime/audit-overnight-demo-2026-12-03_04.md`, rows 17-78)
found that all 31 accepted requests had no `## Skill` section: `createDemoTrader`
constructed the decision service without `skills`. The fixed call loads those
existing package instructions and passes them to `createTraderDecisionService`.
The service journals the assembled request as `metadata.artifact.request`; it is
already secret-filtered by `buildTraderPrompt`. `test/trader-skills.test.mjs`
checks the assembled request contains all three IDs and no credential-shaped text.
No genuine provider call was made for this report.

## Strategy and data contract

The request context now has a compact decision-time data contract: eight timestamped
OHLCV candles for each available entry timeframe (M1/M3/M5), observable rolling
support/resistance and structure labels with the two confirming swing highs/lows
when the retained context level permits. `HIGHER_HIGHS_HIGHER_LOWS` and
`LOWER_HIGHS_LOWER_LOWS` are emitted only when those ordered extrema sequences
exist; otherwise the structure is `UNKNOWN`, never an EMA-direction inference.
plus volatility summaries, spread, turnover/volume liquidity and explicit nulls.
M15/H1/H4 remain context summaries. The production gate evaluates entry setups
in deterministic M1 → M3 → M5 order and never treats an M15/H1/H4-only pattern
as an entry; it does not require slower-timeframe agreement. The selected setup,
entry timeframe, trigger, support/resistance and invalidation are carried in the
actual assembled Trader request as bounded `entry_setup` evidence. The gate only
admits observable potential continuation/breakout or pullback/level-bounce/retest states; neutral range data
without a boundary reaction fails closed instead of inventing a side. Every setup
still requires the Trader to state trigger, invalidation and post-cost outcome;
it is never a forced entry.

The real Demo request now also carries a bounded `cost_model`. It is `CONFIGURED`
only when `PAPER_TAKER_FEE_RATE`, `PAPER_EXIT_FEE_RATE`, and the explicitly
operator-supplied `PAPER_SLIPPAGE_BPS` are all present; it serializes both fee
rates, slippage in bps, and the configuration source. Existing synthetic simulator
fee defaults remain available to the legacy paper simulator but are never relabelled
as Demo decision assumptions. With absent, partial, malformed, or otherwise invalid
cost configuration the request marks the model `UNAVAILABLE`, and deterministic
entry admission refuses `ENTER_LONG` and `ENTER_SHORT` with
`COST_MODEL_UNAVAILABLE`; position-protection actions remain available. This is an
assumption contract, not a claim of live fills or actual exchange fees. The Demo
execution fee model uses the same configured fee rates; no cap, capital, or risk
limit moved.

## Independent historical evaluation and limitations

In addition to the 31-record overnight diagnostic, `scripts/scalping_historical_eval.mjs` performs an offline, reproducible held-out evaluation against the committed raw Bybit V5 public linear BTCUSDT 15-minute response at `data/backtest/btcusdt-bybit-linear-2024-01-01-15m.json`. The input was requested for 2024-01-01T00:00:00Z..2024-01-11T00:00:00Z; the raw response is retained verbatim. The first 640 of 961 bars are chronologically separated and excluded from results; the final 321 bars are evaluated with static, non-fitted observable rules.

At every decision index the script supplies only `candles.slice(0,index)` to the prefilter; the current and later bars are outcome-only. Because the committed independent fixture is M15-only, the script explicitly labels its M15 detection as an offline historical diagnostic; production admission remains limited to M1/M3/M5. It assumes 0.1% fee per side, 1 bps spread, 1 bps slippage and a four-bar (one-hour) horizon. Reproduce with `node scripts/scalping_historical_eval.mjs`; its checked-in result is `docs/evidence/scalping-historical-evaluation-2024-01.json`: 80 candidates, 24 positive after assumed costs, and mean net return -0.0025887637560804105. This is explicitly not a profitability claim: OHLCV cannot reconstruct intrabar fill order, queues, changing spreads, funding, liquidation or live execution.

The 31 accepted overnight records remain a separate diagnostic: all were NO_TRADE and contain no direction, entry, stop, target or notional, so they cannot yield executable net PnL. The audit's future 5/15/30-minute bars were not used to reconstruct input. Fees in that audit were 0.1% entry/exit, but future spread, fill path, tick/L2 and slippage remain unavailable.

## Safety/accounting fixes

* `OPS_PAUSE` now suppresses the formerly reachable service request after a
  deterministic `PARTIAL_CLOSE`, including the path used when a scan is incomplete;
  deterministic reduction, monitoring, reconciliation and protection continue.
* Cost admission now receives the exact assembled request estimate plus a 1,024
  token output reservation before provider invocation. A request that would cross
  the existing estimated-token cap is refused.
* Replay and in-memory state expose `estimatedDailyCost` and `actualDailyCost` in
  addition to the legacy `dailyCost` estimate alias. Actual is provider telemetry
  where supplied; legacy records fall back to their historical accounting fields.
  This is token telemetry, not USD billing.

Codex token measurement: `buildTelemetryRecord` stores the exact serialized
`context_bytes` and `prompt_bytes`, a reproducible input estimate
`ceil(UTF-8 prompt bytes / 4)`, and provider-reported `actual_input` /
`actual_output` when the CLI emits `turn.completed.usage`. The admission estimate
is that exact assembled input estimate plus the existing 1,024-token output
reservation. Therefore no exact pre-execution consumption number exists: opaque
CLI/harness context, tokenizer behavior, cache accounting, and generated output
are only known after execution. The current estimated budget is an admission
envelope, not a guarantee or cap on actual Codex tokens. Reproducible fixture
measurement (TOP-10, all three reviewed skills, default 16 KiB context cap) is
9,851 context bytes, 19,007 assembled prompt bytes, 4,752 estimated input tokens
and a 1,024-token output reservation: 5,776 estimated admission tokens. This is
not a provider-token measurement. The audit measured 30,230 estimated versus
377,424 actual/context telemetry on Dec-03 and 14,935 versus 180,118 on Dec-04.
No budget was increased, and no genuine provider call was made while paused.

## Verification

Targeted tests executed successfully:

`node --test test/engine-budget.test.mjs test/demo-ops-engine.test.mjs test/market-gate.test.mjs test/trader-context.test.mjs test/trader-skills.test.mjs test/trader-prompt.test.mjs test/trader-decision-service.test.mjs test/paper-config.test.mjs test/demo-controlled-verdict.test.mjs`

Result: 93 passed, 0 failed. This includes paused PARTIAL_CLOSE and REEVALUATE normal/scan-failure regressions, next-estimate cap, actual-vs-estimated counters, assembled skill-request evidence, bounded OHLCV context, every named setup, M1 admission with M15 context, M15-only refusal, unavailable-entry-data refusal, configured/unavailable Demo cost-contract payload checks, explicit-only fee/slippage configuration, and deterministic refusal of a valid-looking entry before risk submission when the cost model is unavailable.

`node scripts/scalping_historical_eval.mjs` regenerated the checked-in held-out evaluation artifact above. A prior broad test run exposed pre-existing unrelated Telegram prompt parsing failures (`telegram-guard`, `telegram-ideas`, `telegram-monitor`) and is not represented as a passing full suite.
