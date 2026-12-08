import assert from 'node:assert/strict';
import { test } from 'node:test';

import { heartbeatAgeMs, isDemoLoopHeartbeatFresh } from '../src/ops/demo-watchdog.mjs';

test('DEMO watchdog: a live child with a stale, missing, or foreign heartbeat is unhealthy', () => {
  const now = Date.parse('2026-12-08T08:00:00.000Z');
  const limit = 120_000;
  assert.equal(isDemoLoopHeartbeatFresh({ pid: 42, lastCycleAt: '2026-12-08T07:59:10.000Z' }, { pid: 42, now, maxAgeMs: limit }), true);
  assert.equal(isDemoLoopHeartbeatFresh({ pid: 42, lastCycleAt: '2026-12-08T07:57:00.000Z' }, { pid: 42, now, maxAgeMs: limit }), false, 'hung child must be terminated even when its process still exists');
  assert.equal(isDemoLoopHeartbeatFresh({ pid: 41, lastCycleAt: '2026-12-08T07:59:10.000Z' }, { pid: 42, now, maxAgeMs: limit }), false);
  assert.equal(isDemoLoopHeartbeatFresh(null, { pid: 42, now, maxAgeMs: limit }), false);
  assert.equal(heartbeatAgeMs({ lastCycleAt: 'bad' }, now), Infinity);
});