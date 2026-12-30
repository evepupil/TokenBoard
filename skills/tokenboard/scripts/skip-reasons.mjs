// The names a hook run records when it declines to sync. They exist in two places that must agree:
// the producer (`coordinator.mjs`, one per skip path) and the consumer (`status.mjs`, which decides
// which names may be printed in a report that operators paste into issues).
//
// Keeping them here rather than as literals at each site is the point. When they were literals plus a
// hand-copied whitelist, the only thing linking the two was a text scan in a test, and a scan sees
// exactly the spelling it was written for: `skippedReason: someVariable`, or a name hoisted into a
// local const, drifts silently and the report degrades that reason into `other` while still looking
// healthy. Producers now have to name this module, and `skip-reasons.test.mjs` fails any site that
// does not.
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
