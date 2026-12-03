/**
 * Canonical PAPER session identity — the *verification* surface (review round 3,
 * findings R3-1 and its two residuals).
 *
 * The AI → PAPER bridge (`src/ai/paper-decision-sink.mjs`) is handed an
 * execution session by injection. Before this invariant existed it accepted any
 * object that merely *looked* like a trading session — a `submit()` function and
 * nothing else — so a canonical TESTNET / TESTNET_ONCE session, or any object
 * shaped like one, could be wired in and would happily place an authenticated
 * order with an AI-derived proposal.
 *
 * The fix is a construction-time invariant controlled by the PAPER session
 * implementation itself, never by the caller:
 *
 *   1. `createPaperSession()` — the canonical factory, in
 *      `session/paper-session-identity-seal` — is the only producer of a PAPER
 *      session. It brands the session object with an opaque identity token
 *      stored under a module-private symbol key;
 *   2. the token is registered in a module-private weak set of issued identities
 *      and is frozen, so its membership is what is verified — not a `mode`
 *      string, not a shape;
 *   3. `isCanonicalPaperSession()` reads the brand and re-checks membership in
 *      that registry.
 *
 * THIS MODULE CAN PRODUCE NOTHING. Its entire export surface is
 * `isCanonicalPaperSession`, `assertCanonicalPaperSession` and
 * `describePaperSessionCandidate`, and its only imports are the config error type
 * and the seal module's verification primitive. It holds no brand, no registry
 * and no minter.
 *
 * BOTH FORGERIES FOUND IN REVIEW ARE NOW STRUCTURALLY IMPOSSIBLE. The first cut
 * exported a minter from here; review branded
 * `{ mode: 'PAPER', submit() {} }` with it and the sink accepted the fake. The
 * second cut moved that minter to a "capability" module and fenced it with a
 * runtime check on the caller — which review defeated twice without any
 * deception: `Error.prepareStackTrace = () => '… at createPaperSession
 * (file:///trusted/src/session/paper-session.mjs:613:24)'`, and a module merely
 * *named* `…/session/paper-session.mjs` exporting `createPaperSession`. There is
 * no minter to import now, and there is no stack or path inspection left for
 * either trick to rewrite: the branding function is module-private to the module
 * that also owns the factory entry point.
 *
 * What that rejects, by construction:
 *   - a canonical TESTNET or TESTNET_ONCE session (produced by
 *     `createTestnetSession()`, never branded);
 *   - any object claiming `mode: 'PAPER'`, with or without a `submit()` function
 *     (a claim is not an identity);
 *   - a recording stub shaped like a session;
 *   - a `Proxy` wrapped around a genuine session (the token must be an own or
 *     inherited property of a session the token's owner is an ancestor of, and a
 *     proxy is neither).
 *
 * THE TEST SEAM. Property *lookup* is what is checked, so a test double may be
 * derived from a genuine PAPER session with `Object.create(genuineSession, …)` —
 * the brand is then inherited and the double is, by construction, that session.
 * A double cannot exist without first holding a genuine PAPER session, there is
 * no exported function that brands anything, and there is no test-only flag that
 * brands an arbitrary object (such a flag would be a production forgery path).
 *
 * SCOPE. This is an in-process wiring invariant. It makes the injection honest;
 * it does not defend against code that already holds a genuine PAPER session and
 * deliberately derives a wrapper with replaced behaviour around it. Nothing in
 * `src/` does that, and the tests pin both the module inventory and the runtime
 * capability boundary so a new caller shows up in review.
 *
 * @module session/paper-session-identity
 */
import { ConfigError } from '../config/config-error.mjs';
import { isBrandedPaperSession } from './paper-session-identity-seal.mjs';

/**
 * True only for a session created by `createPaperSession()` (or an object derived
 * from one, which inherits the brand and is therefore still that session).
 *
 * Never throws: an untrusted candidate is simply `false`.
 *
 * @param {unknown} candidate
 * @returns {boolean}
 */
export function isCanonicalPaperSession(candidate) {
  return isBrandedPaperSession(candidate);
}

/**
 * A one-line description of *why* a candidate is not a canonical PAPER session.
 *
 * The claimed mode is read for diagnostics only — it never influences a decision.
 *
 * @param {unknown} candidate
 * @returns {string}
 */
export function describePaperSessionCandidate(candidate) {
  if (candidate === undefined) return 'no session';
  if (candidate === null) return 'null';
  if (typeof candidate !== 'object' && typeof candidate !== 'function') return `a ${typeof candidate}`;

  /** @type {any} */
  let claimed = null;
  try {
    claimed = /** @type {any} */ (candidate).mode ?? /** @type {any} */ (candidate).tradingMode ?? null;
  } catch {
    claimed = null;
  }
  const claim = typeof claimed === 'string' && claimed !== '' ? ` that claims mode "${claimed}"` : '';
  return `an object${claim} which was not created by the PAPER session factory`;
}

/**
 * Assert that a session is the canonical PAPER session.
 *
 * Fail closed and loud: this is a wiring error, not a runtime refusal, so it
 * throws rather than returning a decision. It is called at construction, before
 * the session can ever receive a submission.
 *
 * @param {unknown} candidate
 * @param {{ field?: string, owner?: string }} [options]
 * @returns {void}
 * @throws {ConfigError}
 */
export function assertCanonicalPaperSession(candidate, options = {}) {
  if (isCanonicalPaperSession(candidate)) return;
  const field = options.field ?? 'paperSession';
  const owner = options.owner ?? 'this component';
  throw new ConfigError(
    `${owner} requires a canonical PAPER session: received ${describePaperSessionCandidate(candidate)}. `
      + 'TESTNET, TESTNET_ONCE and live-capable sessions cannot be driven by an AI decision.',
    { field, received: describePaperSessionCandidate(candidate) },
  );
}
