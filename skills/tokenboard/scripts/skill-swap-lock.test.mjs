import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  acquireSkillSwapLock,
  holdsSkillSwapLock,
  releaseSkillSwapLock,
  skillSwapLockPath
} from './skill-swap-lock.mjs'

function runtimeFor(dir, overrides = {}) {
  const lockPath = skillSwapLockPath(dir)
  return {
    lockPath,
    runtime: {
      pid: 4242,
      now: () => Date.parse('2026-11-26T10:00:00.000Z'),
      writeFile: (path, data, options) => writeFileSync(path, data, options),
      readFile: (path, options) => readFileSync(path, options),
      rename: (from, to) => renameSync(from, to),
      link: (from, to) => linkSync(from, to),
      unlink: (path) => rmSync(path, { force: true }),
      sleep: () => [],
      isProcessAlive: () => true,
      budgetMs: 50,
      ...overrides
    }
  }
}

test('acquire writes a lock only one holder can own', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swap-lock-'))
  try {
    const first = runtimeFor(dir)
    const owner = acquireSkillSwapLock(first.lockPath, first.runtime)
    assert.ok(owner)
    assert.equal(typeof owner.token, 'string')

    // A second holder must not take the file while the first is alive.
    const second = runtimeFor(dir, { pid: 5252 })
    assert.equal(acquireSkillSwapLock(second.lockPath, second.runtime), null)

    assert.equal(releaseSkillSwapLock(first.lockPath, first.runtime, owner), true)
    const third = runtimeFor(dir, { pid: 6363 })
    assert.ok(acquireSkillSwapLock(third.lockPath, third.runtime))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("release refuses to drop another holder's lock", () => {
  const dir = mkdtempSync(join(tmpdir(), 'swap-lock-'))
  try {
    const first = runtimeFor(dir)
    const owner = acquireSkillSwapLock(first.lockPath, first.runtime)
    const other = runtimeFor(dir, { pid: 7777 })
    const otherOwner = { token: 'not-the-real-token', pid: 7777 }
    assert.equal(releaseSkillSwapLock(first.lockPath, first.runtime, otherOwner), false)
    // The real holder can still release it afterwards.
    assert.equal(releaseSkillSwapLock(first.lockPath, first.runtime, owner), true)
    assert.ok(acquireSkillSwapLock(other.lockPath, other.runtime))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A holder killed mid-recovery leaves the lock behind; the next run must not
// deadlock on it forever.
test('a lock whose holder is dead is treated as stale', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swap-lock-stale-'))
  try {
    const stale = runtimeFor(dir, { pid: 9999 })
    const owner = acquireSkillSwapLock(stale.lockPath, stale.runtime)
    assert.ok(owner)

    const next = runtimeFor(dir, { pid: 8888, isProcessAlive: () => false })
    assert.ok(acquireSkillSwapLock(next.lockPath, next.runtime), 'a dead holder must not block recovery')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a lock past its lease is stale even when the pid looks alive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swap-lock-lease-'))
  try {
    const first = runtimeFor(dir)
    const owner = acquireSkillSwapLock(first.lockPath, first.runtime)
    assert.ok(owner)

    const hoursLater = runtimeFor(dir, {
      pid: 4242,
      now: () => Date.parse('2026-11-26T13:00:00.000Z')
    })
    assert.ok(acquireSkillSwapLock(hoursLater.lockPath, hoursLater.runtime))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unreadable or foreign lock file does not crash acquisition', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swap-lock-junk-'))
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'skill-swap.lock'), 'not json at all')
    const runtime = runtimeFor(dir)
    assert.ok(acquireSkillSwapLock(runtime.lockPath, runtime.runtime))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a fresh record that replaces the stale one during the take-over is restored, never deleted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swap-lock-race-'))
  try {
    const staleRaw = JSON.stringify({ pid: 9999, startedAt: '2026-11-26T09:00:00.000Z', token: 'dead' })
    const freshRaw = JSON.stringify({ pid: 7777, startedAt: '2026-11-26T10:00:00.000Z', token: 'live' })
    writeFileSync(join(dir, 'skill-swap.lock'), staleRaw)
    let races = 0
    const { lockPath, runtime } = runtimeFor(dir, {
      // pid 9999 is dead (the record first read looks stale); the competitor's
      // 7777 is alive. The competitor wins the take-over between our read and
      // our quarantine move: the record we rename away is THEIR fresh one.
      isProcessAlive: (pid) => pid === 7777,
      rename: (from, to) => {
        if (races === 0) {
          races += 1
          writeFileSync(from, freshRaw)
        }
        renameSync(from, to)
      }
    })
    assert.equal(acquireSkillSwapLock(lockPath, runtime), null)
    // The quarantine protocol verifies what it moved and links a competitor's
    // fresh record back in place; the old unlink-then-create path deleted it and
    // then took the lock itself (the acquire above would have returned an owner).
    assert.equal(readFileSync(lockPath, 'utf8'), freshRaw)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release never deletes a lock a takeover replaced between its read and the removal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swap-lock-release-race-'))
  try {
    const owner = acquireSkillSwapLock(runtimeFor(dir).lockPath, runtimeFor(dir).runtime)
    assert.ok(owner)
    const freshRaw = JSON.stringify({ pid: 7777, startedAt: '2026-11-26T10:00:00.000Z', token: 'live' })
    let races = 0
    // The takeover wins between release's read (our record) and its removal: the
    // record it moves is the competitor's fresh one and must be linked back.
    const racer = runtimeFor(dir, {
      isProcessAlive: (pid) => pid === 7777,
      rename: (from, to) => {
        if (races === 0) {
          races += 1
          writeFileSync(from, freshRaw)
        }
        renameSync(from, to)
      }
    })
    assert.equal(releaseSkillSwapLock(racer.lockPath, racer.runtime, owner), false)
    assert.equal(readFileSync(racer.lockPath, 'utf8'), freshRaw)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('holdsSkillSwapLock answers for the record the path actually shows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swap-lock-holds-'))
  try {
    const { lockPath, runtime } = runtimeFor(dir)
    const owner = acquireSkillSwapLock(lockPath, runtime)
    assert.ok(owner)
    assert.equal(holdsSkillSwapLock(lockPath, runtime, owner), true)
    // A takeover replaced the record: the previous holder must be told it lost.
    writeFileSync(lockPath, JSON.stringify({ pid: 7777, startedAt: new Date().toISOString(), token: 'other' }))
    assert.equal(holdsSkillSwapLock(lockPath, runtime, owner), false)
    rmSync(lockPath, { force: true })
    assert.equal(holdsSkillSwapLock(lockPath, runtime, owner), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
