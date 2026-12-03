
## 13. Stage D record (implemented 2026-12-01, journal-only)

The owner-triggered Auditor lives in `src/ai/auditor/auditor.mjs` and is invoked
through `scripts/audit_run.mjs`. It reads an append-only JSONL journal into a
deterministic compact snapshot (outcomes, plan deviations, refusal reasons,
kill-switch events and AI token/duration/model metering), then makes one
stateless injected transport call. It never loads credentials, starts an
execution/session/risk module, or writes the journal. Missing files, corrupt
middle records and truncated tails are refused rather than guessed over.

Findings and immutable proposal records are written only under an explicitly
separate `proposals/audits/` directory. Reports defensively redact
credential-shaped values. A proposal has `{id, version, parentVersion, target,
contentRef, rationale}`; creating one never changes the active control record.

Operator runbook:

    node scripts/audit_run.mjs /absolute/engine/journal.jsonl --proposals-dir /absolute/proposals/audits --stub-response /absolute/hermetic-response.json
    # inspect the report and proposal JSON files under proposals/audits/
    node scripts/audit_apply.mjs PROPOSAL_ID --confirm --proposals-dir /absolute/proposals/audits --control-dir /absolute/ai-control --descriptor /absolute/release.json --transition-id UUID
    # complete the normal reviewed ai_release barrier (prepare/register/arm/activate)
    node scripts/audit_rollback.mjs VERSION --control-dir /absolute/ai-control --descriptor /absolute/previous-release.json --transition-id UUID

`audit_apply` and `audit_rollback` are deliberate owner commands only: they
delegate to `scripts/ai_release.mjs`, and therefore retain the existing
`release-state` and generation-fencing transition rules. They do not copy
control files or overwrite package-store objects. The `--stub-response` option
is hermetic-test wiring; a production reviewed transport composition remains a
known integration gap. The Auditor is intentionally not connected to the live
loop, cannot alter `src/config/risk.mjs`, and cannot place, amend or cancel an
order by design.
