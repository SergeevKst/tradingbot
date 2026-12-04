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

The request context now has a compact decision-time data contract: two timestamped
OHLCV candles for each available entry timeframe (M1/M3/M5), observable rolling
support/resistance and structure labels when the retained context level permits,
plus volatility summaries, spread, turnover/volume liquidity and explicit nulls.
M15/H1/H4 remain context summaries. The gate only admits observable potential
continuation/breakout or pullback/level-bounce/retest states; neutral range data
without a boundary reaction fails closed instead of inventing a side. Every setup
still requires the Trader to state trigger, invalidation and post-cost outcome;
it is never a forced entry.

## Historical diagnostic evaluation and limitations

The independent, read-only audit is the reproducible chronological evaluation in
this checkout. It used Bybit public linear 1-minute klines after each of all 31
accepted overnight decisions, with decision-time prompts segregated from 5/15/30m
outcome bars (`.runtime/audit-overnight-demo-2026-12-03_04.md`, sources and
method at lines 9-15, rows 17-55). This is chronological: no future candle was
available to the decision reconstruction. Provenance is the durable Demo journal
and public Bybit REST; the audit found non-empty data for 31/31 requests.

The evaluation is diagnostic only: all 31 decisions were NO_TRADE and contain no
direction, entry, stop, target or notional. Fees are known only as configured
0.1% entry and exit; decision-time spread is recorded but future spread, fill
path, tick/L2 and slippage are unavailable. Consequently the result is 31/31
NO_TRADE records with descriptive 5/15/30m movement, no executable net-PnL and
no profitability claim. A distinct held-out trade replay cannot be manufactured
from those records; it remains an explicit unverified item pending archived
historical candles and a fixed fill model.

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

Codex overhead limitation: the request estimate cannot include opaque CLI/harness
context. The audit measured 30,230 estimate tokens versus 377,424 actual/context
telemetry on Dec-03 and 14,935 versus 180,118 on Dec-04. The fix prevents cap
overshoot in the estimate ledger; it cannot guarantee provider-billed-token or USD
containment without provider usage/invoice telemetry. Prompt skills improve
competence but add prompt bytes; no genuine-call latency measurement was performed
while paused.

## Verification

Targeted tests executed successfully:

`node --test test/engine-budget.test.mjs test/demo-ops-engine.test.mjs test/trader-skills.test.mjs test/trader-prompt.test.mjs test/trader-decision-service.test.mjs`

Result: 47 passed, 0 failed. This includes the pause/PARTIAL_CLOSE regression,
next-estimate cap regression, actual-vs-estimated replay counters, and assembled
skill-request evidence.

A prior broad test run exposed pre-existing unrelated Telegram prompt parsing
failures (`telegram-guard`, `telegram-ideas`, `telegram-monitor`) and is not
represented as a passing full suite.
