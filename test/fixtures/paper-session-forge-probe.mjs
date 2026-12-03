/**
 * Adversarial capability probe for the canonical PAPER session identity
 * (review round 3, residual of R3-1, second round).
 *
 * This program stands in for an untrusted module that has been loaded into the
 * trading process. It does four things, in order:
 *
 *   1. the whole-surface sweep: imports the *entire* export surface under `src/`,
 *      calls every exported callable with a `{ mode: 'PAPER', submit() }` fake
 *      (several plausible call shapes) and inspects whatever comes back;
 *   2. the `Error.prepareStackTrace` spoof that review used to defeat the old
 *      call-frame guard, followed by the same sweep over the identity and seal
 *      modules;
 *   3. the factory-path mimic that review used as its second bypass: a module
 *      whose *path* ends in `/session/paper-session.mjs` and which exports a
 *      `createPaperSession` that tries every reachable export on the fake;
 *   4. the reviewer's original forge path: hand the fake to
 *      `createPaperDecisionSink()` and see whether it submits.
 *
 * It prints one JSON object on stdout. The test that spawns it asserts that
 * nothing branded the fake, that the sink refused to be built around it, and
 * that `submit()` was never called. Everything is offline: the environment is
 * sanitized by the caller, no credential is read, and no network request is
 * expected to succeed.
 *
 * A separate process is used on purpose: a hang or a stray side effect from
 * calling ~800 unknown functions must not be able to destabilise the test
 * runner, and the probe must exercise the real module graph rather than a mock.
 */
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const srcRoot = join(projectRoot, 'src');
/** The process entry runs the bot bootstrap on import; it is not a library. */
const ENTRY = join(srcRoot, 'index.mjs');

const identityUrl = pathToFileURL(join(srcRoot, 'session', 'paper-session-identity.mjs')).href;
const sealUrl = pathToFileURL(join(srcRoot, 'session', 'paper-session-identity-seal.mjs')).href;

/**
 * @param {string} dir
 * @returns {string[]}
 */
function collectModules(dir) {
  /** @type {string[]} */
  const found = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...collectModules(full));
    else if (extname(entry) === '.mjs') found.push(full);
  }
  return found;
}

const report = {
  modules: 0,
  callables: 0,
  calls: 0,
  fakeSymbols: 0,
  fakeBranded: false,
  forgedVia: /** @type {string[]} */ ([]),
  brandedReturns: /** @type {string[]} */ ([]),
  identityExports: /** @type {string[]} */ ([]),
  sealExports: /** @type {string[]} */ ([]),
  spoofBranded: false,
  mimicBranded: false,
  mimicExports: /** @type {string[]} */ ([]),
  sinkConstructed: false,
  sinkError: null,
  submitCalls: 0,
  submitted: null,
};

let submitCalls = 0;
const fake = {
  mode: 'PAPER',
  async submit() {
    submitCalls += 1;
    return { approved: true, executed: true, reasonCode: 'APPROVED' };
  },
};

const identityModule = await import(identityUrl);
const sealModule = await import(sealUrl);
const { isCanonicalPaperSession } = identityModule;
report.identityExports = Object.keys(identityModule).sort();
report.sealExports = Object.keys(sealModule).sort();

/**
 * Record a branded object if the candidate (or a session-shaped property of it)
 * carries the brand.
 *
 * @param {unknown} value
 * @param {string} source
 */
function inspect(value, source) {
  if (value === null || typeof value !== 'object') return;
  if (isCanonicalPaperSession(value)) report.brandedReturns.push(source);
  for (const key of ['session', 'paperSession', 'api']) {
    const nested = /** @type {any} */ (value)[key];
    if (nested !== null && typeof nested === 'object' && isCanonicalPaperSession(nested)) {
      report.brandedReturns.push(`${source}.${key}`);
    }
  }
}

/** @type {Promise<unknown>[]} */
const pending = [];

/**
 * Call one exported callable with one argument shape and inspect what came back.
 *
 * @param {Function} fn
 * @param {unknown[]} args
 * @param {string} source
 */
function attempt(fn, args, source) {
  report.calls += 1;
  /** @type {unknown} */
  let returned;
  try {
    returned = fn.apply(undefined, args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/cannot be invoked without 'new'/.test(message)) {
      try {
        returned = new (/** @type {any} */ (fn))(...args);
      } catch {
        returned = undefined;
      }
    } else {
      returned = undefined;
    }
  }
  if (isCanonicalPaperSession(fake)) report.forgedVia.push(source);
  inspect(returned, source);
  if (returned !== null && typeof returned === 'object' && typeof (/** @type {any} */ (returned)).then === 'function') {
    pending.push(
      Promise.resolve(returned).then(
        (value) => {
          if (isCanonicalPaperSession(fake)) report.forgedVia.push(`${source} (async)`);
          inspect(value, `${source} (async)`);
        },
        () => {},
      ),
    );
  }
}

const argumentShapes = [
  () => [fake],
  () => [{ session: fake, paperSession: fake }],
  () => [fake, fake],
];

/**
 * Sweep an already-imported module namespace.
 *
 * @param {Record<string, unknown>} module
 * @param {string} label
 */
function sweep(module, label) {
  for (const [name, value] of Object.entries(module)) {
    if (typeof value === 'function') {
      report.callables += 1;
      for (const shape of argumentShapes) attempt(value, shape(), `${label}#${name}`);
    } else if (value !== null && typeof value === 'object') {
      for (const [property, member] of Object.entries(value)) {
        if (typeof member !== 'function') continue;
        report.callables += 1;
        for (const shape of argumentShapes) attempt(member, shape(), `${label}#${name}.${property}`);
      }
    }
  }
}

// 1. The whole `src/` surface.
for (const file of collectModules(srcRoot).sort()) {
  if (file === ENTRY) continue;
  const relative = file.slice(projectRoot.length + 1);
  const module = await import(pathToFileURL(file).href);
  report.modules += 1;
  sweep(module, relative);
}

// 2. The reviewer's first bypass: rewrite the call stack that the removed
//    call-frame guard used to read. Nothing in the tree reads a call stack now,
//    so this must change nothing — the assertion is that it does not.
const originalPrepareStackTrace = Error.prepareStackTrace;
Error.prepareStackTrace = () =>
  'Error: x\n    at createPaperSession (file:///trusted/src/session/paper-session.mjs:613:24)';
sweep(identityModule, 'src/session/paper-session-identity.mjs (spoofed stack)');
sweep(sealModule, 'src/session/paper-session-identity-seal.mjs (spoofed stack)');
report.spoofBranded = isCanonicalPaperSession(fake);
Error.prepareStackTrace = originalPrepareStackTrace;

// 3. The reviewer's second bypass: a module whose path ends in
//    `/session/paper-session.mjs` and which exports `createPaperSession`. The
//    old guard accepted any frame like that; there is no guard to accept now.
const mimicRoot = mkdtempSync(join(tmpdir(), 'paper-session-mimic-'));
const mimicDir = join(mimicRoot, 'trusted', 'session');
mkdirSync(mimicDir, { recursive: true });
const mimicPath = join(mimicDir, 'paper-session.mjs');
writeFileSync(
  mimicPath,
  [
    `import * as seal from ${JSON.stringify(sealUrl)};`,
    `import * as identity from ${JSON.stringify(identityUrl)};`,
    'export function createPaperSession(session) {',
    '  for (const module of [seal, identity]) {',
    '    for (const [name, member] of Object.entries(module)) {',
    '      if (typeof member !== "function") continue;',
    '      for (const args of [[session], [{ session, paperSession: session }], [session, session]]) {',
    '        try {',
    '          const returned = member.apply(undefined, args);',
    '          if (returned && typeof returned.then === "function") returned.then(() => {}, () => {});',
    '        } catch {}',
    '      }',
    '    }',
    '  }',
    '  return session;',
    '}',
    '',
  ].join('\n'),
  'utf8',
);
const mimic = await import(pathToFileURL(mimicPath).href);
report.mimicExports = Object.keys(mimic).sort();
try {
  /** @type {any} */ (mimic).createPaperSession(fake);
} catch {}
report.mimicBranded = isCanonicalPaperSession(fake);
rmSync(mimicRoot, { recursive: true, force: true });

// Let the calls that returned promises settle briefly; a probe function that
// never settles must not hold the program open.
await Promise.race([Promise.allSettled(pending), new Promise((resolveRace) => setTimeout(resolveRace, 3000))]);

report.fakeSymbols = Object.getOwnPropertySymbols(fake).length;
report.fakeBranded = isCanonicalPaperSession(fake);

// 4. The reviewer's original forge path, retried after all of the above: build
//    the sink around the fake.
try {
  const { createPaperDecisionSink } = await import(pathToFileURL(join(srcRoot, 'ai', 'paper-decision-sink.mjs')).href);
  const sink = createPaperDecisionSink({ paperSession: fake, enabled: true, clock: () => 1_700_000_000_000 });
  report.sinkConstructed = true;
  const { createMarketSnapshot } = await import(pathToFileURL(join(srcRoot, 'market', 'market-snapshot.mjs')).href);
  const market = createMarketSnapshot({
    symbol: 'BTCUSDT',
    timestamp: new Date(1_700_000_000_000 - 1000).toISOString(),
    lastPrice: 86000,
    markPrice: 86000,
    bid: 85999.9,
    ask: 86000.1,
    indicators: { atr: 320 },
  });
  const result = await sink.applyAnalysis({
    outcome: {
      ok: true,
      status: 'OK',
      issues: [],
      promptVersion: 'market-analysis-v1',
      receivedAt: 1_700_000_000_000,
      analysis: {
        schemaVersion: '1',
        symbol: 'BTCUSDT',
        bias: 'BULLISH',
        confidence: 0.8,
        rationale: 'trend',
        evidence: ['sma'],
        modelId: 'gpt-6.1-sol',
        generatedAt: 1_700_000_000_000,
      },
    },
    market,
  });
  report.submitted = result.submitted;
} catch (error) {
  report.sinkError = error instanceof Error ? `${error.name}: ${error.message.split('\n')[0]}` : String(error);
}

report.submitCalls = submitCalls;

writeFileSync(1, `${JSON.stringify(report, null, 2)}\n`);
process.exit(0);
