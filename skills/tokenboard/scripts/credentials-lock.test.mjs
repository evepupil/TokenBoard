import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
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
// wait starts; where it cannot, there is nothing to pin and the test reports
// itself skipped.
test('a lock whose pid was reused is recovered by start identity', async (t) => {
  const { currentProcessStartIdentity } = await import('./process-liveness.mjs')
  if (!currentProcessStartIdentity()) {
    // A platform whose start-identity probe is unavailable keeps the plain
    // liveness behaviour; there is nothing to pin here. Skip visibly instead
    // of returning silently, so a green run never hides a zero-assertion pass.
    t.skip('the platform start-identity probe did not answer; nothing to pin')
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
// is our own pid, and re-probing it at recovery time is both unnecessary and
// the exact thing that was flaking. Scope of the zero-spawn claim: the counters
// below only cover the *injected* probes — neither injected probe may be called
// at all. The real spawn is eliminated a different way, by the shortcut hitting
// this process's cached identity, and in this test the cache is warmed by the
// gate call at the top of it, not by a separate resolution inside
// `acquireCredentialsLock`.
test('recovers a reused-pid lock without a live identity probe', async (t) => {
  const { currentProcessStartIdentity } = await import('./process-liveness.mjs')
  if (!currentProcessStartIdentity()) {
    // The shortcut reads the identity that this process cached for itself, so
    // there is nothing to pin where the platform probe cannot answer. Skip
    // visibly instead of returning silently, same as the test above.
    t.skip('this process has no cached start identity; nothing to pin')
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

// A contract on the constants rather than a stopwatch: proving the retry
// behaviour by waiting would need two full identity probes (over four seconds)
// and would still only demonstrate it on the machine that ran it, while the
// question is purely arithmetic — the budget has to afford more than one probe.
// Shrink the budget or raise either probe timeout and these assertions go red
// without timing anything.
//
// Assertion 1 pins the in-contract worst iteration: with a cold identity cache
// and our own pid, `startIdentityForPid` spends two start-identity probes back
// to back (`currentProcessStartIdentity` does not cache a non-`known` result,
// so the fallback probe runs too), while the liveness leg is a transient
// `kill(0)` on every supported runtime. The budget must cover that 2 × 2s and
// still leave room to start a second attempt.
//
// Assertion 2 pins the stranger-pid iteration on Windows where
// `supportsReliableSignalZero` is false (Node < 22.16, or any 23.x — all
// outside `engines`): liveness falls back to a tasklist spawn, so one identity
// probe plus one tasklist probe must fit with 1s of headroom left for
// `lockRetryDelayMs` and spawn overhead.
//
// Known residual deliberately not covered here: on that same Windows corner,
// with a cold cache and our own pid, one iteration costs
// 2 + 2 + 2 = 6s — exactly the budget — so that corner can still see zero
// retries. It is accepted because the runtime itself is out of contract (the
// entry points only warn); closing it means removing the duplicate self-pid
// probe, which needs a reshape of the injected-probe test cases and is tracked
// as a follow-up.
test('the credentials wait budget can afford two identity probes', async () => {
  const { processIdentityTimeoutMs, tasklistTimeoutMs } = await import('./process-liveness.mjs')
  const { lockWaitTimeoutMs } = await import('./credentials-lock.mjs')
  // In-contract worst case: two self-pid identity probes, transient liveness;
  // a second attempt must still fit.
  assert.ok(
    lockWaitTimeoutMs >= 2 * processIdentityTimeoutMs + 1_000,
    `lockWaitTimeoutMs ${lockWaitTimeoutMs} must stay above two identity probes (${processIdentityTimeoutMs} each) plus margin`
  )
  // Out-of-contract Windows worst case for a stranger pid: one identity probe
  // plus one tasklist probe, with 1s of headroom left for `lockRetryDelayMs`
  // and spawn overhead.
  assert.ok(
    lockWaitTimeoutMs >= processIdentityTimeoutMs + tasklistTimeoutMs + 1_000,
    `lockWaitTimeoutMs ${lockWaitTimeoutMs} must stay at least 1s above one identity probe plus one tasklist probe (${processIdentityTimeoutMs} + ${tasklistTimeoutMs})`
  )
})

// K1a-2: a crashed holder's bare pid can be recycled onto this very process.
// Without an identity on the record, the plain liveness probe answers `alive`
// forever for our own pid, and every credential write times out on the full
// budget until the pid changes — the permanent-wedge shape. The coordinator
// locks refuse this (the bare-own-pid rule in `isLockOwnerActive`): a self-pid record that is
// not one of this process's live leases is stale.
test('reclaims a lock recorded for this pid with no identity and no active lease', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, token: 'recycled-owner' }))
    const { withCredentialsLock } = await import('./credentials-lock.mjs')
    let ran = false
    // Both probes say the holder is alive: only the lease registry can tell a
    // recycled pid from a genuinely held lease, so it must decide the outcome.
    withCredentialsLock(
      root,
      () => {
        ran = true
      },
      {
        probeProcessLiveness: () => 'alive',
        probeProcessStartIdentity: () => ({ status: 'unknown' })
      }
    )
    assert.equal(ran, true, 'a self-pid record with no live lease must be reclaimed, not waited on')
    assert.equal(existsSync(lockPath), false, 'the reclaimed lock must be released once the callback returns')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// The same rule read from the other side: a self-pid record that IS this
// process's own active lease must stay alive. Stealing it would let a nested
// acquisition walk over the outer critical section — the mutual-exclusion
// direction the reclaim must not weaken.
test('never reclaims this process own active lease on a same-root re-entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    const { assertCredentialsLockOwnership, withCredentialsLock } = await import('./credentials-lock.mjs')
    let innerRan = false
    let innerTimedOut = false
    let stillOwnedAfterInner = false
    withCredentialsLock(
      root,
      () => {
        try {
          withCredentialsLock(
            root,
            () => {
              innerRan = true
            },
            { probeProcessLiveness: () => 'alive' }
          )
        } catch (error) {
          innerTimedOut = /Timed out waiting for TokenBoard credentials lock/.test(error.message)
        }
        stillOwnedAfterInner = (() => {
          try {
            assertCredentialsLockOwnership(root)
            return true
          } catch {
            return false
          }
        })()
      },
      { probeProcessLiveness: () => 'alive' }
    )
    assert.equal(innerRan, false, 'a re-entry must not steal this process own lease')
    assert.equal(innerTimedOut, true, 'the re-entry has to wait the budget and fail')
    assert.equal(stillOwnedAfterInner, true, 'the outer lease must still be intact after the failed re-entry')
    assert.equal(existsSync(lockPath), false, 'the outer release must remove the lock it still owns')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// K1a-7: when the lock path is a directory, the old recovery renamed the
// whole directory into a `.stale-*` quarantine and the non-recursive cleanup
// then threw a bare ERR_FS_EISDIR — leaving the "lock" parked in a leftover
// quarantine file with nothing at the lock path. The directory fence must
// fail with a message that names the shape, leave the directory untouched at
// the lock path, and create no quarantine remnant.
test('a directory at the lock path fails with a clear error and leaves no quarantine behind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    mkdirSync(lockPath)
    const { withCredentialsLock } = await import('./credentials-lock.mjs')
    let ran = false
    assert.throws(
      () =>
        withCredentialsLock(root, () => {
          ran = true
        }),
      /credentials lock path is a directory/
    )
    assert.equal(ran, false)
    assert.equal(statSync(lockPath).isDirectory(), true, 'the directory at the lock path must not be deleted')
    const leftovers = readdirSync(root).filter((name) => name.includes('.stale-'))
    assert.deepEqual(leftovers, [], 'no quarantine remnant may be left behind')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// K1a-6: every acquire attempt writes `${lockPath}.pending-<pid>-<token>`
// before linking it. A kill between write and link leaves the file forever —
// nothing swept them. A successful acquire now cleans up the remnants named
// for this pid (they can only come from this process's own interrupted
// attempts); another pid's pending files and the `.stale-*` quarantines
// (kept deliberately as forensic evidence of a displaced lock) stay put.
test('a successful acquire sweeps pending remnants left by this pid only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    const selfRemnant = `${lockPath}.pending-${process.pid}-crashed-attempt`
    const otherRemnant = `${lockPath}.pending-${process.pid + 1_000_000}-someone-else`
    const staleRemnant = `${lockPath}.stale-evidence`
    writeFileSync(selfRemnant, '{}')
    writeFileSync(otherRemnant, '{}')
    writeFileSync(staleRemnant, '{}')
    const { withCredentialsLock } = await import('./credentials-lock.mjs')
    let ran = false
    withCredentialsLock(root, () => {
      ran = true
    })
    assert.equal(ran, true)
    assert.equal(
      existsSync(selfRemnant),
      false,
      "this pid's stale pending remnant must be swept after a successful acquire"
    )
    assert.equal(existsSync(otherRemnant), true, "another pid's pending file must not be touched")
    assert.equal(existsSync(staleRemnant), true, '.stale quarantines are forensic evidence and stay unclaimed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// The own-pid reclaim rule in `lockOwnerLiveness` claims to mirror the
// coordinator lock's `isLockOwnerActive` (lease registry ahead of the identity
// branch, bare-own-pid stale ahead of the external liveness fallback, and an
// indeterminate identity probe staying conservative). Comments cannot hold a
// mirror honest — this guard parses both function bodies and asserts the
// branch order, so a drift in either half goes red the way the
// usage-sources/usage-core mirror does. The marker regexes are the contract:
// renaming a branch shape here means consciously re-deriving the mirror in
// both modules, not editing this test alone.
test('the credentials lock own-pid rule mirrors the coordinator lock', () => {
  const read = (name) => readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8')

  const functionBody = (source, name, file) => {
    const start = source.indexOf(`function ${name}(`)
    assert.notEqual(
      start,
      -1,
      `${file}: function ${name} is gone — semantic drift: the mirrored rule was deleted or renamed`
    )
    const stop = source.indexOf('\n}', start)
    assert.notEqual(stop, -1, `${file}: could not find the end of ${name}`)
    return source.slice(start, stop)
  }

  // P3-B: collapse whitespace and tolerate statement braces so a purely
  // formal tidy-up of either half (line wrapping, `return false` becoming a
  // braced block, quote style) cannot read as semantic drift. The markers
  // below therefore match RULES, not their surface text; a red here means a
  // branch was removed, renamed, or reordered — never merely reformatted.
  const squash = (text) => text.replace(/\s+/g, ' ')

  const coordinator = squash(functionBody(read('coordinator-lock.mjs'), 'isLockOwnerActive', 'coordinator-lock.mjs'))
  const credentials = squash(functionBody(read('credentials-lock.mjs'), 'lockOwnerLiveness', 'credentials-lock.mjs'))

  const marker = (body, pattern, file, label) => {
    const index = body.search(pattern)
    assert.notEqual(
      index,
      -1,
      `${file}: ${label} is missing — semantic drift (rule removed or renamed). ` +
        'If the rule is present but phrased differently, diff the two functions before touching this guard.'
    )
    return index
  }

  // 1) both consult the in-memory lease registry before honoring a record's
  //    start identity.
  const coordinatorLease = marker(
    coordinator,
    /activeOwners\.has\(\s*lockOwnerKey/,
    'coordinator-lock.mjs',
    'the activeLease registry check'
  )
  const coordinatorIdentity = marker(
    coordinator,
    /if \(\s*record\.processStartIdentity\s*\)/,
    'coordinator-lock.mjs',
    'the identity branch'
  )
  assert.ok(
    coordinatorLease < coordinatorIdentity,
    'coordinator: semantic drift — the lease check must precede the identity branch'
  )

  const credentialsLease = marker(
    credentials,
    /heldLeaseKeys\.has\(\s*leaseKey/,
    'credentials-lock.mjs',
    'the activeLease registry check'
  )
  const credentialsIdentity = marker(
    credentials,
    /if \(\s*owner\.processStartIdentity\s*\)/,
    'credentials-lock.mjs',
    'the identity branch'
  )
  assert.ok(
    credentialsLease < credentialsIdentity,
    'credentials: semantic drift — the lease check must precede the identity branch'
  )

  // 2) a bare own-pid record with no lease is declared stale before the
  //    external liveness probe is consulted (own-pid liveness answers alive).
  const coordinatorSelfStale = marker(
    coordinator,
    /if \(\s*pid === runtime\.process\.pid\s*\)\s*\{?\s*return false\b/,
    'coordinator-lock.mjs',
    'the bare-own-pid stale rule'
  )
  const coordinatorProbe = coordinator.lastIndexOf('probeProcessLiveness')
  assert.notEqual(coordinatorProbe, -1, 'coordinator-lock.mjs: semantic drift — the liveness fallback is gone')
  assert.ok(
    coordinatorIdentity < coordinatorSelfStale,
    'coordinator: semantic drift — the identity verdict must outrank the bare-own-pid rule'
  )
  assert.ok(
    coordinatorSelfStale < coordinatorProbe,
    'coordinator: semantic drift — the bare-own-pid stale rule must precede the external probe'
  )

  const credentialsSelfStale = marker(
    credentials,
    /if \(\s*!owner\.processStartIdentity\s*\)\s*\{?\s*return ['"]dead['"]/,
    'credentials-lock.mjs',
    'the bare-own-pid stale rule'
  )
  const credentialsProbe = credentials.lastIndexOf('probeProcessLiveness')
  assert.notEqual(credentialsProbe, -1, 'credentials-lock.mjs: semantic drift — the liveness fallback is gone')
  assert.ok(
    credentialsLease < credentialsSelfStale,
    'credentials: semantic drift — the stale verdict may only fire for a record with no live lease'
  )
  assert.ok(
    credentialsSelfStale < credentialsIdentity,
    "credentials: semantic drift — the bare-own-pid 'dead' verdict must stay gated on the missing identity"
  )
  assert.ok(
    credentialsSelfStale < credentialsProbe,
    'credentials: semantic drift — the bare-own-pid stale rule must precede the external probe'
  )

  // 3) neither half short-circuits an indeterminate identity probe to
  //    dead/alive; both keep the conservative liveness fallthrough.
  assert.equal(
    /status === ['"]unknown['"]/.test(coordinator),
    false,
    'coordinator: semantic drift — an unknown identity verdict must not be short-circuited'
  )
  assert.equal(
    /status === ['"]unknown['"]/.test(credentials),
    false,
    'credentials: semantic drift — an unknown identity verdict must not be short-circuited'
  )
})

// P2-3: `releaseCredentialsLock` must stay strict for the credential writers
// (config.mjs, device-link.mjs, rotate-token.mjs, setup.mjs). The baseline
// threw when the lock file vanished mid-section; this wave needs a silent
// release only for uninstall's directory wipe, so the tolerance is an
// explicit per-caller option. Nothing had pinned the release-time throw at
// all (the config.test case pins the pre-write fence) — these tests close
// that gap.
test('release rejects a vanished lock file by default', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    const { withCredentialsLock } = await import('./credentials-lock.mjs')
    assert.throws(
      () =>
        withCredentialsLock(root, () => {
          rmSync(lockPath, { force: true })
        }),
      /credentials lock ownership changed/
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// Without the option (the four credential writers) a foreign record at the
// path keeps the baseline throw. WITH the option it must NOT throw: CI
// (ubuntu-latest, ext4) showed a foreign file recreated after the directory
// wipe can land on the SAME dev/ino as our deleted record, so "same inode"
// cannot distinguish an in-place rewrite from a recreate-after-wipe. Release
// is therefore content-governed: the option skips any foreign state and
// never removes it; unlinking still requires our pid+token to match.
test('release rejects a displaced lock file only without the option', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    const { withCredentialsLock } = await import('./credentials-lock.mjs')
    assert.throws(
      () =>
        withCredentialsLock(root, () => {
          writeFileSync(lockPath, JSON.stringify({ pid: 999_998, token: 'replacement' }))
        }),
      /credentials lock ownership changed/
    )
    rmSync(lockPath, { force: true })

    const value = withCredentialsLock(
      root,
      () => {
        writeFileSync(lockPath, JSON.stringify({ pid: 999_998, token: 'replacement' }))
        return 'tolerated'
      },
      {},
      { tolerateLockRemoval: true }
    )
    assert.equal(value, 'tolerated', 'the option must skip a foreign record instead of failing the caller')
    assert.deepEqual(
      JSON.parse(readFileSync(lockPath, 'utf8')),
      { pid: 999_998, token: 'replacement' },
      'skipping must never delete the foreign record either'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('tolerateLockRemoval releases quietly when the callback deleted the lock file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    const { withCredentialsLock } = await import('./credentials-lock.mjs')
    const value = withCredentialsLock(
      root,
      () => {
        rmSync(lockPath, { force: true })
        return 'removed'
      },
      {},
      { tolerateLockRemoval: true }
    )
    assert.equal(value, 'removed')
    assert.equal(existsSync(lockPath), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// P3-2: after the config-directory wipe, another writer can recreate the
// directory and its own lock in the window before our release. A successful
// uninstall must not report failure because somebody else's fresh record now
// sits at the path — the option makes release skip foreign records without
// ever deleting them.
test('tolerateLockRemoval survives a foreign lock recreated right after the wipe', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    const { withCredentialsLock } = await import('./credentials-lock.mjs')
    let ran = false
    const value = withCredentialsLock(
      root,
      () => {
        rmSync(root, { recursive: true, force: true })
        mkdirSync(root, { recursive: true, mode: 0o700 })
        writeFileSync(lockPath, JSON.stringify({ pid: 999_997, token: 'recreated-foreign' }))
        ran = true
        return 'wiped'
      },
      {},
      { tolerateLockRemoval: true }
    )
    assert.equal(ran, true)
    assert.equal(value, 'wiped', 'the uninstall must report success when a foreign lock took the path back')
    assert.deepEqual(JSON.parse(readFileSync(lockPath, 'utf8')), { pid: 999_997, token: 'recreated-foreign' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// P3-7: the sweep prefix comes from `runtimePid(runtime)`, so a `runtime`
// seam that names another (live) pid would unlink that process's in-flight
// `.pending-*` between its write and link — turning its next `linkSync` into
// a bare ENOENT instead of a retry. The seam is test-only today, but the
// sweep must be gated on the process identity that actually names the files:
// only this real pid may sweep its own remnants.
test('the pending sweep never fires under an injected foreign pid', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  const foreignPid = process.pid + 1_000_001
  try {
    const foreignPending = `${lockPath}.pending-${foreignPid}-their-live-attempt`
    writeFileSync(foreignPending, '{}')
    const { withCredentialsLock } = await import('./credentials-lock.mjs')
    let ran = false
    withCredentialsLock(
      root,
      () => {
        ran = true
      },
      { process: { pid: foreignPid } }
    )
    assert.equal(ran, true, 'acquire itself must still work under the injected pid')
    assert.equal(
      existsSync(foreignPending),
      true,
      'the sweep must not delete pending files named for a pid that is not ours'
    )
    rmSync(foreignPending, { force: true })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// P3-D (r3 coverage gap, pre-existing since the recovery path was written):
// `probeProcessLiveness` has a third answer — `'unknown'`
// (`process-liveness.mjs`, the Windows tasklist branch when reliable signal-0
// is unavailable). The recovery gate is `lockOwnerLiveness(...) !== 'dead'`,
// so 'unknown' KEEPS the lock; a `=== 'alive'` rewrite would sweep a possibly
// live holder's lock. No case had ever injected a liveness result of
// 'unknown' (only identity-indeterminate ones), so that mutation was
// invisible. The shape is narrow — Windows on a Node outside `engines`, the
// known residual the module header records — but one case costs nothing and
// it is the mirror of K1b's "unknown must not be judged dead".
test("keeps a foreign holder's lock when the LIVENESS probe is indeterminate", async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-credentials-lock-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    // No start identity on the record, foreign pid: liveness is the last word.
    const holder = { pid: 2_000_000_001, token: 'indeterminate-holder' }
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
            probeProcessLiveness: () => 'unknown',
            probeProcessStartIdentity: () => ({ status: 'unknown' })
          }
        ),
      /Timed out waiting for TokenBoard credentials lock/
    )
    assert.equal(ran, false, 'an indeterminate liveness probe must not admit a second writer')
    assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), holder, 'the holder record must be left intact')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
