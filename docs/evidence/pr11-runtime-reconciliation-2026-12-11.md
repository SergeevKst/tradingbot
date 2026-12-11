# PR #11 runtime reconciliation — 2026-12-11

This versioned record supplements earlier PR #11 evidence. It preserves the
existing runtime artifacts and does not claim an acceptance step that did not
occur.

## Verified code and artifacts

- Reviewed branch head before this record: `59de1dffbc678f6330f8d0492e34eb22c73e5441`.
- `pnpm run test` completed successfully: 1,246 passed, 0 failed, 1 skipped
  (1,247 total), duration 37.216 seconds.
- `docs/evidence/pr11-59de1df.bundle` was created from that head only, verified
  with `git bundle verify`, and has SHA-256
  `dab2c7382a4b0024d138c52b1558f00762b0f8d5c30324063fa18969f76b057a`.
- The prior provenance inputs remain unmodified:
  - `.runtime/t_91300f4a/restart-recovery-evidence-2026-12-08.md`:
    `f80ae7eea2c1cdada92de43e9330d880d940e92ef47c9269f5b9d76791ae7997`.
  - `.runtime/t_7400ecdf/demo-smoke-success-20261208T075603Z.jsonl`:
    `5b1ace46f09249b8fb880b961870dd1ea0998b4b3005e4e2c49666bb203d367d`.

## Current DEMO safety reconciliation

At `2026-12-11T03:41Z`, authenticated read-only reconciliation of the only
permitted endpoint `https://api-demo.bybit.com` reported zero open positions
and zero working orders. The durable control state was `paused=true` and
`killArmed=false`.

A pre-existing `launchd` service, `com.tradingbot.demo-loop`, was discovered
with `KeepAlive=true` while the loop was paused. Its retained logs showed a
watchdog repeatedly terminating and restarting paused children. To prevent
unattended process churn and to comply with the no-autonomous-overnight scope,
the service was booted out without modifying its plist. A subsequent process
check found no Demo supervisor or child, and a second authenticated
reconciliation again reported the account flat. No order, control unpause,
TLS bypass, or retry-on-unknown-state action occurred in this record.

## Remaining acceptance blockers

- The required real open-position crash/recovery sequence is not claimed here.
  The available one-shot helper injects an already-approved risk result, so it
  cannot be used as evidence that the normal admission/risk gates allowed an
  entry. No replacement controlled entry procedure that preserves those gates
  has been established in this run.
- The isolated DEMO Telegram process cannot be exercised: its required
  `DEMO_TELEGRAM_BOT_TOKEN` is absent. No credential was requested, printed,
  or substituted.
- Therefore neither the runtime Telegram AI-unavailable/recovery path nor the
  combined open-position forced-child-termination/recovery acceptance is
  passed. These remain BLOCKED rather than inferred from simulations.
