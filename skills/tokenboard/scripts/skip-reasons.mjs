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
// Its scope is narrow in two directions, and both are measured rather than assumed.
//
// Files: it scans `coordinator.mjs` only. `scheduled-retry.mjs` writes `skippedReason` with raw
// literals too — five sites, two distinct names (`active-retry` at :418/:425/:443,
// `active-legacy-retry` at :438/:456) — and none of them is covered here. Folding that file in means
// deciding whether retry-phase labels belong in the same set as hook skip reasons, which is a separate
// call, not an oversight to paper over by adding two names.
//
// Shapes: it catches a bare literal in object position, a reference to a key that does not exist, and
// a declared name no producer emits. It does not catch a reason assigned some other way —
// `result.skippedReason = 'device-drained'`, or a value imported and then assigned. Both were measured:
// each left the suite green (56/56, 129/129). Those need a producer function that validates its
// argument, which is wider than this wave. So this is a reminder-level guard over the dominant
// spelling, not a proof that every emitted name is registered. The behavioural counterpart — a name
// reaching `/state/last-run.json` — is demonstrated for `no-pending-signal`,
// `hard-signals-unreadable` and `waiver-unavailable`, and not for the rest.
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
  noPendingSignal: 'no-pending-signal',
  // A hard probe (memory / swap / io) answered without producing a reading, so the machine cannot be
  // certified healthy and the soft waiver must not fire. Distinct from `resource-pressure` so an
  // operator can tell "the host is under pressure" from "we could not tell".
  hardSignalsUnreadable: 'hard-signals-unreadable',
  // The run was starved enough to warrant a waiver, but the waiver budget could not be written, so
  // granting it would mean an unbounded number of scans. Reported rather than folded into
  // `resource-pressure`: a read-only state directory is a different problem to diagnose.
  waiverUnavailable: 'waiver-unavailable'
})

export const knownSkipReasons = Object.freeze(Object.values(skipReasons))

const byName = new Set(knownSkipReasons)

// Strict on purpose: run-log values are attacker-controlled, so anything that is not exactly one of
// these strings is not a name the report may print.
export function isKnownSkipReason(value) {
  return typeof value === 'string' && byName.has(value)
}
