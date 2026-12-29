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
// Note: recovery does not re-probe this process — `lockOwnerLiveness` reuses
// the start identity that `acquireCredentialsLock` resolved before the wait
// clock started — so this test no longer depends on a recovery-time probe
// answering inside its timeout, which is what made it flake on a loaded
// Windows runner. It still needs the platform probe to answer once, before the
// wait starts; where it cannot, there is nothing to pin and the test returns
// early.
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

// The same shape as above, but with the recovery probes injected: a reused pid
// is our own pid, and the module has already resolved our start identity while
// writing its own record, so re-probing it at recovery time is both unnecessary
// and the exact thing that was flaking. This pins that recovery sweeps the lock
// without spawning anything: neither probe may be called at all.
test('recovers a reused-pid lock without a live identity probe', async () => {
  const { currentProcessStartIdentity } = await import('./process-liveness.mjs')
  if (!currentProcessStartIdentity()) {
    // The shortcut reads the identity that this process cached for itself, so
    // there is nothing to pin where the platform probe cannot answer.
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
    let identityProbes = 0
    let livenessProbes = 0
    let ran = false
    withCredentialsLock(
      root,
      () => {
        ran = true
      },
      {
        probeProcessStartIdentity: () => {
          identityProbes += 1
          return { status: 'unknown' }
        },
        probeProcessLiveness: () => {
          livenessProbes += 1
          return 'alive'
        }
      }
    )
    assert.equal(ran, true, 'the cached identity must sweep the reused-pid lock')
    assert.equal(identityProbes, 0, 'our own pid must not be re-probed at recovery time')
    assert.equal(livenessProbes, 0, 'a known identity must not fall through to the liveness probe')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// One slow probe must not decide the outcome. The record belongs to another pid,
// so no shortcut applies and the acquire loop has to get its second attempt:
// the first probe is made to run its full timeout, which is what a PowerShell
// launch that gets killed at the boundary costs on a loaded host.
test('one indeterminate identity probe does not decide the outcome', async () => {
  const { processIdentityTimeoutMs } = await import('./process-liveness.mjs')
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 2_000_000_000, token: 'other-holder', processStartIdentity: 'a-different-process' })
    )
    const { withCredentialsLock } = await import('./credentials-lock.mjs')
    const waited = new Int32Array(new SharedArrayBuffer(4))
    let identityProbes = 0
    let ran = false
    withCredentialsLock(
      root,
      () => {
        ran = true
      },
      {
        probeProcessStartIdentity: () => {
          identityProbes += 1
          if (identityProbes === 1) {
            Atomics.wait(waited, 0, 0, processIdentityTimeoutMs)
            return { status: 'unknown' }
          }
          return { status: 'known', value: 'a-later-process' }
        },
        probeProcessLiveness: () => 'alive'
      }
    )
    assert.equal(ran, true, 'the loop must be able to try again after one indeterminate probe')
    assert.equal(identityProbes, 2, 'the retry must be the second identity probe')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// Mutual exclusion, and the reason the rejected alternative (treat an
// indeterminate identity as a dead holder and steal the lock) is not viable: an
// unknown probe is not evidence that the holder is gone. Under that design this
// test fails because the callback runs while the foreign holder still exists.
test("keeps a live foreign holder's lock when the identity probe is indeterminate", async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    const holder = { pid: 2_000_000_000, token: 'foreign-holder', processStartIdentity: 'a-different-process' }
    await writeFile(lockPath, JSON.stringify(holder))
    const { withCredentialsLock } = await import('./credentials-lock.mjs')
    let ran = false
    assert.throws(
      () =>
        withCredentialsLock(
          root,
          () => {
            ran = true
          },
          {
            probeProcessStartIdentity: () => ({ status: 'unknown' }),
            probeProcessLiveness: () => 'alive'
          }
        ),
      /Timed out waiting for TokenBoard credentials lock/
    )
    assert.equal(ran, false, 'an indeterminate probe must not let a second writer in')
    assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), holder, 'the holder record must be left intact')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// A contract on the two constants rather than a stopwatch: proving the retry
// behaviour by waiting would need two full identity probes (over four seconds)
// and would still only demonstrate it on the machine that ran it, while the
// question is purely arithmetic — the budget has to afford more than one probe.
// Shrink either constant and this test goes red without timing anything.
test('the credentials wait budget can afford two identity probes', async () => {
  const { processIdentityTimeoutMs } = await import('./process-liveness.mjs')
  const { lockWaitTimeoutMs } = await import('./credentials-lock.mjs')
  assert.ok(
    lockWaitTimeoutMs >= 2 * processIdentityTimeoutMs + 1_000,
    `lockWaitTimeoutMs ${lockWaitTimeoutMs} must stay above two identity probes (${processIdentityTimeoutMs} each) plus margin`
  )
})
