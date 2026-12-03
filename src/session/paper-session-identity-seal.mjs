/**
 * Canonical PAPER session identity — the *sealing* half, and the module in which
 * the canonical factory entry point lives (review round 3, R3-1 residual).
 *
 * WHY THIS MODULE EXISTS, AND WHY IT ALSO HOLDS THE FACTORY
 *
 * `session/paper-session-identity` is the verification surface used by the AI
 * decision sink. It can prove that an object is the canonical PAPER session and
 * it can produce nothing. This module owns the secret behind that proof, and it
 * is the only place in the tree where the secret exists:
 *
 *   - `PAPER_SESSION_IDENTITY` is a module-private `Symbol` and
 *     `issuedIdentities` is a module-private `WeakSet`; neither is exported;
 *   - `brandPaperSession()` is a module-private function. It is not exported, so
 *     no importer can obtain it — there is no `mint…()`, no `brand…()`, no
 *     `seal…()` and no test-only flag on the public surface of any module;
 *   - the ONLY code that calls it is `createPaperSession()` below, and it calls
 *     it on the object that the PAPER implementation just built. A caller can
 *     therefore obtain a brand only by obtaining a session that this module
 *     built, never by handing an arbitrary object to an exported helper.
 *
 * THE TRADE-OFF, STATED PLAINLY
 *
 * Two properties are wanted at once: (a) the brand secret must never be shared
 * with another module, because sharing it through an export is precisely the
 * forgery we are closing; (b) importing the verification surface must not drag
 * the trading/execution graph into the AI module graph, so the sink must not
 * import `session/paper-session.mjs`. In a single JavaScript realm the only way
 * to satisfy (a) is to have the code that applies the brand in the same module
 * as the secret, and the only way to satisfy (b) is for that module not to
 * statically import the trading graph. Both hold here: the factory *entry point*
 * lives with the secret and reaches the implementation with a lazy
 * `import('./paper-session.mjs')`, which runs only when a session is actually
 * created. Importing this module — or the identity module above it — links the
 * config error type and nothing else.
 *
 * THE GUARD IS THE ABSENCE OF A GUARD
 *
 * The previous revisions tried to keep a public minter and fence it off with a
 * runtime check on the caller (`new Error().stack` must name
 * `createPaperSession` in `paper-session.mjs`). That check is caller-controlled:
 * `Error.prepareStackTrace` rewrites it, and any module whose *path* contains
 * `/session/paper-session.mjs` and exports a function of that name passes it. Both
 * bypasses were reproduced by review. There is no stack inspection, no path
 * inspection and no caller inspection in this module at all, so neither bypass
 * has anything to defeat: the capability is simply not reachable.
 *
 * WHAT IS STILL TRUE (documented residual, not hidden)
 *
 * JavaScript has no module identity. `buildPaperSessionApi()` in
 * `session/paper-session.mjs` remains importable and builds a genuine, *unbranded*
 * PAPER session; that grants no authority over any other object, and the paper
 * implementation could always be constructed by anyone. A holder of a genuine
 * PAPER session can still derive a double from it with
 * `Object.create(genuineSession, { submit })`; that is the supported test seam,
 * and it is documented in `session/paper-session-identity`. Code that deliberately
 * wraps a genuine PAPER session — or that edits this file, or that tampers with the
 * realm's globals (`Object.getPrototypeOf`, `Object.defineProperty`, …) — is
 * deception inside the trusted repository, which no in-process boundary can
 * exclude; it stays covered by review and by the runtime capability probe in
 * `test/paper-decision-sink.test.mjs`.
 *
 * @module session/paper-session-identity-seal
 */
import { ConfigError } from '../config/config-error.mjs';

/**
 * Private brand key. Never exported: the only supported way to obtain its value
 * on a session is to hold a session this module branded.
 */
const PAPER_SESSION_IDENTITY = Symbol('tradingbot.paper-session.identity');

/**
 * Issued identity tokens. Membership, not shape, is the invariant.
 * @type {WeakSet<object>}
 */
const issuedIdentities = new WeakSet();

/**
 * Brand a session object (module-private — this is the capability).
 *
 * Called by `createPaperSession()` below, on the object the PAPER implementation
 * just returned, and by nothing else. Because it is not exported, there is no
 * argument, call shape or module path by which an outside caller can reach it.
 *
 * @param {object} session the PAPER session api object under construction
 * @returns {object} the same object, branded
 * @throws {ConfigError} when `session` is not an object
 */
function brandPaperSession(session) {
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
 * The verification primitive: true only for a session branded by
 * `createPaperSession()` (or an object derived from one, which inherits the
 * brand and is therefore still that session).
 *
 * Verification confers no authority, which is why it is safe to export:
 * `session/paper-session-identity` exposes this and nothing else.
 *
 * Never throws: an untrusted candidate is simply `false`.
 *
 * @param {unknown} candidate
 * @returns {boolean}
 */
export function isBrandedPaperSession(candidate) {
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
 * Create and restore a paper trading session — the canonical PAPER session
 * factory, and the only producer of a canonical identity.
 *
 * The implementation is loaded lazily so that this module (and the verification
 * surface built on it) stays free of the trading graph; importing either of them
 * links only the config error type.
 *
 * @param {import('./paper-session.mjs').PaperSessionOptions} options
 * @returns {Promise<ReturnType<typeof Object.freeze>>} the canonical, branded,
 *   frozen PAPER session
 */
export async function createPaperSession(options) {
  const { buildPaperSessionApi } = await import('./paper-session.mjs');
  const api = await buildPaperSessionApi(options);
  // Brand before sealing: the token cannot be added to a frozen object, and the
  // brand cannot be replaced or removed afterwards.
  return Object.freeze(brandPaperSession(api));
}
