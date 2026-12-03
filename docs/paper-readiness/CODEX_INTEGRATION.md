# Codex model integration for AI PAPER trading

Status of this task: **adapter implemented and mock-tested; Codex connectivity
verified end-to-end; PAPER integration MOCK-READY; production AI dispatch still
disabled by default; zero exchange orders issued.**

This document records the verification evidence (P1), the implementation (P2),
and the residual risks a reviewer must weigh. Nothing here was inferred: every
claim below is backed by a command whose output is quoted.

---

## 1. Priority 1 — Codex access, verified

Environment at verification time: `codex-cli 0.163.0` (npm `@openai/codex`)
at `~/.nvm/versions/node/v22.23.2/bin/codex`, Node `v22.23.2`, macOS 15.4.1.
The desktop app reports `26.1013.40934`; an update to CLI `0.167.1` is available
but was **not** installed (a version change mid-task would invalidate the
evidence).

### 1.1 Non-interactive invocation: supported and documented

| Question | Answer | Evidence |
| --- | --- | --- |
| Non-interactive mode | **yes — `codex exec`** | `codex --help` lists `exec  Run Codex non-interactively [aliases: e]`; official docs: "Non-interactive mode … Use `codex exec` to run Codex in scripts and CI" (`learn.chatgpt.com/docs/non-interactive-mode`) |
| Prompt without argv limits | **yes** — prompt on stdin with the `-` sentinel | `codex exec --help`: "If not provided as an argument (or if `-` is used), instructions are read from stdin"; documented as "`codex exec -` when stdin is the prompt" |
| Structured output | **yes** — `--output-schema <file>` and `-o/--output-last-message <file>` | `codex exec --help`; docs section "Create structured outputs with a schema" |
| Machine-readable events | **yes** — `--json` emits JSONL (`thread.started`, `item.completed`, `turn.completed` with token usage) | observed live (below) and documented |
| Sandbox/approval control | **yes** — `--sandbox read-only` (the exec default), `--ephemeral`, `--skip-git-repo-check`, `--ignore-user-config`, `--ignore-rules` | `codex exec --help`; docs "Use `--ignore-user-config` when you need a run that doesn't load `$CODEX_HOME/config.toml`" |

### 1.2 Authentication: the owner's subscription, not an API key

```
$ codex login status
Logged in using ChatGPT
```

```
$ codex doctor            # redacted tail of the auth/connectivity section
✓ auth         auth is configured
    auth storage mode        File
    stored auth mode         chatgpt
    stored API key           false
    stored ChatGPT tokens    true
✓ websocket    connected (HTTP 101 Switching Protocols)
    auth mode                chatgpt
    endpoint                 wss://chatgpt.com/backend-api/<redacted>
✓ reachability reachability mode ChatGPT auth
    ChatGPT inference URL    https://chatgpt.com/backend-api/<redacted> reachable (HTTP 405)
```

So: ChatGPT-subscription auth, **no API key stored**, inference against the
ChatGPT backend (`chatgpt.com/backend-api`), not `api.openai.com`. No credential
was read, printed or copied; `~/.codex/auth.json` was never opened.

Official support for this automation shape: the docs' "Use ChatGPT-managed auth
in CI/CD (advanced)" section explicitly covers running `codex exec` as a ChatGPT
account (with subscription rate limits instead of API usage), and states
"`codex exec` reuses saved CLI authentication by default". This is an official
path, not an unsupported workaround.

### 1.3 Models available to this subscription

`codex debug models` (account-aware raw catalog) on this machine:

| slug | display name | visibility | notes |
| --- | --- | --- | --- |
| `gpt-6.1-sol` | GPT-6.1-Sol | list | "Latest workhorse model"; catalog note: "near-Astra performance at a lower cost" |
| `gpt-6-astra` | GPT-6-Astra | list | "Frontier intelligence for the most demanding work" — **Astra** |
| `gpt-6.1-terra` | GPT-6.1 Terra | list | |
| `gpt-6-sol` | GPT-6-Sol | list | previous workhorse |
| `gpt-reserve` | GPT-Reserve | hide | "Fast and affordable agentic coding model" |
| `gpt-6-luna` | GPT-6-Luna | list | "Fast and affordable model for easier tasks" |
| `gpt-5.6-sol` / `gpt-5.6-terra` / `gpt-5.6-luna` | — | list | older generation |
| `codex-auto-review` | Codex Auto Review | hide | approval reviewer, not a general model |

Caveat, stated plainly: the catalog differs between the owner's `CODEX_HOME` and
an empty one (an empty home also lists `gpt-5.5` and the `daybreak` variants), so
it is account/config aware but it is **not** an entitlement probe. Availability
was therefore proven by inference, not by the catalog alone: `gpt-6.1-sol`
answered a live prompt (§1.4). `gpt-6-astra` is listed and is the owner's CLI
default (`model = "gpt-6-astra"` in `~/.codex/config.toml`), but this task did
**not** spend a call on it — see the residual-risk section.

### 1.4 Live connectivity check (single minimal call)

```
$ codex exec --ephemeral --skip-git-repo-check -s read-only -m gpt-6.1-sol \
    -c model_reasoning_effort="low" --json \
    --output-schema probe-out/schema.json -o probe-out/last-message.json \
    "Return JSON with status set to the literal string ok. Nothing else."

{"type":"thread.started","thread_id":"01a1cbef-…"}
{"type":"turn.started"}
{"type":"item.completed","item":{"type":"agent_message","text":"{\"status\":\"ok\"}"}}
{"type":"turn.completed","usage":{"input_tokens":15859,"cached_input_tokens":0,
                                 "cache_write_input_tokens":0,"output_tokens":15,
                                 "reasoning_output_tokens":0}}
real 0m10.742s
$ cat probe-out/last-message.json
{"status":"ok"}
```

Two facts worth carrying into the cost model: even a trivial prompt bills
**≈ 15.9 k input tokens** (the CLI's own base instructions dominate), and a round
trip costs **≈ 10–11 s**.

The same run also emitted a non-fatal `rmcp` transport error (HTTP 403 from
CloudFront) caused by an MCP server in the owner's `config.toml`. It did not
affect the answer, and the adapter avoids it by not loading that config at all
(`--ignore-user-config`).

### 1.5 Repeatability, concurrency, session lifetime

- Each `codex exec --ephemeral` run is a **fresh session**; nothing is persisted
  (`--ephemeral`) and there is no session to keep alive or re-authenticate. The
  CLI refreshes its own ChatGPT tokens in `~/.codex/auth.json`.
- Re-authentication only becomes an operator action if the CLI's stored session
  expires; a failed run is visible as a non-zero exit / error event, which the
  adapter reports as `PROVIDER_ERROR` (fail-closed), never as a trade.
- Concurrency is bounded by the adapter itself: **one in-flight call** per
  transport, and a sliding-window budget (`AI_CODEX_MAX_CALLS_PER_HOUR`, default
  30). Parallel calls are refused (`BUSY`), not queued.

### 1.6 Usage limits and cost exposure

Subscription allowance, **not** per-token API billing:

- "Usage limits vary by plan" and, for Plus/Pro/Business, the allowance is
  **measured in tokens** and shared across ChatGPT/Codex; `/status` inside a
  Codex session shows the remaining allowance and reset time
  (`help.openai.com/en/articles/11369540`, `…/20001625`).
- No API credits are purchased or consumed by this integration. The transport
  **removes `OPENAI_API_KEY`, `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN` from the
  child environment**, so a stray key in the bot's environment cannot silently
  turn this into metered API usage.
- Measured exposure per call: ≈ 15.9 k input + ≈ 15 output tokens, ≈ 10 s wall
  time. At the default budget of 30 calls/hour that is ≈ 477 k input tokens/hour
  — a large fraction of a personal plan's allowance for one process. The
  recommendation for any future loop is 6–12 calls/hour per operation, which the
  sink's `maxDecisionsPerHour` and the transport budget both enforce
  independently.

---

## 2. Priority 2 — implementation

### 2.1 What was added

| File | Role |
| --- | --- |
| `src/config/codex.mjs` | config layer: model catalog, `AI_CODEX_*` parsing, child-environment allowlist (`buildCodexChildEnv`) |
| `src/providers/codex/codex-cli-transport.mjs` | the only module that starts a process: fixed argv, prompt on stdin, schema file, JSONL parsing, hard timeout, single-flight, hourly budget, sanitized stderr |
| `src/providers/codex/codex-provider.mjs` | `AIProvider` adapter (`id: 'codex'`) + model policy (routine model vs Astra) |
| `src/providers/codex/index.mjs` | provider surface |
| `src/ai/paper-decision-sink.mjs` | the AI → PAPER bridge (B3) with the staleness gate (B5), trusted PAPER session identity (R3-1) and atomic decision admission (R3-2) |
| `src/session/paper-session-identity.mjs` | verification of the canonical PAPER session brand — verification **only**: `isCanonicalPaperSession`, `assertCanonicalPaperSession`, `describePaperSessionCandidate`, no brand state and no minting (R3-1) |
| `src/session/paper-session-identity-seal.mjs` | the brand secret, the module-private function that applies it, and the canonical factory entry point `createPaperSession` (R3-1 residual, round 2) |
| `scripts/codex_connectivity_check.mjs` | opt-in, `--yes`-gated single real call (`npm run codex:check`) |

Routing integration (UAI v1.2, per-operation model resolution):

- `VALID_PROVIDERS` / capability profiles accept `codex` (`codex-unified-v1`);
- the registry validates a `codex` model entry and refuses an HTTP endpoint for
  it, and refuses a provider outside the allowlist;
- the manifest accepts `providerId: "codex"` with the fixed local sentinel
  `cli://codex` (and refuses that sentinel for HTTP providers, and any HTTP URL
  for `codex`);
- `createDefaultCoreProviderFactory` dispatches `codex` → `createCodexProvider`,
  **requires `AI_CODEX_ENABLED=true`**, and — uniquely for this provider — does
  not demand an API key;
- `deriveChatCompletionsUrl` refuses a local-CLI provider, so no code path can
  synthesise an HTTP call to a non-existent endpoint.

### 2.2 Safety properties, and how they are enforced

| Property | Mechanism |
| --- | --- |
| No credential in this process | no API key parameter anywhere in the provider/transport; the child env is rebuilt from an allowlist that drops `OPENAI_*`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, `BYBIT_*`, `TELEGRAM_*`, `DEEPSEEK_*`, `KIMI_*`, `OPENROUTER_*` |
| No shell, fixed argv | `spawn(command, argvArray, { shell: false })`; only model id, reasoning effort and prompt content are caller-controlled (prompt on stdin) |
| Least privilege | `--sandbox read-only`, `--ephemeral`, `--ignore-user-config`, `--skip-git-repo-check`, cwd = throwaway temp dir |
| Structured output | `--output-schema` with a schema whose `required` covers every property, **and** local re-validation (`validateAnalysisOutput`) as the authority |
| Fail closed | every transport failure maps to `PROVIDER_ERROR` / `INVALID_OUTPUT`; a model answer can never become an approval, a size or an order |
| Bounded usage | single in-flight call, sliding-window hourly budget, hard timeout (`AI_CODEX_TIMEOUT_MS`, default 120 s) |
| Astra only where configured | `assertCodexModelPolicy` refuses `gpt-6-astra` unless the operation is listed in `AI_CODEX_ASTRA_OPERATIONS`; routine operations use `gpt-6.1-sol` |
| No duplicate decisions | provider is stateless; the sink dedupes by `symbol:side:time-bucket` and by hourly budget, and reserves both **before** the `submit()` await so concurrent `applyAnalysis()` calls cannot slip past either check |
| Audit | transport logs duration/token counts only (never prompt or answer text); the sink emits frozen audit events (`AI_PAPER_PROPOSAL`, `AI_PAPER_DECISION`, `AI_PAPER_DECISION_REFUSED`, `AI_PAPER_SUBMIT_FAILED`) |
| No exchange path | the transport imports no trading module; the sink imports no exchange/execution module and calls `PaperSession.submit()` only |
| Only a real PAPER session | the sink requires the canonical PAPER session brand applied by `createPaperSession()` (a frozen identity object in a module-private registry, under a module-private symbol key). The function that applies it is module-private to `paper-session-identity-seal.mjs`, which exports only the factory entry point and the verification primitive, so no import, call shape, spoofed call stack or factory-path lookalike can brand an impostor; a TESTNET/TESTNET_ONCE session, a live-capable substitute and a `mode`-claiming or `submit()`-shaped object throw at construction |

One deliberate architectural exception: `test/security.test.mjs` bans process
spawning outside the storage layer. The Codex transport is added to that
allowlist with a rationale **and** compensating assertions (it may not import
`risk/execution/session/reconciliation/state/telegram/adapters-bybit/testnet/domain`,
may not open HTTP/HTTPS, may not call `fetch`, may not hold a credential, and must
spawn with `shell: false`). A reviewer should treat that exception as the single
most security-sensitive line in this diff.

### 2.3 The AI → PAPER bridge (B3) and the staleness gate (B5)

`createPaperDecisionSink` is the missing link from an AI decision to a PAPER
session:

```
AIAnalysisOutcome ──► admission rules ──► deterministic price geometry
                                              │  (ATR×1.5 clamped to 0.2–2 % of price)
                                              ▼
                          PaperSession.submit()  ──►  Risk Engine  ──►  virtual fill
```

Admission rules, each with its own refusal code: sink disabled (default),
outcome not `ok`, `symbol` mismatch, `NEUTRAL` bias, confidence below the floor
(default 0.55), stale snapshot (`stalenessMs`, default 60 s — B5), missing price,
hourly decision budget, duplicate decision.

The model still cannot size: the proposal carries `symbol, side, entryPrice,
stopLossPrice, takeProfitPrice, strategyId, confidence, timestamp` and nothing
else; `calculatePositionSize` never sees the model's confidence.

#### Review round 3, R3-1 — trusted PAPER session identity

The sink used to accept any injected object with a `submit()` function, so a
canonical TESTNET session (or a TESTNET-shaped stub) could be wired in and would
place an authenticated order with an AI-derived proposal. It now requires the
*canonical* PAPER session, identified at construction:

- `createPaperSession()` brands the session with a per-session opaque token — a
  frozen identity object in a module-private registry, stored under a
  module-private symbol key — before the session is frozen;
- `createPaperDecisionSink()` verifies that brand (`assertCanonicalPaperSession`)
  and throws `ConfigError` otherwise — before any submission can be attempted;
- a `mode: 'PAPER'` claim, a `submit()` shape and a canonical TESTNET/TESTNET_ONCE
  session are all refused, and the function that applies the brand is not on any
  public surface (see the round-2 residual below).

Tests that need a recording session still *derive* the double from a genuine PAPER
session with `Object.create(genuineSession, { submit })`: the brand is inherited,
so the invariant is not weakened for tests, and a double cannot be built without a
real PAPER session behind it.

##### R3-1 residual, round 1 — the minter was relocated, not removed

The first cut left the *minting* function on the public surface:
`mintPaperSessionIdentity()` was exported by `paper-session-identity.mjs`. The
independent gate imported it, branded `{ mode: 'PAPER', submit() {} }`, built the
sink around the fake and got one real submission (`calls: 1`). A private `Symbol`
is worth nothing if the same module hands out the brand to every importer, and the
import-inventory assertion only checked which module *text* mentioned the minter —
it could not enforce a capability boundary.

The second cut moved that minter to a "capability" module and fenced it with a
runtime check on the caller: the first stack frame outside the module had to name
`createPaperSession` in `paper-session.mjs`. The gate defeated it twice, without
`eval` and without a `# sourceURL`:

- **B — `Error.prepareStackTrace`** (a documented V8 global) rewrote the stack the
  guard read: `Error.prepareStackTrace = () => '… at createPaperSession
  (file:///trusted/src/session/paper-session.mjs:613:24)'` → branded, sink built,
  `submit()` called once;
- **C — a file merely named like the factory**: any module whose path contains
  `/session/paper-session.mjs` and which exports `createPaperSession` passed the
  same check, with global objects untouched.

Both are non-deceptive, single-line bypasses. A string read from a caller-controlled
call stack is not a capability boundary, and the residual paragraph that filed them
under "deliberate deception" understated them.

##### R3-1 residual, round 2 — the branding function is module-private

The capability is now private in the only sense JavaScript can enforce: the code
that applies the brand lives in the same module as the secret, and that module
exports no minter.

- `src/session/paper-session-identity-seal.mjs` holds the brand symbol, the
  registry of issued identities and the function that applies them. That function
  is module-private. The module's public surface is exactly `createPaperSession`
  (the canonical factory entry point, which brands only the object the PAPER
  implementation just built) and `isBrandedPaperSession` (verification, which
  confers no authority);
- `src/session/paper-session-identity.mjs` is verification only —
  `isCanonicalPaperSession`, `assertCanonicalPaperSession`,
  `describePaperSessionCandidate` — and holds no brand state at all;
- `src/session/paper-session.mjs` builds the api object (`buildPaperSessionApi`)
  and re-exports `createPaperSession` from the seal, so the public module name and
  every existing caller are unchanged. `paper-session-identity-capability.mjs` is
  deleted.

The trade-off, stated openly: in a single JavaScript realm two modules can share a
secret only through an export, and an exported brand is exactly the forgery. The
factory *entry point* therefore has to live next to the secret. The other rule —
the AI path must not link the trading graph, so the sink must not import
`paper-session.mjs` — is preserved by reaching the implementation through a lazy
`import('./paper-session.mjs')` inside `createPaperSession()`, which runs only when
a session is actually created. Importing the seal module, or the identity module
built on it, links the config error type and nothing else.

There is no stack inspection, no path inspection and no caller inspection left, so
neither bypass B nor C has anything to defeat. That is asserted rather than
described: `test/fixtures/paper-session-forge-probe.mjs` imports **every** module
under `src/`, calls **every** reachable export (~850 callables × 3 argument shapes)
with a fake PAPER session, re-sweeps the identity modules with
`Error.prepareStackTrace` spoofed to the reviewer's payload, imports a real module
at `…/session/paper-session.mjs` that mirrors the factory, and only then builds the
sink around the fake. Result: no brand symbol on the fake, `submit()` = 0, sink
construction refused. The same three attacks are also run in-process by
`test/paper-decision-sink.test.mjs`, together with an export-surface sweep that
asserts no exported binding can brand a caller-supplied object.

Honest residual: `buildPaperSessionApi()` is importable and returns a genuine but
*unbranded* paper session; it grants no authority over any other object, and the
PAPER implementation was always constructible by anyone. A holder of a genuine
PAPER session can derive a double from it (`Object.create`), which is the supported
test seam. Code that deliberately wraps a genuine session, that edits the seal
module, or that tampers with the realm's globals (`Object.getPrototypeOf`,
`Object.defineProperty`, …) is deception inside the trusted repository; no
in-process boundary can exclude it, and it stays covered by review and by the probe
above. There is no test-only flag that brands an arbitrary object, because such a
flag would be a production forgery path.

#### Review round 3, R3-2 — atomic concurrent decision admission

The budget and duplicate checks were made, then the submission was awaited, and
only *afterwards* were the decision key and the budget slot recorded. Two
concurrent `applyAnalysis()` calls therefore both passed both checks and both
submitted. The checks and the reservation are now one synchronous block with no
`await` in it, so the second caller always observes the first caller's
reservation.

Failed or ambiguous submissions are handled fail-closed: a throwing `submit()`
keeps its budget slot and its decision key (the failure is audited with
`reservationRetained: true`), because the sink cannot distinguish "refused before
doing anything" from "may have filled and then failed to report". Releasing the
reservation could turn that uncertainty into a duplicate position; keeping it
costs at most one missed trade. `stats()` reports `admittedInWindow` (and keeps
`submittedInWindow` under its old name).

**Residual limitations (not fixed here, by design — planned B6/B7):** the decision
key window and the hourly budget are in-memory, so a process restart forgets
both; duplicate suppression and the budget are therefore *not* exactly-once
guarantees across restarts, and there is still no continuous scheduler, no crash
recovery and no durable kill switch. Durable decision identity and a persistent
budget belong to B6/B7.

### 2.4 Tests

`npm test` on this branch: **1006 tests, 1002 pass, 3 fail, 1 skipped**. The three
failures are the pre-existing B4 prompt-contract tests on `main`
(`telegram-guard` G-5, `telegram-ideas` S-5, `telegram-monitor` prompt versions)
— unchanged, not weakened. Measured baseline at `e2ea04df` with dependencies
installed: 991 tests, 987 pass, the same three failures, 1 skipped. The round-3
fix measured 1002/998; the first R3-1 residual revision 1004/1000; this revision
replaces one declaration-only test with three adversarial ones (+2) and nothing
else.

New tests (+50):

| File | Tests | Focus |
| --- | --- | --- |
| `test/codex-cli-transport.test.mjs` | 12 | fixed argv/no shell/stdin prompt, schema file, env allowlist, timeout+SIGKILL, single-flight, budget window, malformed requests, sanitized failures, CLI error events, JSONL parsing |
| `test/codex-provider.test.mjs` | 14 | valid answer → `AIAnalysis`, non-JSON, schema violation, out-of-range confidence, transport failure, throwing transport, Astra policy, unknown model/operation, wiring errors, config defaults, env filtering |
| `test/codex-routing.test.mjs` | 11 | closed provider enums, profile/manifest/registry acceptance and refusals, `cli://codex` sentinel rules, resolver, factory (disabled/enabled/Astra/profile-mismatch), HTTP provider still needs a key |
| `test/paper-decision-sink.test.mjs` | 27 | disabled by default, LONG/SHORT geometry, ATR clamping, neutral/low-confidence/unusable refusals, stale market (B5), duplicate suppression, budget, throwing session, end-to-end PAPER fill, Risk Engine still rejects; **R3-1** — canonical PAPER session accepted, TESTNET and TESTNET_ONCE sessions, a `mode: 'PAPER'` impostor and a TESTNET-shaped stub rejected with zero `submit()` calls and zero exchange requests; **R3-1 residual** — the identity surface exports no minter, no exported binding of the identity or seal module can brand a fake, a `prepareStackTrace`-spoofed call stack forges nothing, a module at `…/session/paper-session.mjs` that mimics the factory forges nothing, and the spawned probe proves that calling the entire `src/` export surface (plus both bypasses) cannot obtain a sink-accepted fake (`submit()` = 0); **R3-2** — simultaneous identical decisions submit once, concurrent distinct decisions cannot exceed the budget, a delayed submission cannot bypass dedupe, a throwing submission keeps its reservation |

Plus `test/security.test.mjs` gained the compensating assertions above, the
module-inventory entries for `paper-session-identity.mjs` and
`paper-session-identity-seal.mjs`, and one guard that keeps the branding function
module-private: the identity surface holds no brand state and exports three
verification names, exactly one module defines the brand, the seal exports only the
factory entry point and the verification primitive, only the identity module and
the factory reference the seal, and the sink still imports the identity module and
nothing from the trading boundary (25/25 pass).

### 2.5 Real end-to-end adapter check

```
$ AI_CODEX_ENABLED=true node scripts/codex_connectivity_check.mjs --yes
{
  "provider": "codex",
  "modelId": "gpt-6.1-sol",
  "status": "OK",
  "ok": true,
  "bias": "NEUTRAL",
  "confidence": 0.15,
  "issues": [],
  "promptVersion": "market-analysis-v1",
  "durationMs": 10317,
  "transport": { "calls": 1, "inFlight": false, "remainingBudget": 29, "maxCallsPerHour": 30 }
}
```

The trace shows the whole path working, including two instructive failures found
on the way (both fixed, both now covered by tests):

1. **`invalid_json_schema`** — the Codex structured-output endpoint requires
   `required` to list *every* property; the reviewed analysis schema marks
   `evidence` optional. The adapter now sends a derived schema
   (`CODEX_ANALYSIS_OUTPUT_SCHEMA`) that keeps the identical property
   definitions and adds `evidence` to `required` (an empty array is valid). Local
   validation is unchanged and remains authoritative.
2. **`INVALID_OUTPUT` on a synthetic symbol** — the first script run used
   `CONNECTIVITY-USDT`, which violates the `AIAnalysis` symbol pattern. The
   provider correctly refused to trade it. That is the fail-closed path proving
   itself against real model output.

---

## 3. PAPER integration status

**MOCK-READY.** The bridge exists, is exercised against the real PAPER session in
tests, and cannot reach an exchange — but no AI-driven decision has been produced
by a continuous loop, because no loop exists (B7) and production dispatch is off.

Separately, **Codex connectivity is CODEX-CONNECTED**: the real adapter produced
a schema-valid `AIAnalysis` through the owner's subscription (§2.5). The real call
was a connectivity probe against a synthetic context; it was **not** routed into
the PAPER sink.

Production AI dispatch remains **disabled by default**: `AI_CODEX_ENABLED` is
false, the factory refuses a codex route with `ACTIVATION_PAUSED` in that state,
and `src/index.mjs` still performs no inference. **Zero exchange orders** were
issued by this work; no live/testnet client was constructed and no order endpoint
was reached.

## 4. Blocker status after this task

| ID | Before | After |
| --- | --- | --- |
| B3 — no AI → PAPER bridge | blocking | **implemented**: `PaperDecisionSink` (PAPER-only, Risk Engine still the gate) — not yet called by any loop |
| B4 — prompt-contract failures | blocking | unchanged: the same 3 pre-existing failures; the Codex path does not use those prompts |
| B5 — no staleness gate on PAPER | blocking | **closed for this path**: the sink refuses a snapshot older than `stalenessMs` (test-pinned); the PAPER session itself still has no gate, by design |
| B6 — kill switch is memory-only | blocking | unchanged (bounded, not closed): the sink has no durable stop of its own; restarting still clears the runtime switch |
| B7 — no continuous loop | blocking | unchanged: no scheduler was added |
| B8 — cost control unproven | blocking | **bounded**: measured per-call tokens/latency, hourly call budget, single-flight; no spend ceiling in money because the path is a subscription allowance, not metered billing |
| B9 — Skill v2 dispatch refused | blocking | unchanged |

Telegram live execution was not touched: the five Telegram operations (`SCOUT`,
`GUARD`, `MONITOR`, `STOPCHECK`, `REFLECT`) still use the legacy deepseek client
and the mainnet executor. The routing layer can name a `codex` model for any of
the six operations, but only the core `ANALYZE` consumer has an adapter in this
build — wiring the other five would mean rewriting the mainnet-gated Telegram
path, which this task was explicitly not allowed to do.

## 5. Residual risks and what a reviewer must decide

1. **Astra is not live-probed.** `gpt-6-astra` is in the account-aware catalog and
   is the owner's CLI default, but no call was spent on it (quota discipline). The
   adapter gates it behind `AI_CODEX_ASTRA_OPERATIONS`, and an unavailable model
   fails closed. If Astra must be relied on, run
   `AI_CODEX_ENABLED=true AI_CODEX_MODEL=gpt-6-astra AI_CODEX_ASTRA_OPERATIONS=ANALYZE npm run codex:check -- --yes` once.
2. **Per-call cost is ~16 k input tokens** because the CLI's base instructions are
   sent every time. A chat-completion API would be cheaper per token; this path is
   cheaper *in money* because the allowance is already paid for. Any future loop
   must budget calls, not tokens.
3. **`--ignore-user-config`** is what makes runs deterministic and avoids the
   owner's MCP servers; the docs state it skips `$CODEX_HOME/config.toml` while
   auth (a separate `auth.json`) is retained. The live adapter run (§2.5) used
   exactly those flags and completed successfully, so this is validated on this
   machine for CLI 0.163.0. A CLI upgrade can change flag behaviour — re-run
   `npm run codex:check` after an upgrade.
4. **The security-test allowlist grows by one module.** Justification and
   compensating assertions are in §2.2 and in `test/security.test.mjs`.
5. **Prompt-injection surface.** The analysis prompt contains only the whitelisted
   `AIContext` (no repository content, no account, no credentials) and the agent
   runs `--sandbox read-only` with no project config loaded, so the model has
   nothing to hijack and no tools it can use to act.
6. **No durable kill switch (B6).** A future loop must persist the stop state
   before AI paper trading can run unattended.
