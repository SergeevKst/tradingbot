import assert from 'node:assert/strict';
import { test } from 'node:test';

import { heartbeatAgeMs, isDemoLoopHeartbeatFresh, isDemoLoopStartupGraceActive } from '../src/ops/demo-watchdog.mjs';

test('DEMO watchdog: a live child with a stale, missing, or foreign heartbeat is unhealthy', () => {
  const now = Date.parse('2026-12-08T08:00:00.000Z');
  const limit = 120_000;
  assert.equal(isDemoLoopHeartbeatFresh({ pid: 42, lastCycleAt: '2026-12-08T07:59:10.000Z' }, { pid: 42, now, maxAgeMs: limit }), true);
  assert.equal(isDemoLoopHeartbeatFresh({ pid: 42, lastCycleAt: '2026-12-08T07:57:00.000Z' }, { pid: 42, now, maxAgeMs: limit }), false, 'hung child must be terminated even when its process still exists');
  assert.equal(isDemoLoopHeartbeatFresh({ pid: 41, lastCycleAt: '2026-12-08T07:59:10.000Z' }, { pid: 42, now, maxAgeMs: limit }), false);
  assert.equal(isDemoLoopHeartbeatFresh(null, { pid: 42, now, maxAgeMs: limit }), false);
  assert.equal(heartbeatAgeMs({ lastCycleAt: 'bad' }, now), Infinity);
});

test('DEMO watchdog: a stale predecessor heartbeat cannot terminate a newly spawned child during startup grace', () => {
  const startedAt = Date.parse('2026-12-08T08:00:00.000Z');
  const maxAgeMs = 120_000;
  const stalePredecessor = { pid: 41, lastCycleAt: '2026-12-08T07:00:00.000Z' };

  assert.equal(isDemoLoopStartupGraceActive(stalePredecessor, {
    pid: 42, startedAt, now: startedAt + 15_000, maxAgeMs,
  }), true);
  assert.equal(isDemoLoopStartupGraceActive(stalePredecessor, {
    pid: 42, startedAt, now: startedAt + maxAgeMs + 1, maxAgeMs,
  }), false, 'a child that never publishes its own heartbeat must still be treated as hung');
  assert.equal(isDemoLoopStartupGraceActive({ pid: 42, lastCycleAt: '2026-12-08T07:00:00.000Z' }, {
    pid: 42, startedAt, now: startedAt + 15_000, maxAgeMs,
  }), false, 'an owned stale heartbeat must not receive startup grace');
});