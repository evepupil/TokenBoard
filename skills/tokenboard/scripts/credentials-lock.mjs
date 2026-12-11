import { randomBytes } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { currentProcessStartIdentity, probeProcessLiveness, probeProcessStartIdentity } from './process-liveness.mjs'

const lockRetryDelayMs = 20
const lockWaitTimeoutMs = 2_000
const malformedLockGraceMs = 500
const sleepState = new Int32Array(new SharedArrayBuffer(4))
let activeLease = null

export function credentialsLockPath(root) {
  return join(root, 'device-link.json.lock')
}

export function withCredentialsLock(root, callback) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const lockPath = credentialsLockPath(root)
  const owner = acquireCredentialsLock(lockPath)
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

function acquireCredentialsLock(lockPath) {
  // Probe the identity before starting the wait clock: on Windows it shells
  // out to PowerShell, and charging that latency to the lock budget made a
  // slow probe look like a timeout on a lock nobody held.
  const processStartIdentity = currentProcessStartIdentity()
  const deadline = Date.now() + lockWaitTimeoutMs
  while (Date.now() < deadline) {
    const owner = {
      pid: process.pid,
      token: randomBytes(16).toString('hex'),
      ...(processStartIdentity ? { processStartIdentity } : {})
    }
    const pendingPath = `${lockPath}.pending-${process.pid}-${owner.token}`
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
      recoverCredentialsLock(lockPath)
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

function recoverCredentialsLock(lockPath) {
  const identity = readLockIdentity(lockPath)
  if (!identity) return
  const owner = readLockOwner(lockPath)
  const ageMs = readLockAgeMs(lockPath)
  if (!owner) {
    if (ageMs < malformedLockGraceMs) return
    removeCredentialsLock(lockPath, identity)
    return
  }
  if (lockOwnerLiveness(owner) !== 'dead') return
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
// alive; only records without an identity fall back to the plain liveness
// probe. Mirrors the coordinator lock's identity handling.
function lockOwnerLiveness(owner) {
  if (owner.processStartIdentity) {
    const identity = probeProcessStartIdentity(owner.pid)
    if (identity.status === 'dead') return 'dead'
    if (identity.status === 'known') return identity.value === owner.processStartIdentity ? 'alive' : 'dead'
  }
  return probeProcessLiveness(owner.pid)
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
