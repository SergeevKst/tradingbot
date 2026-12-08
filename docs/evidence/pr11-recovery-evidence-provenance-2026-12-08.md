# PR #11 recovery evidence provenance

Original preserved runtime artifact (ignored; never overwritten):

- `.runtime/t_91300f4a/restart-recovery-evidence-2026-12-08.md`
- SHA-256: `f80ae7eea2c1cdada92de43e9330d880d940e92ef47c9269f5b9d76791ae7997`

The original artifact was not tracked by Git (`git ls-files .runtime` returned zero files), so it cannot be reconciled to a repository blob hash. Any prior different SHA therefore refers to a different serialization/copy rather than this local preserved file. This versioned provenance record retains that artifact and its exact local digest instead of replacing it.

## Controlled Demo adapter evidence

At `2026-12-08T04:56Z` the current Demo endpoint completed a real, minimal BTCUSDT sequence after an authenticated flat-account preflight:

1. Entry order `2a3b24fd-52bf-4134-a934-76831e5349b6` filled at `47249.7`.
2. Exchange readback confirmed SL `46777.2` and TP `47722.2`; a second readback confirmed SL `46824.0` and TP `47674.5`.
3. Reduce-only fill `ce7a52c8-22d2-4155-af05-555627ee1978` confirmed `0.001` at `47258.3`.
4. Close fill `d0e877a6-ecac-44ef-857a-c8219fe03eab` confirmed `0.001` at `47233.1`.
5. Final account-wide reconciliation returned zero open positions and zero working orders.

Runtime journal: `.runtime/t_7400ecdf/demo-smoke-success-20261208T075603Z.jsonl` (SHA-256 `5b1ace46f09249b8fb880b961870dd1ea0998b4b3005e4e2c49666bb203d367d`; ignored runtime artifact).

This proves the exchange entry/protection/reduce/flat path. It does not claim the required open-position forced-child-termination/recovery sequence or Telegram runtime acceptance; those remain blocked pending deployment of the new PR head and independent review.
