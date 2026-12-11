/** Pure watchdog checks for the DEMO loop supervisor. */
export function heartbeatAgeMs(heartbeat, now = Date.now()) {
  const lastCycleAt = Date.parse(heartbeat?.lastCycleAt ?? '');
  return Number.isFinite(lastCycleAt) ? Math.max(0, now - lastCycleAt) : Number.POSITIVE_INFINITY;
}

/** A child is healthy only after its own current PID has produced a recent heartbeat. */
export function isDemoLoopHeartbeatFresh(heartbeat, { pid, now = Date.now(), maxAgeMs }) {
  return heartbeat?.pid === pid && Number.isFinite(maxAgeMs) && maxAgeMs > 0 && heartbeatAgeMs(heartbeat, now) <= maxAgeMs;
}

/**
 * A predecessor heartbeat is not evidence that a freshly spawned child is
 * hung. Defer ownership enforcement until the new child has had one complete
 * watchdog window to publish its own heartbeat; once it does, freshness is
 * still checked strictly by PID and age.
 */
export function isDemoLoopStartupGraceActive(heartbeat, { pid, startedAt, now = Date.now(), maxAgeMs }) {
  return heartbeat?.pid !== pid
    && Number.isFinite(startedAt)
    && Number.isFinite(maxAgeMs)
    && maxAgeMs > 0
    && now - startedAt <= maxAgeMs;
}
