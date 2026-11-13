/**
 * Canonical PAPER session identity (review round 3, finding R3-1).
 *
 * The AI → PAPER bridge (`src/ai/paper-decision-sink.mjs`) is handed an
 * execution session by injection. Before this module existed it accepted any
 * object that merely *looked* like a trading session — a `submit()` function and
 * nothing else — so a canonical TESTNET / TESTNET_ONCE session, or any object
 * shaped like one, could be wired in and would happily place an authenticated
 * order with an AI-derived proposal.
 *
 * The fix is a construction-time invariant controlled by the PAPER session
 * implementation itself, never by the caller:
 *
 *   1. `createPaperSession()` (the canonical factory) is the only producer of a
 *      PAPER session. It mints an opaque identity token for the session object
 *      and stores it under a module-private `Symbol`;
 *   2. the token is registered in a module-private `WeakSet` and is frozen, so
 *      its membership is what is verified — not a `mode` string, not a shape;
 *   3. `isCanonicalPaperSession()` reads the brand and re-checks the WeakSet.
 *
 * What that rejects, by construction:
 *   - a canonical TESTNET or TESTNET_ONCE session (produced by
 *     `createTestnetSession()`, never minted here);
 *   - any object claiming `mode: 'PAPER'`, with or without a `submit()` function
 *     (a claim is not an identity);
 *   - a recording stub shaped like a session.
 *
 * A plain object cannot manufacture the brand: the token has to be in this
 * module's `WeakSet` *and* it has to be owned by the candidate (or by a session
 * the candidate derives from), so copying the reflected `Symbol` onto an impostor
 * does not pass either. Property *lookup* is what is checked, so a test double may
 * be derived from a genuine PAPER session with `Object.create(genuineSession, …)`
 * — the brand is then inherited and the double is, by construction, that session
 * — but it cannot exist without first holding a genuine PAPER session.
 *
 * Scope note: this is an in-process wiring invariant. It makes the injection
 * honest; it is not a defence against code that already holds a genuine PAPER
 * session (or a reference to the token) and deliberately wraps it. Nothing in
 * `src/` does that, and `test/security.test.mjs` pins the module inventory so a
 * new caller shows up in review.
 *
 * @module session/paper-session-identity
 */
import { ConfigError } from '../config/config-error.mjs';

/**
 * Private brand key. Never exported: the only supported way to obtain its value
 * on a session is to hold a session minted by `createPaperSession()` (or one
 * that inherits from it).
 */
const PAPER_SESSION_IDENTITY = Symbol('tradingbot.paper-session.identity');

/**
 * Issued identity tokens. Membership, not shape, is the invariant.
 * @type {WeakSet<object>}
 */
const issuedIdentities = new WeakSet();

/**
 * Mint the identity token for a canonical PAPER session.
 *
 * Construction-time only: called exactly once, by `createPaperSession()`, before
 * the session object is frozen. It must never be called on a TESTNET session, a
 * live-capable substitute or a test double that does not wrap a genuine PAPER
 * session — doing so would recreate the hole this module exists to close.
 *
 * @param {object} session the PAPER session api object under construction
 * @returns {object} the same object, branded
 * @throws {ConfigError} when `session` is not an object
 */
export function mintPaperSessionIdentity(session) {
  if (session === null || typeof session !== 'object') {
    throw new ConfigError('only a PAPER session object can hold a PAPER session identity', {
      field: 'session',
      received: session === null ? 'null' : typeof session,
    });
  }

  const existing = /** @type {any} */ (session)[PAPER_SESSION_IDENTITY];
  if (existing !== undefined && issuedIdentities.has(existing)) return session;

  const identity = Object.freeze({ kind: 'PAPER', owner: session });
  issuedIdentities.add(identity);
  Object.defineProperty(session, PAPER_SESSION_IDENTITY, {
    value: identity,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return session;
}

/**
 * True when `ancestor` is reachable from `candidate`'s prototype chain.
 *
 * This is what keeps the brand *ownership*-bound: a token copied onto an
 * unrelated object (a symbol can be discovered with
 * `Object.getOwnPropertySymbols`) is not accepted, because the session that owns
 * the token is not an ancestor of the impostor.
 *
 * @param {object} candidate
 * @param {object} ancestor
 * @returns {boolean}
 */
function inheritsFrom(candidate, ancestor) {
  let proto = Object.getPrototypeOf(candidate);
  while (proto !== null) {
    if (proto === ancestor) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

/**
 * True only for a session minted by `createPaperSession()` (or an object derived
 * from one, which inherits the brand and is therefore still that session).
 *
 * Never throws: an untrusted candidate is simply `false`.
 *
 * @param {unknown} candidate
 * @returns {boolean}
 */
export function isCanonicalPaperSession(candidate) {
  if (candidate === null || (typeof candidate !== 'object' && typeof candidate !== 'function')) {
    return false;
  }
  /** @type {any} */
  let identity;
  try {
    identity = /** @type {any} */ (candidate)[PAPER_SESSION_IDENTITY];
  } catch {
    // A hostile getter must not turn a refusal into a crash.
    return false;
  }
  if (identity === null || typeof identity !== 'object') return false;
  if (!issuedIdentities.has(identity)) return false;
  // The token must belong to this session, or to a session it derives from.
  return identity.owner === candidate || inheritsFrom(/** @type {object} */ (candidate), identity.owner);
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
