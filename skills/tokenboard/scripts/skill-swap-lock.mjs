// A small, self-contained lock for the skill directory swap.
//
// Why not `coordinator-lock.mjs`: that protocol carries the coordinator's
// token/lock-token/process-start-identity semantics and is ~700 lines with
// quarantine and cleanup guards. This lock has one job — serialize the two
// writers that can rename a skill directory (an upgrade and a launcher's
// recovery). It is intentionally dependency-free: the launcher copies this
// file verbatim into `<configDir>/bin/` at install time, and must keep working
// while `<skillDir>` itself is missing or half-swapped.
//
// File shape (`skill-swap.lock`): `{ pid, token, startedAt }`. A record is
// stale when its holder is gone or its lease expired (a killed holder must not
// block recovery forever). Release only drops the record the caller owns.

import { randomBytes } from 'node:crypto'

export const skillSwapLockLeaseMs = 10 * 60 * 1000
const maxAttempts = 8

export function skillSwapLockPath(stateDir) {
  return joinSafe(stateDir, 'skill-swap.lock')
}

function joinSafe(dir, name) {
  // Kept local rather than importing node:path so a vendored copy has no
  // relative imports at all; both separator styles appear in real state dirs.
  return String(dir).replace(/[\\/]$/, '') + (/^[A-Za-z]:/.test(String(dir)) ? '\\' : '/') + name
}

function readRecord(lockPath, runtime) {
  let raw
  try {
    raw = String(runtime.readFile(lockPath, 'utf8'))
  } catch {
    // No readable record: acquisition will surface a real permission problem
    // when it tries to create the file.
    return { missing: true }
  }
  try {
    const record = JSON.parse(raw)
    if (!record || typeof record !== 'object') return { corrupt: true }
    if (typeof record.token !== 'string' || typeof record.pid !== 'number') return { corrupt: true }
    return { ...record, raw }
  } catch {
    // A file we cannot parse cannot name its holder. Leaving it in place would
    // block every future acquisition, so it is treated as stale (the record is
    // small enough that a live holder's write is effectively atomic).
    return { corrupt: true }
  }
}

function isStale(record, runtime) {
  // A corrupt record cannot name its holder — never probe a pid it does not have.
  if (!record || record.corrupt) return true
  if (runtime.isProcessAlive && !runtime.isProcessAlive(record.pid)) return true
  // A holder suspended longer than the lease (laptop sleep, a SIGSTOP) is
  // indistinguishable from a hung one without adding clock-skew hazards of its
  // own, so the lease deliberately breaks the tie toward takeover. The
  // takeover is safe rather than destructive: every clear/release path
  // quarantine-verifies the record it acts on, so an overlap fails one side
  // and leaves the other's tree intact.
  const started = Date.parse(record.startedAt)
  if (!Number.isFinite(started)) return true
  return runtime.now() - started > skillSwapLockLeaseMs
}

function quarantinePathFor(lockPath, runtime, kind) {
  return `${lockPath}.${kind}-${runtime.pid}-${randomBytes(8).toString('hex')}`
}

// Puts a quarantined record back with `link`, which never clobbers: if a
// contender already took the freed path, the link fails with EEXIST and the
// quarantined copy is deliberately left on disk (inert — only `<lockPath>` is
// ever read) instead of being destroyed by the very call that failed to restore
// it. Only a successful link (drop the extra name) or a verified-ours record is
// ever unlinked.
function restoreQuarantine(lockPath, quarantinePath, runtime) {
  try {
    runtime.link(quarantinePath, lockPath)
  } catch {
    return false
  }
  try {
    runtime.unlink(quarantinePath)
  } catch {
    // The record is back at lockPath; a leftover second name is inert.
  }
  return true
}

function clearStale(lockPath, runtime, record) {
  if (!isStale(record, runtime)) return false
  // Take over the stale record the way coordinator-lock.mjs does: rename it to a
  // private quarantine (an atomic per-source move, so only one contender can
  // take this copy), then verify it really is the record that was judged stale.
  // If a competitor replaced the lock between the read and the rename, the move
  // takes their fresh record instead — put it back with `link` rather than ever
  // deleting a lock this call did not judge stale.
  const quarantinePath = quarantinePathFor(lockPath, runtime, 'stale')
  try {
    runtime.rename(lockPath, quarantinePath)
  } catch {
    // Somebody else already took the record; the caller retries.
    return false
  }
  const moved = readRecord(quarantinePath, runtime)
  const stillTheStaleOne = record.corrupt ? moved.corrupt === true : !moved.corrupt && moved.raw === record.raw
  if (!stillTheStaleOne) {
    restoreQuarantine(lockPath, quarantinePath, runtime)
    return false
  }
  try {
    runtime.unlink(quarantinePath)
    return true
  } catch {
    return false
  }
}

function sleep(runtime, ms) {
  if (typeof runtime.sleep === 'function') runtime.sleep(ms)
}

// Returns `{ token, pid, startedAt }` on success, or null when somebody else
// holds the lock for the whole budget. A negative/zero budget makes exactly
// one attempt (useful for the launcher's non-blocking recovery probe).
export function acquireSkillSwapLock(lockPath, runtime, options = {}) {
  const budgetMs = options.budgetMs ?? runtime.budgetMs ?? 1500
  const started = runtime.now()
  let backoff = 50
  // Bound by attempts as well as by the clock: a test double (or a host whose
  // clock is frozen between calls) must not turn a contended lock into a spin.
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const existing = readRecord(lockPath, runtime)
    // Corrupt records are stale by definition (isStale cannot parse them) and go
    // through the same compare-then-unlink as live-looking ones, so a competitor's
    // fresh record written in between is never dropped.
    if (existing.missing || clearStale(lockPath, runtime, existing)) {
      const owner = {
        pid: runtime.pid,
        startedAt: new Date(runtime.now()).toISOString(),
        token: randomBytes(16).toString('hex')
      }
      try {
        runtime.writeFile(lockPath, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
        return owner
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
      }
    }
    if (runtime.now() - started >= budgetMs) return null
    sleep(runtime, backoff)
    backoff = Math.min(backoff * 2, 400)
  }
  return null
}

export function releaseSkillSwapLock(lockPath, runtime, owner) {
  if (!owner?.token) return false
  const current = readRecord(lockPath, runtime)
  if (!current || current.missing || current.corrupt || current.token !== owner.token) return false
  // Remove only the exact bytes this holder wrote, via the same
  // quarantine-verify step the stale takeover uses: a takeover that replaced the
  // record between the read above and the removal can never have its fresh lock
  // deleted by the departing holder — the moved record is linked back instead.
  const quarantinePath = quarantinePathFor(lockPath, runtime, 'release')
  try {
    runtime.rename(lockPath, quarantinePath)
  } catch {
    return false
  }
  const moved = readRecord(quarantinePath, runtime)
  if (!moved.corrupt && moved.raw === current.raw) {
    try {
      runtime.unlink(quarantinePath)
    } catch {
      // A leftover second name is inert.
    }
    return true
  }
  restoreQuarantine(lockPath, quarantinePath, runtime)
  return false
}

// Covers the time-of-check-to-use gap after acquisition: both swap writers call
// this immediately before entering their critical section, so a record stolen by
// a racing take-over in between turns into a visible abort instead of two
// writers proceeding on one lock.
export function holdsSkillSwapLock(lockPath, runtime, owner) {
  if (!owner?.token) return false
  const current = readRecord(lockPath, runtime)
  return Boolean(current && !current.corrupt && current.token === owner.token)
}
