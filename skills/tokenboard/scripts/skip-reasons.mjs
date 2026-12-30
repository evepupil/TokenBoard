// The names a hook run records when it declines to sync. They exist in two places that must agree:
// the producer (`coordinator.mjs`, one per skip path) and the consumer (`status.mjs`, which decides
// which names may be printed in a report that operators paste into issues).
//
// Keeping them here rather than as literals at each site is the point: one place to add a name, and
// the report's whitelist is derived instead of copied.
//
// What the guard actually catches, stated narrowly because an earlier version of this comment
// overclaimed it. It scans `coordinator.mjs` for `skippedReason: <value>` in object-literal position
// and requires the value to be `skipReasons.<key>`. So it catches: a bare literal at such a site, a
// reference to a key that does not exist (which resolves to `undefined` and loses the field), and a
// declared name no producer emits.
//
// It does not catch a reason set some other way — `result.skippedReason = 'device-drained'`, or a
// value imported from elsewhere and assigned. Both were measured: each left the suite green
// (56/56 and 129/129). Those forms would need a producer function that validates its argument, which
// is a wider change than this wave; until then this is a reminder-level guard for the dominant
// spelling, not a proof that every emitted name is registered. The behavioural counterpart —
// a name reaching `/state/last-run.json` — exists for one branch
// (`no-pending-signal`) and is the only place the property is actually demonstrated.
//
// Frozen, and exported as a predicate plus a frozen list rather than a live `Set`: an imported
// mutable Set is the redaction whitelist, and one `.add()` call by any importer would widen what the
// report echoes.
export const skipReasons = Object.freeze({
  // A scheduled run already collected this source after the signal was queued.
  scheduledCovered: 'scheduled-covered',
  // The trigger landed inside the window around a scheduled run.
  scheduledWindow: 'scheduled-window',
  // Too soon since the last successful collection.
  cooldown: 'cooldown',
  // The host is out of memory, swapping, stalled on I/O, or saturated on load.
  resourcePressure: 'resource-pressure',
  // A previous run failed in a way a rerun would repeat.
  failureBackoff: 'failure-backoff',
  // Another run still holds the sync lock after the wait budget.
  lockTimeout: 'lock-timeout',
  // This run waited for another to finish and found the signal queue empty by then.
  noPendingSignal: 'no-pending-signal'
})

export const knownSkipReasons = Object.freeze(Object.values(skipReasons))

const byName = new Set(knownSkipReasons)

// Strict on purpose: run-log values are attacker-controlled, so anything that is not exactly one of
// these strings is not a name the report may print.
export function isKnownSkipReason(value) {
  return typeof value === 'string' && byName.has(value)
}
