import { randomBytes } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { currentProcessStartIdentity, probeProcessLiveness, probeProcessStartIdentity } from './process-liveness.mjs'

const lockRetryDelayMs = 20
// Budget arithmetic against the probes one recovery iteration can actually
// run (see `lockOwnerLiveness` below). On in-contract runtimes the worst
// iteration is two full start-identity probes plus a transient liveness
// probe: with a cold cache and our own pid, `currentProcessStartIdentity`
// (`process-liveness.mjs`) probes once and — because it does not cache a
// non-`known` result — `startIdentityForPid` falls through to its fallback
// probe, so 2 × `processIdentityTimeoutMs` (2s — a PowerShell or
// osascript launch killed at its timeout really takes that long) + ~0 = 4s,
// and the budget has to afford that with a second attempt still to start.
// The duplicate self-pid probe is not merged away here: caching the negative
// would change `currentProcessStartIdentity`'s established semantics, and the
// acquire loop below is the retry mechanism — a probe that failed this
// iteration may answer on the next.
// On Windows where `supportsReliableSignalZero` is false (Node < 22.16, or
// any 23.x — all outside `engines`, which the entry points only warn about)
// liveness falls back to a tasklist spawn, so that same cold-cache self-pid
// iteration costs 2 + 2 + 2 = 6s — exactly the budget, and that corner still
// gets no retry; known residual, recorded, not hidden.
// The budget gates loop iterations, not a hard wall: the clock is checked only
// at iteration start, an in-flight probe is never interrupted, and the
// identity probe resolved before the clock starts is not charged — the
// user-visible wait can overshoot toward roughly 8–10s.
// At the old 2_000 one slow probe consumed the entire wait and the loop never
// got its second attempt, so a credential write failed with the timeout error
// on a loaded host even though the next probe would have settled it. The value
// is exported and pinned by the two budget-contract assertions in
// credentials-lock.test.mjs, so it cannot drift back to a single-probe budget
// silently.
export const lockWaitTimeoutMs = 6_000
const malformedLockGraceMs = 500
const sleepState = new Int32Array(new SharedArrayBuffer(4))
let activeLease = null
// Every lease this process currently holds, keyed by `${lockPath}\u0000${token}`.
// A bare pid cannot prove liveness for our own process once a crashed holder's
// pid gets recycled onto it, so the in-memory registry — the same mechanism as
// `activeLockOwners` in `coordinator-lock.mjs` — is what distinguishes a live
// self-pid lease from a recycled one. Nesting is fine here because every
// successfully acquired lease registers until its release runs.
const heldLeaseKeys = new Set()

function leaseKey(lockPath, token) {
  return `${lockPath}\u0000${token}`
}

export function credentialsLockPath(root) {
  return join(root, 'device-link.json.lock')
}

// `runtime` is an optional test seam for the recovery path only, following the
// repo's convention of resolving an injected callable at each use site: it may
// carry `process`, `probeProcessStartIdentity` and `probeProcessLiveness`, and
// every default is the real implementation, so the callers in config.mjs,
// device-link.mjs, rotate-token.mjs and setup.mjs keep working untouched.
// `options.tolerateLockRemoval` is reserved for `uninstall.mjs`: its own
// critical section deletes the locked directory (the lock file included), so
// at release time "our record is no longer at the path" — gone, or replaced
// by a fresh foreign file after the wipe — is the expected outcome, not an
// ownership failure that would make a successful uninstall report an error
// (P3-2). Every other credential writer keeps the baseline strictness. An
// in-place rewrite of our own record (same dev/ino, foreign token) throws
// under both settings: that is displacement, not the caller's own removal.
export function withCredentialsLock(root, callback, runtime = {}, options = {}) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const lockPath = credentialsLockPath(root)
  const owner = acquireCredentialsLock(lockPath, runtime)
  const acquireIdentity = readLockIdentity(lockPath)
  const previousLease = activeLease
  const heldKey = leaseKey(lockPath, owner.token)
  activeLease = { root, lockPath, owner }
  heldLeaseKeys.add(heldKey)
  let callbackFailed = false
  try {
    return callback()
  } catch (error) {
    callbackFailed = true
    throw error
  } finally {
    activeLease = previousLease
    heldLeaseKeys.delete(heldKey)
    try {
      releaseCredentialsLock(lockPath, owner, acquireIdentity, options.tolerateLockRemoval === true)
    } catch (error) {
      if (!callbackFailed) throw error
    }
  }
}

function acquireCredentialsLock(lockPath, runtime) {
  // Probe the identity before starting the wait clock: on Windows it shells
  // out to PowerShell, and charging that latency to the lock budget made a
  // slow probe look like a timeout on a lock nobody held.
  const processStartIdentity = currentProcessStartIdentity()
  const pid = runtimePid(runtime)
  const deadline = Date.now() + lockWaitTimeoutMs
  while (Date.now() < deadline) {
    const owner = {
      pid,
      token: randomBytes(16).toString('hex'),
      ...(processStartIdentity ? { processStartIdentity } : {})
    }
    const pendingPath = `${lockPath}.pending-${pid}-${owner.token}`
    try {
      writeFileSync(pendingPath, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
      linkSync(pendingPath, lockPath)
      try {
        rmSync(pendingPath, { force: true })
      } catch (error) {
        releaseCredentialsLock(lockPath, owner)
        throw new Error('TokenBoard credentials lock pending file could not be removed', { cause: error })
      }
      sweepSelfPendingRemnants(lockPath, pid)
      return owner
    } catch (error) {
      rmSync(pendingPath, { force: true })
      if (!isFileExistsError(error)) throw error
      recoverCredentialsLock(lockPath, runtime)
      sleep(lockRetryDelayMs)
    }
  }
  throw new Error('Timed out waiting for TokenBoard credentials lock')
}

function releaseCredentialsLock(lockPath, owner, acquireIdentity = null, tolerateLockRemoval = false) {
  const identity = readLockIdentity(lockPath)
  if (!identity) {
    if (tolerateLockRemoval) return
    throw new Error('TokenBoard credentials lock ownership changed')
  }
  if (acquireIdentity && (identity.dev !== acquireIdentity.dev || identity.ino !== acquireIdentity.ino)) {
    // The bytes at the path are not the file we linked. `uninstall.mjs`'s wipe
    // makes this the normal ending; for everybody else it is the displaced
    // lock the baseline reported as an ownership change.
    if (tolerateLockRemoval) return
    throw new Error('TokenBoard credentials lock ownership changed')
  }
  if (!sameLockOwner(lockPath, owner)) {
    throw new Error('TokenBoard credentials lock ownership changed')
  }
  removeCredentialsLock(lockPath, identity, owner)
}

function recoverCredentialsLock(lockPath, runtime) {
  const identity = readLockIdentity(lockPath)
  if (!identity) return
  // Directory fence (the shape `coordinator-lock.mjs` calls `record.directory`
  // in `releaseLock` and `removeStaleLock`): a directory cannot be this
  // module's lock record, and
  // the quarantine rename below would MOVE somebody's directory into a
  // `.stale-*` name and then fail non-recursive cleanup with a bare
  // ERR_FS_EISDIR — raw error, evidence parked in a remnant, nothing left at
  // the lock path. Refuse with the real diagnosis and touch nothing; removing
  // the directory is a human call, not a lock-recovery one.
  if (isDirectoryLockPath(lockPath)) {
    throw new Error('TokenBoard credentials lock path is a directory, not a lock file. Remove it by hand and retry.')
  }
  const owner = readLockOwner(lockPath)
  const ageMs = readLockAgeMs(lockPath)
  if (!owner) {
    if (ageMs < malformedLockGraceMs) return
    removeCredentialsLock(lockPath, identity)
    return
  }
  if (lockOwnerLiveness(owner, runtime, lockPath) !== 'dead') return
  removeCredentialsLock(lockPath, identity, owner)
}

function isDirectoryLockPath(lockPath) {
  try {
    return statSync(lockPath).isDirectory()
  } catch {
    // Gone between the identity read and this check: not a directory, and the
    // recovery path handles the vanished file with its existing ENOENT checks.
    return false
  }
}

function removeCredentialsLock(lockPath, identity, owner) {
  if (!sameLockIdentity(lockPath, identity)) return
  if (owner && !sameLockOwner(lockPath, owner)) return
  const quarantinePath = quarantinePathFor(lockPath)
  try {
    renameSync(lockPath, quarantinePath)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (!sameLockIdentity(quarantinePath, identity) || (owner && !sameLockOwner(quarantinePath, owner))) {
    restoreCredentialsLock(lockPath, quarantinePath)
    return
  }
  removeQuarantinedLock(quarantinePath, lockPath)
}

function quarantinePathFor(lockPath) {
  return `${lockPath}.stale-${process.pid}-${randomBytes(8).toString('hex')}`
}

// `removeQuarantinedLock` backs up the directory fence in
// `recoverCredentialsLock`: if a directory took the lock path in the window
// between the fence check and the rename, the quarantine now holds that
// directory and a non-recursive `rmSync` refuses it. Never delete a foreign
// tree — put the directory back at the lock path (only while nothing else
// claimed it; the quarantine file stays as evidence otherwise) and report the
// shape with a message that says what to do, instead of a bare EISDIR.
function removeQuarantinedLock(quarantinePath, lockPath) {
  try {
    rmSync(quarantinePath, { force: true })
  } catch (error) {
    if (isDirectoryLockPath(quarantinePath)) {
      if (lockPath && !readLockIdentity(lockPath)) {
        try {
          renameSync(quarantinePath, lockPath)
        } catch {
          // Lost the race for the lock path: leaving the quarantine file is
          // better than clobbering a live owner's record or their directory.
        }
      }
      throw new Error('TokenBoard credentials lock path is a directory, not a lock file', { cause: error })
    }
    throw error
  }
}

export function restoreCredentialsLock(lockPath, quarantinePath) {
  try {
    linkSync(quarantinePath, lockPath)
  } catch (error) {
    if (isFileExistsError(error)) {
      throw new Error('TokenBoard replacement credentials lock could not be restored because another owner exists', {
        cause: error
      })
    }
    throw new Error('TokenBoard replacement credentials lock could not be restored', { cause: error })
  }
  // The quarantine's old slot now holds another owner's lock, so there is no
  // path to restore to: on an EISDIR-shaped cleanup failure the quarantine
  // file stays (evidence) and the replacement owner at `lockPath` is untouched.
  removeQuarantinedLock(quarantinePath, null)
}

export function assertCredentialsLockOwnership(root) {
  if (!activeLease || activeLease.root !== root) return
  if (!sameLockOwner(activeLease.lockPath, activeLease.owner)) {
    throw new Error('TokenBoard credentials lock ownership changed before write')
  }
}

function readLockOwner(lockPath) {
  try {
    const owner = JSON.parse(readFileSync(lockPath, 'utf8'))
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0) return null
    if (typeof owner.token !== 'string' || !owner.token) return null
    const result = { pid: owner.pid, token: owner.token }
    if (typeof owner.processStartIdentity === 'string' && owner.processStartIdentity) {
      result.processStartIdentity = owner.processStartIdentity
    }
    return result
  } catch {
    return null
  }
}

// A bare pid can be reused by an unrelated process after the holder exits, and
// the reused pid would keep the stale lock in place until every acquire times
// out. When the record carries the holder's start identity, a known different
// identity is a reused pid (dead for our purposes) and a matching one is
// alive; only an indeterminate probe, or a record without an identity, falls
// back to the plain liveness probe.
//
// This mirrors the coordinator lock's same-pid shortcut
// (`isLockOwnerActive` in `coordinator-lock.mjs`), and the shortcut is both safe and free: our
// own start identity is already cached under `pid:platform:nodeVersion`
// (`process-liveness.mjs`), and `acquireCredentialsLock` resolves it before
// starting the wait clock because that is what it writes into its own record —
// so re-probing our own pid here adds nothing but latency. That matters for
// exactly the shape the pid-reuse case takes: the reused pid *is* our pid, so
// one slow osascript/PowerShell launch used to decide the outcome of a recovery
// we could have settled from the cache, and the wait budget expired before the
// loop could try again.
//
// The mirror is not total: the coordinator threads its runtime into the probes
// themselves (platform, runProcessIdentity, kill), while this module only
// accepts injected probes on the recovery path, the shortcut reads the real
// cached identity rather than a runtime-supplied one, and
// `removeCredentialsLock` names its quarantine file after the real
// `process.pid` while the lock record's pid comes from `runtimePid` (the
// name is never parsed back — ownership is checked from file content).
//
// Do not add a retry in here. The while loop in `acquireCredentialsLock` *is*
// the retry, and an inner retry would pay twice from the same wait budget for
// the outcome the next loop iteration already gets for free.
//
// The own-pid rule mirrors `isLockOwnerActive` in `coordinator-lock.mjs` —
// the `activeOwners.has(lockOwnerKey(...))` lease check ahead of the identity
// branch and the bare-own-pid stale verdict ahead of the liveness fallback
// (the branch order is pinned by the cross-file guard in
// credentials-lock.test.mjs). A record
// that names this process is alive only while this process actually holds it
// (the in-memory `heldLeaseKeys` registry). Without that rule a crashed
// holder's bare pid recycled onto this process reads as permanently alive —
// there is no start identity on the record to falsify it, and a liveness probe
// on our own pid always answers `alive` — so every credential write burns the
// full wait budget until the pid changes again. A self-pid record that matches
// a live lease stays `alive`: reclaiming it would let a nested acquisition
// walk over the outer critical section, breaking mutual exclusion. Records
// that carry a start identity keep the identity verdict above; a self-pid
// record whose identity probe is indeterminate falls through to the liveness
// probe, conservative, exactly like the coordinator.
function lockOwnerLiveness(owner, runtime, lockPath) {
  if (owner.pid === runtimePid(runtime)) {
    if (heldLeaseKeys.has(leaseKey(lockPath, owner.token))) return 'alive'
    if (!owner.processStartIdentity) return 'dead'
  }
  if (owner.processStartIdentity) {
    const identity = startIdentityForPid(owner.pid, runtime)
    if (identity.status === 'dead') return 'dead'
    if (identity.status === 'known') return identity.value === owner.processStartIdentity ? 'alive' : 'dead'
  }
  return (runtime.probeProcessLiveness || probeProcessLiveness)(owner.pid)
}

function startIdentityForPid(pid, runtime) {
  if (pid === runtimePid(runtime)) {
    const processStartIdentity = currentProcessStartIdentity()
    if (processStartIdentity) return { status: 'known', value: processStartIdentity }
  }
  return (runtime.probeProcessStartIdentity || probeProcessStartIdentity)(pid)
}

function runtimePid(runtime) {
  return runtime.process?.pid ?? process.pid
}

function sameLockOwner(lockPath, expected) {
  const current = readLockOwner(lockPath)
  return current?.pid === expected.pid && current.token === expected.token
}

function readLockIdentity(lockPath) {
  try {
    const stats = statSync(lockPath, { bigint: true })
    return { dev: stats.dev, ino: stats.ino }
  } catch {
    return null
  }
}

function sameLockIdentity(lockPath, expected) {
  const current = readLockIdentity(lockPath)
  return current?.dev === expected.dev && current.ino === expected.ino
}

function readLockAgeMs(lockPath) {
  try {
    return Math.max(0, Date.now() - statSync(lockPath).mtimeMs)
  } catch {
    return 0
  }
}

// State-directory hygiene: every acquire attempt writes the pending file just
// before linking it, so a kill between the two leaves a
// `${lockPath}.pending-<pid>-<token>` nobody otherwise removes. A successful
// acquire sweeps the remnants named for its own pid — they can only come from
// this process's interrupted attempts, and a lock is the `lockPath` file
// itself, never a pending file, so sweeping cannot disturb any live holder.
// `.stale-*` quarantines are deliberately not reclaimed here: they preserve
// the displaced lock record for post-mortem inspection (a restore can fail
// with the quarantine still on disk, and deleting that evidence would erase
// the only trace of who held what), while a self-pid pending file has no
// forensic value and grows the state directory on every crashed attempt.
// Failures are best-effort by design: hygiene must never change the acquire
// outcome of a lock we now hold.
function sweepSelfPendingRemnants(lockPath, pid) {
  // Seam hygiene (P3-7): the prefix is only safe to sweep when it names THIS
  // real process. A `runtime.process` seam pointing at another (live) pid
  // would unlink that process's in-flight pending file between its write and
  // its link, making its `linkSync` fail with a bare ENOENT instead of a
  // retry.
  if (pid !== process.pid) return
  const prefix = `${basename(lockPath)}.pending-${pid}-`
  let names
  try {
    names = readdirSync(dirname(lockPath))
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    try {
      rmSync(join(dirname(lockPath), name), { force: true })
    } catch {
      // best-effort hygiene, see above
    }
  }
}

function isFileExistsError(error) {
  return error?.code === 'EEXIST'
}

function sleep(milliseconds) {
  Atomics.wait(sleepState, 0, 0, milliseconds)
}
