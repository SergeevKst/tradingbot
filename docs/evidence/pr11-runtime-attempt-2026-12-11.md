# PR #11 runtime acceptance attempt — 2026-12-11

This is a versioned record. It does not replace the preserved source artifacts
or claim an acceptance step that did not occur.

## Code and automated verification

- PR branch head: `cd3c3f9dda85e1e35c5fd2dd99d11e2afd85505d`
  (`fix(demo): recover protected positions on startup`).
- `pnpm run test` completed on this head: 1,246 passed, 0 failed, 1 skipped
  (1,247 total), duration 44.71 seconds.
- The runtime test log was preserved at
  `.runtime/t_7400ecdf/evidence-2026-12-11/pnpm-test-cd3c3f9.log` with
  SHA-256 `30f3f9bd2a290c9c060df7aa9e9bc732dddba2b9c18c7599432b0a75c9116ebc`.
- A self-contained Git bundle was created and verified with `git bundle verify`:
  `.runtime/t_7400ecdf/evidence-2026-12-11/pr11-cd3c3f9.bundle`, SHA-256
  `174e728f909c07bc976e9601addcea5c3a363c2fd4be5b573e59e80cb7ae4b8c`.
  It contains `cd3c3f9dda85e1e35c5fd2dd99d11e2afd85505d` and complete history.

## Runtime preflight and result

At `2026-12-11T03:33:00.935Z`, `pnpm run ops:status` reported the prior
Demo loop heartbeat as `STALE`; controls were `paused=true` and
`killArmed=false`. The process inventory contained no current Demo supervisor
or loop child. This prevented overlap with an existing executor.

After the required automated verification, the explicitly authorized minimal
DEMO entry/recovery sequence was attempted. Before an authenticated account
read or any order submission, the Bybit Demo server-time request failed:

- error class: `NetworkError`
- redacted message: `Bybit Demo request failed on /v5/market/time`
- exchange retCode, retMsg, and HTTP status: absent

The redacted probe source is preserved at
`.runtime/t_7400ecdf/demo-auth-probe.mjs`, SHA-256
`f16eace5abfa8ca9fe80e2025e3751ff27aae00b7ed00bc5dce499d23fa1d492`.
No position, order, retry, TLS bypass, control-state change, or forced child
termination was performed after this failure. Since exchange state could not
be authenticated, the remaining real open-position acceptance is BLOCKED.

## Telegram acceptance

The isolated non-LLM DEMO Telegram process was also unavailable because
`DEMO_TELEGRAM_BOT_TOKEN` was absent. Its recorded startup failure is preserved
at `.runtime/t_7400ecdf/telegram-runtime.log` (SHA-256
`6af605d852d04b56a0395611152c5e3ee7ac4e1f73ff87bc0d3da333cccb44fa`).
No token has been requested, printed, or substituted, and no Telegram command
was claimed as delivered. Consequently the required runtime Telegram check
while AI is unavailable/recovered is BLOCKED.

## SHA-256 provenance

The original artifact remains preserved and unmodified at
`.runtime/t_91300f4a/restart-recovery-evidence-2026-12-08.md`, SHA-256
`f80ae7eea2c1cdada92de43e9330d880d940e92ef47c9269f5b9d76791ae7997`.
The prior successful real Demo adapter journal is also unchanged at
`.runtime/t_7400ecdf/demo-smoke-success-20261208T075603Z.jsonl`, SHA-256
`5b1ace46f09249b8fb880b961870dd1ea0998b4b3005e4e2c49666bb203d367d`.
The discrepancy is recorded in the earlier versioned provenance document;
these observations reproduce its digest rather than overwrite either input.
