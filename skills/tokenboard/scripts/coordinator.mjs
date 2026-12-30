import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { acquireLock, releaseLock, waitForLock } from './coordinator-lock.mjs'
import {
  acknowledgeCoveredSignalSource,
  acknowledgeSignalSource,
  hasQueuedSignalEntry,
  appendSignal,
  drainSignalSources,
  readSignalRequestTimes,
  readSignalSources
} from './coordinator-signal.mjs'
import { cleanStateDirPath } from './config.mjs'
import { errorMessage } from './error-message.mjs'
import { currentProcessStartIdentity, probeProcessStartIdentity } from './process-liveness.mjs'
import {
  lastVerifiedScheduledCollectMs,
  sourceCoveredByScheduledRun as scheduledRunCoversSource
} from './scheduled-coverage.mjs'
import { isWithinScheduleWindow, scheduleDayCandidate } from './schedule.mjs'
import { skipReasons } from './skip-reasons.mjs'
import { resolveStarvationAttemptGapMs, resolveStarvationWindowMs } from './resource-pressure.mjs'

const defaultLockTimeoutMs = 60_000
const defaultLockTimeoutRetryDelayMs = 60_000
// A transient failure is retried out of process, and each retry is itself a hook-style run that
// can fail the same way. A collector lock held by a long scan (a full claude scan runs 20-68s on
// a large history) is released before the first retry lands, so one retry is the normal case;
// this cap is for the pathological one — a live process that keeps the lock for far longer — so
// the chain stops instead of pacing a failing sync every ~95s forever. The sources stay in the
// signal queue and the scheduled sync covers them.
const defaultMaxTransientRetries = 3
const defaultMaxFollowUps = 0
const defaultMaxRunLogs = 1_024

// The cooldown exists to stop a burst of triggers from turning into a burst of syncs.
// Its input is a checkpoint another process wrote, so it can be missing, truncated, or
// otherwise unreadable. Treating that as "no cooldown" silently disables debouncing
// exactly when the state directory is already suspect, and the run then syncs on every
// trigger. Every other unreadable-state path here (lock release, checkpoint write,
// state directory symlink) raises, so this one does too rather than degrading quietly.
class UnreadableCooldownCheckpointError extends Error {
  constructor(cause, path) {
    super(errorMessage(cause))
    this.name = 'UnreadableCooldownCheckpointError'
    this.cause = cause
    this.path = path
  }

  withCleanupFailure(cleanupError) {
    const combined = new AggregateError(
      [this.cause, cleanupError],
      `${this.message}; sync lock release failed: ${errorMessage(cleanupError)}`
    )
    return new UnreadableCooldownCheckpointError(combined, this.path)
  }
}

class SuccessfulSyncCheckpointError extends Error {
  constructor(cause, completedResult) {
    super(errorMessage(cause))
    this.name = 'SuccessfulSyncCheckpointError'
    this.cause = cause
    this.completedResult = completedResult
  }

  withCleanupFailure(cleanupError) {
    const combined = new AggregateError(
      [this.cause, cleanupError],
      `${this.message}; sync lock release failed: ${errorMessage(cleanupError)}`
    )
    return new SuccessfulSyncCheckpointError(combined, this.completedResult)
  }
}

class CompletedSyncPostProcessError extends Error {
  constructor(cause, completedResult) {
    super(errorMessage(cause))
    this.name = 'CompletedSyncPostProcessError'
    this.cause = cause
    this.completedResult = completedResult
  }

  withCleanupFailure(cleanupError) {
    return new CompletedSyncPostProcessError(
      new AggregateError(
        [this.cause, cleanupError],
        `${this.message}; sync lock release failed: ${errorMessage(cleanupError)}`
      ),
      this.completedResult
    )
  }
}

class CompletedSyncCleanupError extends CompletedSyncPostProcessError {
  constructor(cause, completedResult) {
    super(cause, completedResult)
    this.name = 'CompletedSyncCleanupError'
  }
}

export function coordinatedSync(trigger, options) {
  const runtime = buildRuntime(options)
  const startedAtMs = runtime.now()
  const result = baseResult(trigger, startedAtMs)
  // Private from the start. The mode is pinned rather than left to the umask: the hook path
  // runs from an interactive shell, where the umask is normally 022, and everything written
  // below here — the run logs, the sync checkpoint, the lock — belongs to this user alone.
  // (`sync.mjs` also chmods this directory, but only once a sync actually runs, which is too
  // late for a run that fails before reaching it.)
  ensurePrivateDirectory(runtime, runtime.stateDir)

  let completed
  let checkpointError
  let hasCheckpointError = false
  try {
    completed = runCoordinator(trigger, runtime, result)
  } catch (error) {
    const failedResult =
      error instanceof SuccessfulSyncCheckpointError || error instanceof CompletedSyncPostProcessError
        ? error.completedResult
        : result
    completed = { ...failedResult, error: errorMessage(error) }
    if (error instanceof SuccessfulSyncCheckpointError || error instanceof UnreadableCooldownCheckpointError) {
      hasCheckpointError = true
      checkpointError = error.cause instanceof Error ? error.cause : error
    }
  }
  writeRunLog(completed, startedAtMs, runtime)
  if (hasCheckpointError) throw checkpointError
  return completed
}

function runCoordinator(trigger, runtime, result) {
  const lockPath = join(runtime.stateDir, 'sync.lock')
  const lock = acquireCoordinatorLock(lockPath, trigger, runtime, result)
  if (lock.result) {
    if (lock.acquired) releaseLock(lockPath, runtime, lock.owner)
    return lock.result
  }

  let coordinatorError
  let completedResult
  try {
    const pendingSources = readSignalSources(runtime)
    if (lock.waited && pendingSources.length === 0) {
      return { ...result, waitedForLock: true, skippedSync: true, skippedReason: skipReasons.noPendingSignal }
    }
    let syncSources = mergeSources(pendingSources, [trigger.source])
    // A scheduled run that finished after the request already collected a source — whether
    // the hook trigger now lands inside the window or in a trailing worker after it. Drop
    // those sources from everything below (the skip paths would otherwise re-queue them
    // from `pendingSources`); a duplicate scan costs a multi-GB ccusage run for nothing.
    const coveredSet = new Set()
    // The request time a source was judged on. A source already covered is not judged
    // again for the *same* request, but a newer request is a different question: a hook
    // can queue one between the gate's read and its exit, and the source name alone must
    // not stand in for the request identity.
    const judgedAt = new Map()
    for (let pass = 0; ; pass += 1) {
      const requestTimes = readSignalRequestTimes(runtime)
      for (const source of [...syncSources]) {
        // A canonical entry that reappears after an earlier pass was written after the
        // claim that removed it: it is a new request whatever its timestamp says, and a
        // backward clock step must not be able to make it look covered.
        if (pass > 0 && hasQueuedSignalEntry(runtime, source)) {
          coveredSet.delete(source)
          judgedAt.delete(source)
          continue
        }
        const judgedMs = judgedAt.get(source)
        if (judgedMs !== undefined) {
          const currentMs = Date.parse(requestTimes.get(source))
          // An entry that carries no parseable time — or a source that reappeared only
          // through its recovery journal or a retained legacy drain file, with no dated
          // active entry left — is a request whose age is unknown. The first judgement
          // never treats an undatable request as covered; the re-read must not quietly
          // reinstate coverage it would have refused.
          if (!Number.isFinite(currentMs)) {
            coveredSet.delete(source)
            judgedAt.delete(source)
            continue
          }
          if (currentMs <= judgedMs) continue
          coveredSet.delete(source)
          judgedAt.delete(source)
        }
        const requestedAt = requestTimes.get(source)
        if (!sourceCoveredByScheduledRun(runtime, source, requestedAt)) continue
        // Drop the queue entry too: the gate runs before `runLockedCycles`, whose drain
        // re-reads the queue and would otherwise scan the covered source anyway. The claim is
        // atomic, so a hook that replaced the entry meanwhile keeps its newer request — and
        // that source is then *not* covered for this run.
        const disposition = acknowledgeCoveredSignalSource(runtime, source, requestedAt)
        if (disposition === 'kept') continue
        coveredSet.add(source)
        judgedAt.set(source, Date.parse(requestedAt))
        const index = pendingSources.indexOf(source)
        if (index >= 0) pendingSources.splice(index, 1)
      }
      syncSources = syncSources.filter((source) => !coveredSet.has(source))
      if (syncSources.length > 0) break
      // A hook that enqueued while the gate ran saw this worker holding the dispatch lock
      // and did not spawn its own, so exiting here would strand that signal until the next
      // external trigger — the freshness the hook exists for. Re-read the queue (bounded)
      // and judge the late arrivals rather than exiting on the first empty answer. The
      // re-read is not filtered by `coveredSet`: a source judged covered may have queued a
      // *newer* request since, and the fresh request time decides that (the claim is atomic,
      // so a stale entry cannot masquerade as the new one).
      if (pass >= 2) break
      const lateSources = readSignalSources(runtime)
      if (lateSources.length === 0) break
      for (const source of lateSources) if (!pendingSources.includes(source)) pendingSources.push(source)
      syncSources = lateSources
    }
    if (syncSources.length === 0) {
      // A hook landing between this read and the lock release is not scanned by this run;
      // its signal stays queued for the next hook-triggered worker (any source's hook
      // merges the whole queue). Its data is never at risk — hook signals carry only the
      // source name. A later hook landing inside a scheduled window books a window retry
      // for it (this exit books nothing); if a scheduled run has covered the request by
      // then, that retry's gate claims it — one extra wake, no rescan.
      return {
        ...result,
        waitedForLock: lock.waited,
        skippedSync: true,
        skippedReason: skipReasons.scheduledCovered
      }
    }
    const remainingMs = cooldownRemainingMs(runtime)
    // A transient retry is outside the cooldown's purpose: the cooldown exists to
    // avoid re-scanning usage another run just collected, but these sources were
    // *not* collected — the previous attempt lost the collector lock. Honouring the
    // cooldown here would stretch the documented one-minute retry into a wait of up
    // to the full cooldown window, so the retry chain skips this gate.
    if (remainingMs > 0 && !(numberOrDefault(runtime.transientAttempts, 0) > 0)) {
      return skipForCooldown({ trigger, runtime, result, pendingSources, syncSources, remainingMs, lock, coveredSet })
    }
    // Checked after the cooldown because it is the same decision: a skipped
    // trigger has to leave its source queued, and that is what `keepCooldownTrigger`
    // already does. The scheduled run scans `config.source` — `all` by default — so it
    // collects the same usage the skipped hook would have; the queued signal is left
    // for the next hook run to acknowledge. Skipping here only avoids a second full
    // ccusage scan minutes before or after the scheduled one.
    // One clock reading for both the window test and the deadline: two reads can straddle
    // the window's right edge (12:29:59.999 inside, 12:30:00.000 outside) and then the
    // deadline finds no containing span and books nothing, stranding the signal.
    const nowMs = runtime.now()
    if (isInsideScheduledWindow(runtime, nowMs)) {
      const trailingSources = keepCooldownTrigger(trigger, runtime, pendingSources, syncSources, coveredSet)
      return skippedForScheduledWindow({ trigger, runtime, result, lock, trailingSources, now: nowMs })
    }
    // A scan costs 4.6-7.6 GB of resident memory. On a machine that is already out of memory
    // or swapping, it runs many times longer and can still fail on the way out (2026-11-24:
    // a 26.4-minute hook run died on a TLS handshake timeout under 37.9 GB compressed memory,
    // with the upload unacknowledged). The source is queued exactly like a cooldown skip and
    // the scheduled sync — which never passes through here — is the backstop. No trailing
    // retry is scheduled: under sustained pressure it would only re-probe and re-skip, and the
    // next real trigger re-evaluates anyway.
    // The gate is told how long this machine has gone without collecting, from the same
    // checkpoint the cooldown above uses, so a soft-only breach (load) cannot starve the hook
    // forever the way it did on the reporting machine between 2026-12-26 and 12-30. The probe
    // decides the trade; this side only supplies the state it cannot see.
    const staleAfterMs = resolveStarvationWindowMs(runtime.env)
    const attemptGapMs = resolveStarvationAttemptGapMs(runtime.env)
    const lastAttemptMs = lastStarvationAttemptMs(runtime)
    const waiverBudgetOpen = lastAttemptMs === null || runtime.now() - lastAttemptMs >= attemptGapMs
    const pressure = runtime.resourcePressure
      ? runtime.resourcePressure({
          lastCollectionMs: lastCollectionMs(runtime, trigger.source, staleAfterMs),
          nowMs: runtime.now(),
          staleAfterMs,
          waiverBudgetOpen
        })
      : null
    if (pressure?.pressured) {
      keepCooldownTrigger(trigger, runtime, pendingSources, syncSources, coveredSet)
      // `hard-evidence-missing` is the probe saying "I could not tell", not "the host is busy". It
      // keeps its own reason so `status.mjs` can count it separately: on the reporting machine the
      // darwin swap probe pointed at a path that does not exist, and every other platform move
      // would look identical to a healthy deferral under the shared `resource-pressure` name.
      // Keyed on the probe's own verdict rather than on the presence of the missing list, because
      // the two can coexist: memory genuinely at 4% *and* swap unreadable is a real hard deferral,
      // and reporting that as "unreadable" would hide the pressure that is actually there.
      const unreadable = pressure.reason === 'hard-evidence-missing'
      // Two explicit returns rather than a ternary on `skippedReason`: the drift guard recognises a
      // module reference only in that position, and routing the name through a local variable or a
      // conditional is precisely the shape it could not see.
      if (unreadable) {
        return {
          ...result,
          waitedForLock: lock.waited,
          skippedSync: true,
          skippedReason: skipReasons.hardSignalsUnreadable,
          hardEvidenceMissing: pressure.hardEvidenceMissing,
          resourcePressure: pressure.detail
        }
      }
      return {
        ...result,
        waitedForLock: lock.waited,
        skippedSync: true,
        skippedReason: skipReasons.resourcePressure,
        resourcePressure: pressure.detail,
        // Round 9 P2. The deferral here is caused by a real breach, but a second probe may still have
        // answered with nothing, and "not blocking an idle machine" was only ever agreed on the
        // condition that the blindness stays visible. Without this line a host with memory at 4% and a
        // dead swap reader reports `{"resource-pressure": N}` forever and the half-blind floor cannot
        // be found at all.
        ...(pressure.hardEvidenceMissing?.length ? { hardEvidenceMissing: [...pressure.hardEvidenceMissing] } : {})
      }
    }
    // Granting a waiver is a spend, not a free pass: the attempt is recorded before the scan starts,
    // so a run that dies on the lock, crashes, or never reaches the upload still costs the next hook
    // the gap. Without this the waiver feeds on itself — a failed waiver never writes the success
    // checkpoint, so the following run reads just as starved and the machine trades "never collects"
    // for "always scans".
    const starvationWaiver = pressure?.starved === true
    // The cooldown above is scoped to the last *success*. Without this check a failing upload
    // endpoint means every session-end trigger starts a fresh scan that fails again — on
    // 2026-11-24 one such run spent 26.4 minutes scanning and then timed out at upload, with
    // the cursor unacknowledged, and the next trigger would have repeated it. The source is
    // queued like every other skip. A run whose failures were all transient (a busy collector
    // lock) never writes this checkpoint, so the retry chain those schedule keeps its own
    // cadence; a mixed run does write it, and the transient retry waits with everything else
    // rather than re-scanning a source that just failed permanently.
    const failureRemainingMs = failureBackoffRemainingMs(runtime)
    if (failureRemainingMs > 0) {
      keepCooldownTrigger(trigger, runtime, pendingSources, syncSources, coveredSet)
      return {
        ...result,
        waitedForLock: lock.waited,
        skippedSync: true,
        skippedReason: skipReasons.failureBackoff,
        failureBackoffRemainingMs: failureRemainingMs
      }
    }

    // Spend the waiver only once the run is actually going to scan. Recording it above the
    // failure-backoff gate let an endpoint outage burn a 30-minute budget on a run that never
    // started, which is the cost of the waiver without any of its collection.
    if (starvationWaiver && !recordStarvationAttempt(runtime)) {
      // No budget record means no bound, and an unbound waiver is 60 scans an hour rather than 2.
      // Refusing the waiver is the safe direction: a state directory that cannot be written is also
      // one where the success checkpoint, the cursors and the run log cannot be written, so the scan
      // this would buy could not be recorded or acknowledged either. The cost is that a transient
      // write error closes the waiver channel until writes come back — acceptable next to the
      // alternative, and it is visible as its own skip reason rather than silent.
      keepCooldownTrigger(trigger, runtime, pendingSources, syncSources, coveredSet)
      return {
        ...result,
        waitedForLock: lock.waited,
        skippedSync: true,
        skippedReason: skipReasons.waiverUnavailable,
        starvationAttemptError: runtime.starvationAttemptError,
        // By construction a waiver is only ever *sought* when the hard signals all answered (the
        // probe refuses it first, under `hard-signals-unreadable`), so this list is empty here today.
        // Carried anyway: SKILL.md promises users that the signal name is reported on a refusal, and
        // that should hold by construction rather than by a reach argument the next refactor voids.
        ...(pressure?.hardEvidenceMissing?.length ? { hardEvidenceMissing: [...pressure.hardEvidenceMissing] } : {})
      }
    }

    const completed = {
      ...result,
      ...runLockedCycles(trigger, runtime, syncSources, lock.owner.token),
      waitedForLock: lock.waited,
      ...(starvationWaiver ? { starvationWaiver: true } : {}),
      // R4-2 visibility: since a blind probe no longer blocks an idle machine, the only way to learn
      // that this host's floor is not answering is to record it on the run that went ahead anyway.
      ...(pressure?.hardEvidenceMissing?.length ? { hardEvidenceMissing: [...pressure.hardEvidenceMissing] } : {})
    }
    completedResult = completed
    writeFailureCheckpoint(completed, runtime)
    writeSuccessfulSyncCheckpoint(completed, runtime)
    return scheduleTransientRetries(trigger, runtime, scheduleDeferredFollowUps(trigger, runtime, completed))
  } catch (error) {
    coordinatorError =
      completedResult && !(error instanceof SuccessfulSyncCheckpointError)
        ? new CompletedSyncPostProcessError(error, completedResult)
        : error
    throw coordinatorError
  } finally {
    if (lock.acquired) {
      try {
        releaseLock(lockPath, runtime, lock.owner)
      } catch (error) {
        // The release runs on the way out of *every* failure, so a cleanup error here is a
        // secondary symptom and must never displace the primary one. It must not change the
        // outcome either: `coordinatedSync` decides whether to rethrow the hook's fail-closed
        // error by testing the thrown error's class, so replacing an
        // `UnreadableCooldownCheckpointError` with a bare cleanup error turned a failing hook
        // into a successful one — fail-closed became fail-open.
        if (coordinatorError) throw withCleanupFailure(coordinatorError, error)
        // Reached only when the run itself returned: the sync succeeded and only the release
        // failed, so there is no primary error to keep.
        if (completedResult) throw new CompletedSyncCleanupError(error, completedResult)
        throw error
      }
    }
  }
}

// Errors that carry a completed result — and the cooldown checkpoint error, whose class is
// what `coordinatedSync` tests — have their own `withCleanupFailure`, which rebuilds the same
// type. Anything else is combined generically; the message leads with the primary so a log
// line still says what actually failed.
function withCleanupFailure(primary, cleanupError) {
  if (typeof primary.withCleanupFailure === 'function') return primary.withCleanupFailure(cleanupError)
  return new AggregateError(
    [primary, cleanupError],
    `${errorMessage(primary)}; sync lock release failed: ${errorMessage(cleanupError)}`
  )
}

function acquireCoordinatorLock(lockPath, trigger, runtime, result) {
  const owner = acquireLock(lockPath, runtime)
  if (owner) {
    return { acquired: true, owner, waited: false, result: null }
  }

  appendSignal(runtime, trigger)
  const wait = waitForLock(lockPath, runtime)
  if (!wait.acquired) {
    const trailingSources = [trigger.source]
    const trailingDelayMs = lockTimeoutRetryDelayMs(runtime)
    const trailingScheduled = scheduleTrailingSources(trigger, trailingSources, runtime, trailingDelayMs)
    return {
      acquired: false,
      waited: true,
      result: {
        ...result,
        waitedForLock: true,
        skippedSync: true,
        skippedReason: skipReasons.lockTimeout,
        error: wait.error || 'lock timeout',
        trailingScheduled,
        ...(trailingScheduled ? { trailingDelayMs } : {}),
        trailingSources
      }
    }
  }

  return {
    acquired: true,
    owner: wait.owner,
    waited: true,
    result: null
  }
}

function skipForCooldown({ trigger, runtime, result, pendingSources, syncSources, remainingMs, lock, coveredSet }) {
  if (pendingSources.length === 0 && runtime.trailingProcess) {
    return cooldownResult({ result, lock, remainingMs, trailingScheduled: false, trailingSources: [] })
  }
  const trailingSources = keepCooldownTrigger(trigger, runtime, pendingSources, syncSources, coveredSet)
  return cooldownResult({
    result,
    lock,
    remainingMs,
    trailingScheduled: scheduleTrailingSources(trigger, trailingSources, runtime, remainingMs),
    trailingSources
  })
}

// Sources that reach this point are the ones the coverage gate did not drop: no scheduled
// run has finished after their request. Book one trailing retry at a deadline the window
// itself defines — the scheduled run is still expected to finish before then, and that
// run's own state file (checked as the worker's gate) is what stops the retry from
// re-scanning a source it covered.
function skippedForScheduledWindow({ trigger, runtime, result, lock, trailingSources, now }) {
  const delayMs = scheduleWindowTrailingDelayMs(runtime, now)
  // A zero deadline means there is no gap to wake into (an all-day merged window or no
  // usable clock): booking a retry at 0 ms would land immediately inside the same window.
  const scheduled =
    trailingSources.length > 0 &&
    delayMs > 0 &&
    runtime.scheduleTrailing({ ...trigger, source: trailingSources[0] }, delayMs)
  return {
    ...result,
    waitedForLock: lock.waited,
    skippedSync: true,
    skippedReason: skipReasons.scheduledWindow,
    ...(scheduled ? { trailingScheduled: true, trailingDelayMs: delayMs } : {}),
    trailingSources
  }
}

// Wait until the window closes before re-scanning what the scheduled run might have
// missed. The deadline is the end of the (possibly merged) window span containing now:
// 12:05 in the 12:00 window wakes at 12:30, 8:45 wakes at 9:30, and a 23:50 trigger wakes
// at 00:30. Spans are built on their own local calendar day and merged, which keeps the
// wall-clock time right across daylight-saving switches and collapses overlapping
// configured windows.
function scheduleWindowTrailingDelayMs(runtime, now = runtime.now()) {
  const window = runtime.scheduleWindow
  if (!window?.times?.length || !Number.isFinite(window.windowMs) || window.windowMs <= 0) return 0
  const current = new Date(now)
  const spans = []
  for (const time of window.times) {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(time).trim())
    if (!match) continue
    // Look well past the transition: a clock shift can make the days around it look
    // contiguous while a real gap appears a few days on (a 13-hour half-width window under
    // Antarctica/Casey's three-hour shift opens one three days out), and the horizon test
    // below is only honest when the gap would have shown up inside the enumeration.
    for (let dayOffset = -3; dayOffset <= 10; dayOffset += 1) {
      const scheduled = scheduleDayCandidate(now, dayOffset)
      scheduled.setHours(Number(match[1]), Number(match[2]), 0, 0)
      spans.push([scheduled.getTime() - window.windowMs, scheduled.getTime() + window.windowMs])
    }
  }
  spans.sort((left, right) => left[0] - right[0])
  const merged = []
  for (const span of spans) {
    const previous = merged[merged.length - 1]
    if (previous && span[0] <= previous[1]) previous[1] = Math.max(previous[1], span[1])
    else merged.push([...span])
  }
  const containing = merged.find(([start, end]) => now >= start && now < end)
  if (!containing) return 0
  // A containing span that has merged into the last enumerated one runs on past the
  // horizon (the configuration repeats daily), so there is no gap to wake into inside it.
  // Booking its end would land in the next window and re-arm the chain forever. This is a
  // horizon test, not a span-length test: hourly slots with a real daily gap also produce
  // a >24h span (across a 23-hour daylight-saving day the gap can vanish entirely), and
  // those still deserve their wake-up at the gap.
  if (containing === merged[merged.length - 1]) return 0
  return Math.max(0, containing[1] - now)
}

// The request time rides on the queue entry, not on the trigger: a trailing worker is
// spawned from a skip, and the signal it is retrying may have been queued long before.
function sourceCoveredByScheduledRun(runtime, source, requestedAt) {
  return scheduledRunCoversSource({
    stateDir: runtime.stateDir,
    source,
    requestedAt,
    now: runtime.now,
    readFile: runtime.readFile
  })
}

// A source the coverage gate just judged covered must not be re-queued by a skip path —
// re-appending it would stamp it with the current time and hand it a fresh scan the gate
// had just ruled out.
function keepCooldownTrigger(trigger, runtime, pendingSources, syncSources, coveredSet = new Set()) {
  if (coveredSet.has(trigger.source)) return syncSources
  if (pendingSources.length === 0) {
    appendSignal(runtime, trigger)
    return syncSources
  }
  if (!pendingSources.includes(trigger.source)) {
    appendSignal(runtime, trigger)
    return mergeSources(syncSources, [trigger.source])
  }
  return syncSources
}

function cooldownResult({ result, lock, remainingMs, trailingScheduled, trailingSources }) {
  return {
    ...result,
    waitedForLock: lock.waited,
    skippedSync: true,
    skippedReason: skipReasons.cooldown,
    cooldownRemainingMs: remainingMs,
    trailingScheduled,
    ...(trailingScheduled ? { trailingDelayMs: remainingMs } : {}),
    trailingSources
  }
}

function runLockedCycles(trigger, runtime, initialSources, lockToken) {
  const cycles = []
  let followUpCount = 0
  let hadFollowUp = false
  let error
  let deferredSources = []
  // Sources whose sync ended in a transient state (the collector could not take
  // `collector-run.lock` inside its window). They are failures for this run — nothing was
  // collected — but they are retryable, so the source also goes here and the caller schedules a
  // trailing retry instead of waiting for the next unrelated trigger to cover it. A provider that
  // genuinely failed never lands here: re-running it would fail identically and chain retries.
  const transientSources = new Set()
  const failedSources = new Set()
  let sources = initialSources.length > 0 ? initialSources : [trigger.source]

  while (true) {
    sources = mergeSources(sources, drainSignalSources(runtime))
    for (const source of sources) {
      const sourceTrigger = { ...trigger, source }
      try {
        const syncResult = runtime.executeSync(sourceTrigger, lockToken)
        acknowledgeSignalSource(runtime, source)
        cycles.push({
          source,
          result: syncResult
        })
        failedSources.delete(source)
        transientSources.delete(source)
      } catch (cause) {
        error ||= errorMessage(cause)
        failedSources.add(source)
        const transient = cause?.transient === true
        if (transient) transientSources.add(source)
        cycles.push({
          source,
          error: errorMessage(cause),
          ...(transient ? { transient: true } : {}),
          ...(cause?.diagnostics ? { diagnostics: cause.diagnostics } : {})
        })
      }
    }

    try {
      sources = readSignalSources(runtime)
    } catch (cause) {
      restoreFailedSources(trigger, runtime, failedSources)
      throw cause
    }
    if (sources.length === 0) break
    if (followUpCount >= runtime.maxFollowUps) {
      deferredSources = sources
      break
    }
    hadFollowUp = true
    followUpCount += 1
  }

  restoreFailedSources(trigger, runtime, failedSources)

  const transient = [...transientSources]
  return {
    hadFollowUp,
    followUpCount,
    skippedSync: false,
    cycles,
    ...(deferredSources.length > 0 ? { deferredSources } : {}),
    ...(transient.length > 0 ? { transientSources: transient } : {}),
    ...(error ? { error } : {})
  }
}

function restoreFailedSources(trigger, runtime, failedSources) {
  for (const source of failedSources) {
    appendSignal(runtime, { ...trigger, source })
  }
}

function mergeSources(left, right) {
  const merged = []
  const seen = new Set()
  for (const source of [...left, ...right]) {
    if (seen.has(source)) continue
    merged.push(source)
    seen.add(source)
  }
  return merged
}

function buildRuntime(options = {}) {
  if (typeof options.executeSync !== 'function') {
    throw new Error('coordinatedSync requires executeSync')
  }
  const processValue = options.process || process
  const env = options.env || process.env
  const platform = options.platform || process.platform
  const nodeVersion = options.nodeVersion || process.versions.node
  const readProcessStartIdentity = options.readProcessStartIdentity
  const runProcessIdentity = options.runProcessIdentity
  const configuredProcessStartIdentity =
    typeof options.processStartIdentity === 'string' && options.processStartIdentity
      ? options.processStartIdentity
      : undefined
  let processStartIdentity
  const getProcessStartIdentity = () => {
    if (processStartIdentity) return processStartIdentity
    processStartIdentity =
      configuredProcessStartIdentity ||
      (processValue === process || readProcessStartIdentity || runProcessIdentity
        ? currentProcessStartIdentity({
            pid: processValue.pid,
            platform,
            nodeVersion,
            readFile: options.readFile,
            readProcessStartIdentity,
            runProcessIdentity,
            ...(processValue === process
              ? {}
              : {
                  kill: processValue.kill?.bind(processValue)
                })
          })
        : undefined)
    return processStartIdentity
  }
  const hasCustomFileOps = Boolean(
    options.readFile || options.writeFile || options.unlink || options.exists || options.rename || options.link
  )
  return {
    stateDir: readStateDir(options),
    executeSync: options.executeSync,
    env,
    cooldownMs: numberOrDefault(options.cooldownMs, 300_000),
    // Zero disables it; `notify.mjs` resolves the env/config value and the validator there
    // allows an explicit 0 for exactly this.
    failureBackoffMs: numberOrDefault(options.failureBackoffMs, 0),
    scheduleWindow: options.scheduleWindow,
    lockTimeoutMs: numberOrDefault(options.lockTimeoutMs, defaultLockTimeoutMs),
    maxFollowUps: numberOrDefault(options.maxFollowUps, defaultMaxFollowUps),
    transientAttempts: numberOrDefault(options.transientAttempts, 0),
    maxTransientRetries: numberOrDefault(options.maxTransientRetries, defaultMaxTransientRetries),
    maxRunLogs: positiveIntegerOrDefault(options.maxRunLogs, defaultMaxRunLogs),
    trailingProcess: options.trailingProcess === true,
    version: options.version || 'unknown',
    now: options.now || Date.now,
    nodeVersion,
    platform,
    runTasklist: options.runTasklist,
    sleep: options.sleep || sleepSync,
    process: processValue,
    processStartIdentity: configuredProcessStartIdentity,
    getProcessStartIdentity,
    // Tests inject their own reader; in production this falls back to the real probe so
    // the orphan scan can tell a reused pid from the writer it was named for. The probe is
    // only reached for a pid that is already alive, which keeps it off the common path.
    readProcessStartIdentity:
      readProcessStartIdentity ||
      ((pid) =>
        probeProcessStartIdentity(pid, {
          platform,
          nodeVersion,
          readFile: options.readFile,
          runProcessIdentity
        })),
    runProcessIdentity,
    scheduleTrailing: options.scheduleTrailing || (() => false),
    // Only a caller that supplies a probe pays for one. `notify.mjs` wires the real probe in
    // its main block; tests and any other embedder get the pre-guard behaviour by default.
    resourcePressure: typeof options.resourcePressure === 'function' ? options.resourcePressure : null,
    mkdir: options.mkdir || mkdirSync,
    chmod: options.chmod || (hasCustomFileOps ? undefined : chmodSync),
    lstat: options.lstat || (hasCustomFileOps ? undefined : lstatSync),
    stat: options.stat || (hasCustomFileOps ? undefined : statSync),
    readFile: options.readFile || ((path) => readFileSync(path, 'utf8')),
    writeFile: options.writeFile || writeFileSync,
    readdir: options.readdir || (hasCustomFileOps ? undefined : readdirSync),
    listRunLogs: options.listRunLogs || (hasCustomFileOps ? undefined : readdirSync),
    rename: options.rename || (hasCustomFileOps ? undefined : renameSync),
    link: options.link || (hasCustomFileOps ? undefined : linkSync),
    unlink: options.unlink || unlinkSync,
    exists: options.exists || existsSync
  }
}

// `mkdir(..., { mode })` only applies the mode to a directory it actually creates. The state
// directory is created earlier by `writeConfig`, which passes no mode and so leaves it at the
// umask's default — 0755 under the interactive shell the hook path runs from. Chmodding after
// the mkdir is what makes the pinning hold for an already-existing directory, the same reason
// `sync.mjs` chmods rather than relying on the mode alone.
//
// A symlinked path is rejected the way `sync.mjs`'s `ensurePrivateStateDir` rejects it, for
// the same two reasons: chmod follows the link and would change the permissions of whatever
// it points at — a directory this same run then refuses to use — and a link substituted
// between checks is a write through an unexpected path. When `lstat` is unavailable (tests
// that inject custom file ops), the chmod is skipped along with it, matching how `readdir`
// and `rename` are already gated.
function ensurePrivateDirectory(runtime, path) {
  const inspect = typeof runtime.lstat === 'function' ? runtime.lstat : null
  if (inspect) {
    const before = safeLstat(inspect, path)
    if (before?.isSymbolicLink()) {
      throw new Error(`TokenBoard state directory must not be a symbolic link: ${path}`)
    }
  }
  runtime.mkdir(path, { recursive: true, mode: 0o700 })
  if (inspect) {
    const after = safeLstat(inspect, path)
    if (after?.isSymbolicLink()) {
      throw new Error(`TokenBoard state directory must not be a symbolic link: ${path}`)
    }
    if (after && typeof after.isDirectory === 'function' && !after.isDirectory()) {
      throw new Error(`TokenBoard state path is not a directory: ${path}`)
    }
    runtime.chmod(path, 0o700)
  }
}

// Only a missing path is expected (the first run, before `mkdir` creates it). Any other
// failure — EACCES, ELOOP — means the inspection itself broke, and skipping the symlink
// checks on an unreadable path is the fail-open this rejects. `sync.mjs`'s
// `inspectDirectory` draws the same line.
function safeLstat(inspect, path) {
  try {
    return inspect(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function readStateDir(options) {
  if (typeof options.stateDir === 'string' && options.stateDir.trim()) {
    // Every path this coordinator builds (`sync.lock`, `last-run.json`, `runs/`) is joined onto
    // this value, and the symlink guard below inspects it. Cleaning once here keeps the guard
    // and the writes on the same path: `link/` would make lstat follow the link, and `link/.`
    // would survive a check that only trims separators. The trim matches Go's state.ResolveDir
    // and resolveStateDir — notify passes the environment value through verbatim, and an
    // untrimmed value would put this coordinator's lock in a directory the sync it spawns
    // never uses.
    return cleanStateDirPath(options.stateDir.trim())
  }
  throw new Error('coordinatedSync stateDir is required')
}

function baseResult(trigger, startedAtMs) {
  return {
    runId: `${safeRunIdPart(new Date(startedAtMs).toISOString())}-${Math.random().toString(36).slice(2, 8)}`,
    triggers: [trigger],
    hadFollowUp: false,
    followUpCount: 0,
    waitedForLock: false,
    skippedSync: false,
    cycles: []
  }
}

function safeRunIdPart(value) {
  return value.replace(/[<>:"\\|?*]/g, '-')
}

function readTimestamp(path, runtime) {
  const raw = runtime.readFile(path).trim()
  try {
    const parsed = JSON.parse(raw)
    return typeof parsed === 'string' ? parsed : ''
  } catch {
    return raw
  }
}

function cooldownRemainingMs(runtime) {
  if (runtime.cooldownMs <= 0) return 0
  const path = join(runtime.stateDir, 'last-success.json')
  // No checkpoint yet means the very first run: nothing to debounce against.
  if (!runtime.exists(path)) return 0
  let raw
  try {
    raw = readTimestamp(path, runtime)
  } catch (error) {
    throw new UnreadableCooldownCheckpointError(error, path)
  }
  const timestamp = new Date(raw).getTime()
  // A checkpoint with no parseable timestamp is damaged, but it must not fail closed.
  // This value only decides whether to debounce, and the sync itself is what rewrites the
  // checkpoint — so refusing to run leaves the damaged file in place forever, with no way
  // out but deleting it by hand. Treating it like an absent checkpoint costs at most one
  // extra sync, after which a successful run has replaced it. (A read *error* is different
  // and still propagates: that is an environment problem a sync cannot repair, and it was
  // already fatal before this branch existed.)
  if (Number.isNaN(timestamp)) return 0
  // A checkpoint in the future is as unusable as an unparseable one, and worse: it makes the
  // remaining cooldown larger than the cooldown itself, without bound. The value is handed
  // to `notify.mjs` as the continuation delay, and a delay past `setTimeout`'s 32-bit range
  // is silently clamped to 1ms there — so the continuation loop would re-run the coordinator
  // every millisecond, holding the lock and rewriting its run log, until the clock caught
  // up. Treating it like a damaged checkpoint costs at most one extra sync, which is what
  // rewrites the file.
  const elapsedMs = runtime.now() - timestamp
  if (elapsedMs < 0) return 0
  return Math.max(0, runtime.cooldownMs - elapsedMs)
}

// The last time a hook-path sync actually collected, for the resource-pressure gate. Deliberately
// never throws: `cooldownRemainingMs` may fail a run over a damaged checkpoint because that file is
// what its own debounce reads, but here a bad value can only cost one extra scan or one extra
// deferral, and the next successful run rewrites it. A future timestamp is passed through as-is and
// judged unusable by the probe, which is the same shape `cooldownRemainingMs` uses for its own guard.
function lastSuccessfulSyncMs(runtime) {
  const path = join(runtime.stateDir, 'last-success.json')
  if (!runtime.exists(path)) return undefined
  let raw
  try {
    raw = readTimestamp(path, runtime)
  } catch {
    return undefined
  }
  const timestamp = new Date(raw).getTime()
  return Number.isNaN(timestamp) ? undefined : timestamp
}

// When did anything last actually collect? Both writers count: the hook path's
// `last-success.json` and a finished, non-degraded scheduled run. Taking only the hook checkpoint
// would call a machine starved while its nightly sync is working, which is precisely the state on
// the reporting machine — and every one of those wrongly-waived runs costs a lock wait plus a scan.
function lastCollectionMs(runtime, source, staleAfterMs) {
  const hookMs = lastSuccessfulSyncMs(runtime)
  let scheduledMs
  try {
    scheduledMs = lastVerifiedScheduledCollectMs({
      stateDir: runtime.stateDir,
      source,
      // Same number the gate will use, so widening the window widens how far back a collection is
      // seen with it. It used to borrow the coverage gate's 24h bound, which pinned the effective
      // window at 24h no matter what `TOKENBOARD_RESOURCE_STALE_AFTER_MS` said.
      maxAgeMs: staleAfterMs,
      now: runtime.now,
      readFile: runtime.readFile
    })
  } catch {
    // Reading the scheduled row is best-effort: an unreadable file contributes no evidence, which
    // leaves the hook checkpoint as the only witness rather than failing the hook outright.
    scheduledMs = undefined
  }
  if (!Number.isFinite(hookMs)) return scheduledMs
  if (!Number.isFinite(scheduledMs)) return hookMs
  return Math.max(hookMs, scheduledMs)
}

// The waiver budget: one file holding the instant of the last granted waiver. Deliberately separate
// from `last-failure.json`, which means "a rerun would fail the same way" — a waiver that lost a lock
// race is not that, and reusing it would both vanish when the documented backoff is set to 0 and
// punish a machine that has already gone quiet, which `coordinator.mjs` refuses to do for contention.
// Best-effort in both directions: a missing or damaged record reads as "no recent waiver", costing at
// most one extra attempt.
function lastStarvationAttemptMs(runtime) {
  const path = join(runtime.stateDir, 'starvation-attempt.json')
  if (!runtime.exists(path)) return null
  let raw
  try {
    raw = readTimestamp(path, runtime)
  } catch {
    return null
  }
  const timestamp = new Date(raw).getTime()
  if (Number.isNaN(timestamp)) return null
  // A record in the future is unusable, exactly as in `cooldownRemainingMs` and
  // `failureBackoffRemainingMs`: trusting it makes the remaining gap larger than the gap itself,
  // with no upper bound but the clock skew, so a single bad write would starve the waiver path
  // until time caught up. Treating it like a damaged record costs at most one extra scan.
  if (timestamp > runtime.now()) return null
  return timestamp
}

function recordStarvationAttempt(runtime) {
  const path = join(runtime.stateDir, 'starvation-attempt.json')
  const value = new Date(runtime.now()).toISOString()
  try {
    if (typeof runtime.rename !== 'function') {
      runtime.writeFile(path, value, { mode: 0o600 })
      return true
    }
    const temporaryPath = `${path}.tmp-${randomBytes(8).toString('hex')}`
    try {
      runtime.writeFile(temporaryPath, value, { flag: 'wx', mode: 0o600 })
      runtime.rename(temporaryPath, path)
      return true
    } catch (error) {
      try {
        runtime.unlink(temporaryPath)
      } catch {
        // The temp file may not exist yet; the write error is the one worth reporting.
      }
      throw error
    }
  } catch (error) {
    // Same treatment as the failure checkpoint: losing it costs at most one extra scan, and failing
    // a hook over bookkeeping would bury the real outcome. It is still recorded.
    runtime.starvationAttemptError = errorMessage(error)
    return false
  }
}

function isInsideScheduledWindow(runtime, now = runtime.now()) {
  const window = runtime.scheduleWindow
  if (!window) return false
  return isWithinScheduleWindow({ times: window.times, windowMs: window.windowMs, now })
}

// Mirrors `cooldownRemainingMs` for the other direction: how long to wait after a run that
// failed for a reason a rerun would repeat. A success newer than the failure supersedes it,
// which is what makes the checkpoint self-clearing without a delete (and without a window
// where a crash between the two writes could drop the success record).
function failureBackoffRemainingMs(runtime) {
  if (!(runtime.failureBackoffMs > 0)) return 0
  const failurePath = join(runtime.stateDir, 'last-failure.json')
  if (!runtime.exists(failurePath)) return 0
  let raw
  try {
    raw = readTimestamp(failurePath, runtime)
  } catch (error) {
    // Unlike the cooldown checkpoint this is best-effort bookkeeping: an unreadable failure
    // record can only cost an extra scan, so it fails open rather than failing the hook.
    return 0
  }
  const failedAt = new Date(raw).getTime()
  if (Number.isNaN(failedAt)) return 0
  const elapsedMs = runtime.now() - failedAt
  if (elapsedMs < 0) return 0
  const successPath = join(runtime.stateDir, 'last-success.json')
  if (runtime.exists(successPath)) {
    try {
      const succeededAt = new Date(readTimestamp(successPath, runtime)).getTime()
      // A success record in the future is unusable, exactly as in `cooldownRemainingMs`:
      // after a clock rollback it would outrank every failure written at the old reading
      // and keep cancelling the backoff, re-running the failing scan on every trigger —
      // the loop this checkpoint exists to stop. Treating it as absent costs one scan.
      const successElapsed = runtime.now() - succeededAt
      if (!Number.isNaN(succeededAt) && successElapsed >= 0 && succeededAt >= failedAt) return 0
    } catch {
      // An unreadable success checkpoint is already fatal in `cooldownRemainingMs`; there is
      // no need to fail twice.
    }
  }
  return Math.max(0, runtime.failureBackoffMs - elapsedMs)
}

function scheduleTrailingSources(trigger, sources, runtime, remainingMs) {
  return sources.reduce(
    (scheduled, source) => runtime.scheduleTrailing({ ...trigger, source }, remainingMs) || scheduled,
    false
  )
}

function lockTimeoutRetryDelayMs(runtime) {
  return defaultLockTimeoutRetryDelayMs
}

function scheduleDeferredFollowUps(trigger, runtime, result) {
  if (deriveStatus(result) !== 'success' || !result.deferredSources?.length) return result
  const remainingMs = cooldownRemainingMs(runtime)
  const trailingScheduled = scheduleTrailingSources(trigger, result.deferredSources, runtime, remainingMs)
  return {
    ...result,
    trailingScheduled,
    ...(trailingScheduled ? { trailingDelayMs: remainingMs } : {}),
    trailingSources: result.deferredSources
  }
}

// A transient cycle failure is retried outside this run: the hook loop cannot wait 35s for a lock
// it just lost, and a full retry inside the hook would blow its window. The delay is the same one
// the coordinator-lock timeout uses, because the cause is the same — the collector was busy.
//
// This runs even though the run is recorded as failed, deliberately: the failure is real (nothing
// was collected), but it is also retryable, and the scheduling decision is independent of the
// status the run reports. Scheduled after `scheduleDeferredFollowUps` so a successful run's own
// deferral bookkeeping is not overwritten.
function scheduleTransientRetries(trigger, runtime, result) {
  if (!result.transientSources?.length) return result
  const attempt = numberOrDefault(runtime.transientAttempts, 0) + 1
  if (attempt > numberOrDefault(runtime.maxTransientRetries, defaultMaxTransientRetries)) {
    // Out of attempts: report it as such rather than scheduling another link in the chain. The
    // sources are already back in the signal queue (restoreFailedSources), so the next trigger
    // — the scheduled sync at the latest — still covers them.
    return { ...result, transientRetriesExhausted: true, transientSources: result.transientSources }
  }
  const delayMs = lockTimeoutRetryDelayMs(runtime)
  // The attempt number rides on the trigger to the spawned worker (`scheduleTrailingNotify`
  // turns it into TOKENBOARD_NOTIFY_TRANSIENT_ATTEMPTS), which is what gives the chain a length.
  const trailingScheduled = scheduleTrailingSources(
    { ...trigger, transientAttempts: attempt },
    result.transientSources,
    runtime,
    delayMs
  )
  return {
    ...result,
    trailingScheduled: result.trailingScheduled === true || trailingScheduled,
    ...(trailingScheduled && result.trailingDelayMs === undefined ? { trailingDelayMs: delayMs } : {}),
    trailingSources: [...(result.trailingSources || []), ...result.transientSources],
    transientAttempt: attempt
  }
}

// Written atomically — to a temp file, then renamed into place — so a process that dies
// mid-write cannot leave a truncated or empty checkpoint behind. This is defence in depth
// rather than the only thing preventing a stuck coordinator: the reader tolerates a damaged
// file (an unparseable timestamp is treated like an absent checkpoint, costing at most one
// extra sync — see `cooldownRemainingMs`), so a half-written file would not wedge the loop.
// `rename` is not available under the custom file-op runtimes some tests inject; there the
// direct write is the only option, and those runtimes do not crash mid-write.
function writeSuccessfulSyncCheckpoint(result, runtime) {
  if (deriveStatus(result) !== 'success') return
  const path = join(runtime.stateDir, 'last-success.json')
  const value = new Date(runtime.now()).toISOString()
  try {
    if (typeof runtime.rename !== 'function') {
      runtime.writeFile(path, value, { mode: 0o600 })
      return
    }
    const temporaryPath = `${path}.tmp-${randomBytes(8).toString('hex')}`
    try {
      runtime.writeFile(temporaryPath, value, { flag: 'wx', mode: 0o600 })
      runtime.rename(temporaryPath, path)
    } catch (error) {
      try {
        runtime.unlink(temporaryPath)
      } catch {
        // The temp file may not exist yet, or cleanup may itself fail; the original error
        // is the one worth reporting.
      }
      throw error
    }
  } catch (error) {
    throw new SuccessfulSyncCheckpointError(error, result)
  }
}

// Records a run whose failure a retry would repeat (an unreachable endpoint, a broken
// provider). Transient failures are excluded: they already have their own retry chain, and
// recording them would make that chain's next attempt skip itself. Writing this checkpoint is
// best-effort — losing it costs one extra scan, while failing the run over it would replace
// the real failure with a bookkeeping error. The lost write is still reported: a checkpoint
// that silently never lands turns the backoff off invisibly, which is how the unwritten
// success checkpoint hid a stuck cooldown before that error was made fatal.
function writeFailureCheckpoint(result, runtime) {
  if (!(runtime.failureBackoffMs > 0)) return
  // Only a run that actually failed counts: a skip is not a failure.
  if (deriveStatus(result) !== 'error') return
  // A failure is worth backing off from only if some failed cycle was *not* transient. When
  // every failure was a busy collector lock, the retry chain owns the schedule and recording
  // the failure would make that chain's next attempt skip itself. A mixed run — one source
  // permanently down, one transiently busy — does record: without it the permanently failing
  // source re-scans through every minute of the retry chain.
  const hasPermanentFailure = (result.cycles || []).some((cycle) => cycle?.error && cycle.transient !== true)
  if (!hasPermanentFailure) return
  const path = join(runtime.stateDir, 'last-failure.json')
  const value = new Date(runtime.now()).toISOString()
  try {
    if (typeof runtime.rename !== 'function') {
      runtime.writeFile(path, value, { mode: 0o600 })
      return
    }
    const temporaryPath = `${path}.tmp-${randomBytes(8).toString('hex')}`
    try {
      runtime.writeFile(temporaryPath, value, { flag: 'wx', mode: 0o600 })
      runtime.rename(temporaryPath, path)
    } catch (error) {
      try {
        runtime.unlink(temporaryPath)
      } catch {
        // Same reasoning as the success checkpoint: cleanup cannot be allowed to hide the
        // write error it followed.
      }
      throw error
    }
  } catch (error) {
    // Best effort, see above — but recorded, so a checkpoint that never lands is not invisible.
    result.failureCheckpointError = errorMessage(error)
  }
}

function writeRunLog(result, startedAtMs, runtime) {
  const lockPath = join(runtime.stateDir, 'run-logs.lock')
  const owner = acquireRunLogLock(lockPath, runtime)
  try {
    writeRunLogEntry(result, startedAtMs, runtime)
  } finally {
    releaseLock(lockPath, runtime, owner)
  }
}

function acquireRunLogLock(lockPath, runtime) {
  const owner = acquireLock(lockPath, runtime)
  if (owner) return owner
  const wait = waitForLock(lockPath, runtime)
  if (!wait.acquired) {
    throw new Error(`run log ${wait.error || 'lock timeout'}`)
  }
  return wait.owner
}

function writeRunLogEntry(result, startedAtMs, runtime) {
  const completedAtMs = runtime.now()
  const status = deriveStatus(result)
  const entry = {
    runId: result.runId,
    version: runtime.version,
    triggers: result.triggers,
    startedAt: new Date(startedAtMs).toISOString(),
    completedAt: new Date(completedAtMs).toISOString(),
    durationMs: completedAtMs - startedAtMs,
    coordination: {
      waitedForLock: result.waitedForLock,
      skippedSync: result.skippedSync,
      ...(result.skippedReason ? { skippedReason: result.skippedReason } : {}),
      ...(result.resourcePressure ? { resourcePressure: result.resourcePressure } : {}),
      ...(result.cooldownRemainingMs != null ? { cooldownRemainingMs: result.cooldownRemainingMs } : {}),
      ...(result.failureBackoffRemainingMs != null
        ? { failureBackoffRemainingMs: result.failureBackoffRemainingMs }
        : {}),
      ...(result.failureCheckpointError ? { failureCheckpointError: result.failureCheckpointError } : {}),
      ...(result.starvationWaiver ? { starvationWaiver: true } : {}),
      ...(result.hardEvidenceMissing ? { hardEvidenceMissing: result.hardEvidenceMissing } : {}),
      ...(result.starvationAttemptError ? { starvationAttemptError: result.starvationAttemptError } : {}),
      ...(runtime.starvationAttemptError ? { starvationAttemptError: runtime.starvationAttemptError } : {}),
      ...(result.trailingScheduled != null ? { trailingScheduled: result.trailingScheduled } : {}),
      ...(result.trailingDelayMs != null ? { trailingDelayMs: result.trailingDelayMs } : {}),
      ...(result.trailingSources ? { trailingSources: result.trailingSources } : {}),
      ...(result.deferredSources ? { deferredSources: result.deferredSources } : {}),
      hadFollowUp: result.hadFollowUp,
      followUpCount: result.followUpCount
    },
    cycles: result.cycles,
    status,
    ...(result.error ? { error: result.error } : {})
  }
  const runsDir = prepareRunLogDirectory(result.runId, runtime)
  const json = `${JSON.stringify(entry, null, 2)}\n`
  runtime.writeFile(join(runsDir, `${result.runId}.json`), json, { mode: 0o600 })
  pruneRunLogs(runsDir, runtime)
  runtime.writeFile(join(runtime.stateDir, 'last-run.json'), json, { mode: 0o600 })
}

function prepareRunLogDirectory(runId, runtime) {
  const runsDir = join(runtime.stateDir, 'runs')
  const markerPath = join(runsDir, '.bounded-v1')
  if (runtime.rename && runtime.exists(runsDir) && !runtime.exists(markerPath)) {
    try {
      runtime.rename(runsDir, join(runtime.stateDir, `runs.unbounded-${runId}`))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  // Mode is pinned rather than left to the umask. The run logs carry absolute local paths
  // and collector diagnostics, and the hook path runs from an interactive shell, where the
  // umask is normally 022 — so the default here would publish them to every local user. The
  // rest of the state directory is already private (`sync.mjs` chmods the parent to 0700);
  // this is the one directory the coordinator creates itself.
  ensurePrivateDirectory(runtime, runsDir)
  if (!runtime.exists(markerPath)) {
    runtime.writeFile(markerPath, 'TokenBoard bounded run logs v1\n', { mode: 0o600 })
  }
  return runsDir
}

function pruneRunLogs(runsDir, runtime) {
  if (!runtime.listRunLogs) return
  const names = runtime.listRunLogs(runsDir).filter((name) => name.endsWith('.json'))
  if (names.length <= runtime.maxRunLogs) return
  names.sort((left, right) => right.localeCompare(left))
  for (const name of names.slice(runtime.maxRunLogs)) {
    try {
      runtime.unlink(join(runsDir, name))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

function deriveStatus(result) {
  // A lock timeout is contention, not failure: the trigger was deferred (and a
  // retry scheduled), so the run record is "skipped" even though the reason
  // travels in `error`. Counting it as an error made one long sync's own
  // contention look like a burst of failed runs in status.mjs.
  if (result.error) return result.skippedSync && result.skippedReason === skipReasons.lockTimeout ? 'skipped' : 'error'
  if (result.skippedSync) return 'skipped'
  const hasCycleError = result.cycles.some((cycle) => cycle && cycle.error)
  return hasCycleError ? 'error' : 'success'
}

function numberOrDefault(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function positiveIntegerOrDefault(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function sleepSync(ms) {
  const timeout = Math.max(0, ms)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, timeout)
}
