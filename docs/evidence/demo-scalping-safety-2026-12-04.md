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

The Trader prompt now defines selective M1/M3/M5 entry setups: continuation,
pullback, breakout, breakout-retest, level-bounce and range. M15/H1/H4 are context,
not an all-timeframe agreement requirement. Each entry must name observable
trigger/level, invalidation, and a target exceeding stated costs. Missing candles,
levels, volume, liquidity, spread or fee/slippage assumptions must be marked
unavailable and result in NO_TRADE when post-cost geometry cannot be defended.
The existing context continues to include only observed summary fields; raw candles
and future data are not fabricated.

The 31 overnight NO_TRADE decisions remain diagnostic evidence, not a profitability
claim. The audit's historical Bybit 1m retrieval used decision-time prompts only
and segregated post-decision 5/15/30m bars. It documents no tick/L2/fill data and
therefore no valid net-PnL calculation. No additional independent replay is claimed
in this change because no reproducible held-out source with fee/spread/slippage was
present in the checked-out repository.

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
