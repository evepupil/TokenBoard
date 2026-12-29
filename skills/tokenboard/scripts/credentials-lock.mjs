import { randomBytes } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { currentProcessStartIdentity, probeProcessLiveness, probeProcessStartIdentity } from './process-liveness.mjs'

const lockRetryDelayMs = 20
// Budget arithmetic: one recovery attempt costs at most a full start-identity
// probe (`processIdentityTimeoutMs`, 2s — a PowerShell or osascript launch that
// gets killed at its timeout really takes that long) plus a liveness probe, and
// the acquire loop below is the retry. At 2_000 one slow probe consumed the
// entire wait and the loop never got its second attempt, so a credential write
// failed with the timeout error on a loaded host even though the next probe
// would have settled it. Keep this above two probes plus margin; the value is
// exported and pinned by the budget contract in credentials-lock.test.mjs, so
// it cannot drift back to a single-probe budget silently.
export const lockWaitTimeoutMs = 6_000
const malformedLockGraceMs = 500
const sleepState = new Int32Array(new SharedArrayBuffer(4))
let activeLease = null

export function credentialsLockPath(root) {
  return join(root, 'device-link.json.lock')
}

// `runtime` is an optional test seam for the recovery path only, following the
// repo's convention of resolving an injected callable at each use site: it may
// carry `process`, `probeProcessStartIdentity` and `probeProcessLiveness`, and
// every default is the real implementation, so the callers in config.mjs,
// device-link.mjs, rotate-token.mjs and setup.mjs keep working untouched.
export function withCredentialsLock(root, callback, runtime = {}) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const lockPath = credentialsLockPath(root)
  const owner = acquireCredentialsLock(lockPath, runtime)
  const previousLease = activeLease
  activeLease = { root, lockPath, owner }
  let callbackFailed = false
  try {
    return callback()
  } catch (error) {
    callbackFailed = true
    throw error
  } finally {
    activeLease = previousLease
    try {
      releaseCredentialsLock(lockPath, owner)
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

function releaseCredentialsLock(lockPath, owner) {
  const identity = readLockIdentity(lockPath)
  if (!identity || !sameLockOwner(lockPath, owner)) {
    throw new Error('TokenBoard credentials lock ownership changed')
  }
  removeCredentialsLock(lockPath, identity, owner)
}

function recoverCredentialsLock(lockPath, runtime) {
  const identity = readLockIdentity(lockPath)
  if (!identity) return
  const owner = readLockOwner(lockPath)
  const ageMs = readLockAgeMs(lockPath)
  if (!owner) {
    if (ageMs < malformedLockGraceMs) return
    removeCredentialsLock(lockPath, identity)
    return
  }
  if (lockOwnerLiveness(owner, runtime) !== 'dead') return
  removeCredentialsLock(lockPath, identity, owner)
}

function removeCredentialsLock(lockPath, identity, owner) {
  if (!sameLockIdentity(lockPath, identity)) return
  if (owner && !sameLockOwner(lockPath, owner)) return
  const quarantinePath = `${lockPath}.stale-${process.pid}-${randomBytes(8).toString('hex')}`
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
  rmSync(quarantinePath, { force: true })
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
  rmSync(quarantinePath, { force: true })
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
// (`coordinator-lock.mjs:407-411`), and the shortcut is both safe and free: our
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
// accepts injected probes on the recovery path, and the shortcut reads the real
// cached identity rather than a runtime-supplied one.
//
// Do not add a retry in here. The while loop in `acquireCredentialsLock` *is*
// the retry, and an inner retry would pay twice from the same wait budget for
// the outcome the next loop iteration already gets for free.
function lockOwnerLiveness(owner, runtime) {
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

function isFileExistsError(error) {
  return error?.code === 'EEXIST'
}

function sleep(milliseconds) {
  Atomics.wait(sleepState, 0, 0, milliseconds)
}
