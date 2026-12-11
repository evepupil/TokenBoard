import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { restoreCredentialsLock } from './credentials-lock.mjs'

test('stale lock rollback preserves both owners and reports the conflict', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  const quarantinePath = `${lockPath}.stale`
  try {
    await writeFile(lockPath, JSON.stringify({ pid: 300, token: 'replacement' }))
    await writeFile(quarantinePath, JSON.stringify({ pid: 200, token: 'displaced' }))

    assert.throws(
      () => restoreCredentialsLock(lockPath, quarantinePath),
      /replacement credentials lock could not be restored/
    )

    assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), {
      pid: 300,
      token: 'replacement'
    })
    assert.deepEqual(JSON.parse(await readFile(quarantinePath, 'utf8')), {
      pid: 200,
      token: 'displaced'
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// A crashed holder's pid can be reused by an unrelated process. The record
// carries the holder's start identity, so a known different identity marks
// the pid as reused and the lock recoverable — without it, the reused pid
// would look alive and every acquire would time out.
// Note: lockOwnerLiveness re-probes the current process's start identity at
// recovery time, so this test depends on that probe answering within its 2s
// budget on the platform running it. A transient probe failure downgrades to
// the liveness path (pid alive → the lock is kept), turning the assertion red
// spuriously; the probe has been reliable on the macOS/Linux/Windows runners.
test('a lock whose pid was reused is recovered by start identity', async () => {
  const { currentProcessStartIdentity } = await import('./process-liveness.mjs')
  if (!currentProcessStartIdentity()) {
    // A platform whose start-identity probe is unavailable keeps the plain
    // liveness behaviour; there is nothing to pin here.
    return
  }
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, token: 'reused-pid-token', processStartIdentity: 'a-different-process' })
    )
    const { withCredentialsLock } = await import('./credentials-lock.mjs')
    let ran = false
    withCredentialsLock(root, () => {
      ran = true
    })
    assert.equal(ran, true, 'the reused-pid lock must be swept, not waited on')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
