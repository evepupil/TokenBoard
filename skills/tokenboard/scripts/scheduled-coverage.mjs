import { readScheduledSyncState, scheduledSyncStatePath } from './scheduled-sync-state.mjs'

// Batch C4 support: does a scheduled sync that finished after a hook signal was requested
// already cover that source?
//
// The coordinator suppresses hook triggers inside the scheduled-run window because the
// scheduled run collects the same usage moments later. The queued signal is then covered by
// that run — and once it is, the signal must not shape a later trailing retry either: the
// signal asks for a scan that already happened, and honouring it after the window (or after
// a lock/cooldown delay pushed the retry past it) starts the duplicate scan the window
// existed to avoid.
//
// The decision may not be made from the scheduled task's exit code alone. It records
// `success` even when the upload was paused — a paused upload keeps its rows in the
// collector's pending cursors, so the scan still happened and the data is not lost — but a
// run can also exit 0 after skipping a source or after being deferred to a scheduled retry
// that is still in flight. What is checked instead is the per-source state file the
// scheduled sync writes (`scheduled-sync-state.<source>.json`, or the plain `all` file for
// a full run):
//
//   - status `success` — no `running`, no `deferred` (a hand-off, not a completion), and no
//     `failed` (a failed run may still have collected the source, but that cannot be told
//     apart from one that never reached it; a duplicate scan is the accepted cost)
//   - the file's own `source` field matches the file it was read from
//   - neither column marks the requested source as skipped or pruned this round:
//     `degradedSources` means the source delivered nothing (`degradedRequestedSource`, which the
//     starvation clock also uses), and `partialSources` means a bounded walk passed over items of it (a directory, or logs it could not read)
//     (`prunedOrSkippedRequestedSource`). Coverage uses the union of the two: a pruned region is
//     exactly what the queued hook still owes, while the starvation clock deliberately credits the
//     delivered round to avoid a scan storm.
//     The `partialSources` half of that test is only as good as the client that wrote the row, and
//     that boundary is a released version now: v0.11.0 is the first client that prints the
//     `Partial <source> source: scan gap (…)` line, so an empty list reads as "watched, nothing
//     pruned" only on v0.11.0 or newer. On v0.10.0 and earlier no such line exists, the empty list
//     means "nobody reported", and a round that in fact pruned still looks covered here. The
//     version-capability gate that would tell the two apart from the row itself is still not
//     implemented (see `docs/specs/go-client-spec.md` §3 item 5).
//   - the request predates the run's start (`requestedAt <= startedAt`): a signal that
//     arrived while the run was already scanning may describe sessions written after that
//     scan began, and only the run *started after* the request is guaranteed to include it
//   - an explicit `completedAt` no earlier than `startedAt`, no later than now, and no more
//     than a day old (the state file is overwritten every run, so an old completion is not
//     evidence)
//
// Every uncertain answer — no file, an unreadable file, a malformed timestamp, a clock
// behind the request — means *not covered*, so the hook run proceeds. That direction costs
// a duplicate scan at worst; the opposite direction loses the hook's sync.
export const maximumCoverCompletionAgeMs = 24 * 60 * 60_000

export function sourceCoveredByScheduledRun({ stateDir, source, requestedAt, now = Date.now, readFile }) {
  if (typeof stateDir !== 'string' || !stateDir) return false
  if (typeof source !== 'string' || !source) return false
  const requestedMs = Date.parse(requestedAt)
  // An unknown request age can never be shown to be covered.
  if (!Number.isFinite(requestedMs)) return false
  const current = typeof now === 'function' ? now() : now
  if (!Number.isFinite(current)) return false
  const runtime = typeof readFile === 'function' ? { readFile } : undefined
  for (const candidate of scheduledStateSources(source)) {
    let state
    try {
      state = readScheduledSyncState(scheduledSyncStatePath(stateDir, candidate), runtime)
    } catch {
      // An unreadable candidate (EACCES, EIO) is "not covered" for this file; the other
      // candidate may still answer, and failing the hook over C4's input would turn a
      // bookkeeping problem into a missed sync.
      continue
    }
    if (!state || state.status !== 'success') continue
    if (state.source !== candidate) continue
    if (prunedOrSkippedRequestedSource(state, source)) continue
    if (!coversRequestedSignal(state, requestedMs, current)) continue
    return true
  }
  return false
}

// The same row, asked a different question: when did a scheduled run last verifiably collect this
// source? The coverage gate asks "was this signal already handled", which needs the request time;
// the resource-pressure gate asks "has anything been collected lately", which does not. Everything
// else is deliberately shared, because a scheduled round is only evidence of a scan under the same
// conditions: finished (`success`, not `running`/`deferred`/`failed`), naming itself consistently,
// not skipping the source we care about, and recent enough to still be the newest word on it —
// the state file is overwritten every run, so an old completion proves nothing (same bound as
// age bound the caller passes in.
//
// This exists so starvation is measured against *all* collection, not only the hook path's.
// `last-success.json` is written by `coordinator.mjs` alone, and the scheduled sync never passes
// through the coordinator: on an install where the nightly run works, a hook that judged staleness
// from the hook checkpoint alone would consider itself starved forever and keep taking waived
// scans that the schedule has already made redundant.
export function lastVerifiedScheduledCollectMs({ stateDir, source, maxAgeMs, now = Date.now, readFile } = {}) {
  if (typeof stateDir !== 'string' || !stateDir) return undefined
  if (typeof source !== 'string' || !source) return undefined
  // The caller supplies how far back a completion still counts, and a missing bound yields no
  // evidence rather than falling back to the coverage window. `maximumCoverCompletionAgeMs` answers
  // "did this round already cover that queued signal", which is a different question from "is this
  // collection recent enough to count against the starvation window": sharing one constant made the
  // 48h window behave as 24h and left no knob that could raise it back.
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return undefined
  const current = typeof now === 'function' ? now() : now
  if (!Number.isFinite(current)) return undefined
  const runtime = typeof readFile === 'function' ? { readFile } : undefined
  let latest
  for (const candidate of scheduledStateSources(source)) {
    let state
    try {
      state = readScheduledSyncState(scheduledSyncStatePath(stateDir, candidate), runtime)
    } catch {
      continue
    }
    if (!state || state.status !== 'success') continue
    if (state.source !== candidate) continue
    if (degradedRequestedSource(state, source)) continue
    if (typeof state.completedAt !== 'string') continue
    const startedMs = Date.parse(state.startedAt)
    const completedMs = Date.parse(state.completedAt)
    if (!Number.isFinite(startedMs) || !Number.isFinite(completedMs)) continue
    if (completedMs < startedMs) continue
    if (completedMs > current) continue
    if (current - completedMs > maxAgeMs) continue
    if (latest === undefined || completedMs > latest) latest = completedMs
  }
  return latest
}

// The shape this catches is a row that recorded `success` while naming the requested source as
// skipped. It is reachable rather than theoretical: `buildSyncInvocation` injects
// `TOKENBOARD_FAIL_ON_SOURCE_ERROR` through `onlyWhenUnset`, which keys on the *name*, so an
// environment that already carries that variable with any value other than `1` (an empty value
// included) leaves the collector in non-strict mode, where a claude-code/codex failure is recorded
// non-fatal and the round exits 0. Such a round never scanned that source, so it cannot be the run
// that covers the queued signal.
//
// Scope it honestly: a row that recorded `failed` was already refused three lines above
// (`status !== 'success'`), so a machine running in strict mode never credited a lost source here
// either. This closes the success branch only, and the cost is bounded the same way the rest of
// the gate is — a signal that arrived after the round started was never covered anyway
// (`requestedAt > startedAt`).
//
// The marker is per-source on purpose: the other twenty sources really were collected, and
// rejecting the whole row would turn one slow provider into a nightly re-scan of everything.
// Refusing this source costs one duplicate scan, which is the direction this gate is written to
// prefer; the opposite direction loses the hook's sync.
function listsSource(entries, source) {
  return (
    Array.isArray(entries) && entries.some((entry) => entry && typeof entry === 'object' && entry.source === source)
  )
}

// The starvation clock's question: did this round *not collect* the source at all? Only the
// degraded column answers that. Ruling G6 step 3 keeps partials out of it deliberately - a host whose
// walk is pruned every day still delivered most of the tree, and treating that as "no collection"
// would make it buy a multi-GB scan every waiver gap (worst case ~48/day): one form of starvation
// traded for a scan storm. Visibility is solved by reporting, not by raising the pass rate.
function degradedRequestedSource(state, source) {
  return listsSource(state.degradedSources, source)
}

// Coverage's question is wider: a round that skipped the source **or** passed over items of it (a
// cut directory, or logs it could not read) still owes that history. Crediting a pruned row would drop the queued signal for a part of the tree this
// machine has never read, which is permanent data loss wearing a green round; the accepted cost is
// one extra retry scan. The marker stays per-source, so the other twenty sources are unaffected.
function prunedOrSkippedRequestedSource(state, source) {
  // `partialOther` is the residue of a partial line this skill could not name - an unknown source
  // slug or an unknown category word from a newer client. It carries no source, so it cannot be
  // attributed to the requested one, and this gate's stated preference is the uncertain answer:
  // refuse the row (cost: one duplicate scan) rather than credit a round that says it passed over
  // history somewhere. The starvation clock deliberately keeps ignoring both partial columns.
  if (Number.isSafeInteger(state.partialOther) && state.partialOther > 0) return true
  return degradedRequestedSource(state, source) || listsSource(state.partialSources, source)
}

function coversRequestedSignal(state, requestedMs, nowMs) {
  if (typeof state.completedAt !== 'string') return false
  const startedMs = Date.parse(state.startedAt)
  const completedMs = Date.parse(state.completedAt)
  if (!Number.isFinite(startedMs) || !Number.isFinite(completedMs)) return false
  // Only a run that started after the request is guaranteed to have scanned it.
  if (requestedMs > startedMs) return false
  // Completion before start is a corrupt file, not evidence of a scan.
  if (completedMs < startedMs) return false
  // A completion after `now` is a clock inconsistency, not proof of coverage.
  if (completedMs > nowMs) return false
  if (nowMs - completedMs > maximumCoverCompletionAgeMs) return false
  return true
}

// `all` first: a full scheduled run covers every source, and it is the default (`config.source`
// is `all` unless changed), so the common case stops after one read.
function scheduledStateSources(source) {
  const candidates = ['all']
  if (source !== 'all') candidates.push(source)
  return candidates
}
