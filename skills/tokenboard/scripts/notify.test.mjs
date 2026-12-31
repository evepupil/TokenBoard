import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  claimDispatchLock,
  defaultNotifyCooldownMs,
  defaultNotifyFailureBackoffMs,
  executeTokenBoardSync,
  readNotifyCooldownMs,
  readNotifyFailureBackoffMs,
  readNotifyWorkerErrors,
  recordNotifyWorkerError,
  releaseDispatchLock,
  runNotify,
  runNotifyCli,
  scheduleTrailingNotify,
  waitTrailingDelay
} from './notify.mjs'
import { memoryFileMap, memoryPathStartsWith, sameMemoryPath } from './coordinator-test-helpers.mjs'
import { maxHookSyncTimeoutMs } from './sync.mjs'

test('notify uses a fifteen-minute cooldown by default', () => {
  assert.equal(defaultNotifyCooldownMs, 900_000)
  assert.equal(readNotifyCooldownMs(undefined, {}), 900_000)
})

test('notify accepts an explicit bounded cooldown configuration', () => {
  assert.equal(readNotifyCooldownMs(undefined, { TOKENBOARD_NOTIFY_COOLDOWN_MS: '60000' }), 60_000)
  assert.equal(readNotifyCooldownMs(undefined, { TOKENBOARD_NOTIFY_COOLDOWN_MS: '3600000' }), 3_600_000)
})

// Two hours is the requested ceiling: a hook-triggered ccusage scan costs 4.6-7.6 GB of
// resident memory per run, and at the old one-hour cap a busy session still turned into
// five full scans an afternoon. Above the cap the value is rejected rather than clamped —
// a silently shortened cooldown would keep the load the operator was trying to remove.
test('notify accepts a cooldown up to two hours', () => {
  assert.equal(readNotifyCooldownMs(undefined, { TOKENBOARD_NOTIFY_COOLDOWN_MS: '7200000' }), 7_200_000)
  assert.equal(readNotifyCooldownMs(undefined, {}, 7_200_000), 7_200_000)
})

test('notify waits ten minutes after a failed run by default', () => {
  assert.equal(defaultNotifyFailureBackoffMs, 600_000)
  assert.equal(readNotifyFailureBackoffMs(undefined, {}), 600_000)
  assert.equal(readNotifyFailureBackoffMs(undefined, { TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS: '120000' }), 120_000)
  // 0 is the documented off switch and must survive the validator's minimum.
  assert.equal(readNotifyFailureBackoffMs(undefined, { TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS: '0' }), 0)
  assert.throws(
    () => readNotifyFailureBackoffMs(undefined, { TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS: '30000' }),
    /must be 0 or between/
  )
  assert.throws(
    () => readNotifyFailureBackoffMs(undefined, { TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS: 'soon' }),
    /integer number of milliseconds/
  )
})

// A shell that exports `TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS=` with nothing after it means
// "unset", the same rule the neighbouring cooldown follows. Reading it as a value would
// silently override a config file that disabled the backoff with `0`.
test('an empty backoff environment variable falls through to the config file', () => {
  assert.equal(readNotifyFailureBackoffMs(undefined, { TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS: '' }, 0), 0)
  assert.equal(readNotifyFailureBackoffMs(undefined, { TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS: '' }, 120_000), 120_000)
  assert.equal(readNotifyFailureBackoffMs(undefined, { TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS: '' }), 600_000)
})

test('notify carries its cooldown configuration into a trailing process', () => {
  const files = memoryFileMap([['/state/last-success.json', '2026-05-22T10:00:00.000Z']])
  const spawned = []
  const env = { TOKENBOARD_NOTIFY_COOLDOWN_MS: '60000' }
  const result = runNotify({
    argv: ['--source', 'codex'],
    env,
    stateDir: '/state',
    ...memoryFileOps(files),
    now: () => Date.parse('2026-05-22T10:00:30.000Z'),
    mkdir: () => {},
    exists: (path) => files.has(path),
    readdir: () => [],
    writeFile: (path, value, options = {}) => {
      if (options.flag === 'wx' && files.has(path)) {
        const error = new Error(`EEXIST: ${path}`)
        error.code = 'EEXIST'
        throw error
      }
      files.set(path, String(value))
    },
    spawnDetached: (command, args, options) => {
      spawned.push({ command, args, options })
      return { pid: 704, unref: () => {} }
    },
    executeSync: () => {
      throw new Error('should not run')
    }
  })

  assert.equal(result.cooldownRemainingMs, 30_000)
  assert.equal(result.trailingScheduled, true)
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].options.env.TOKENBOARD_NOTIFY_COOLDOWN_MS, '60000')
})

test('notify rejects invalid cooldown configuration', () => {
  for (const value of ['0', '59999', '7200001', '15m', '900000.5']) {
    assert.throws(
      () => readNotifyCooldownMs(undefined, { TOKENBOARD_NOTIFY_COOLDOWN_MS: value }),
      /TOKENBOARD_NOTIFY_COOLDOWN_MS/
    )
  }
})

test('notify leaves queued work intact when cooldown configuration is invalid', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-invalid-cooldown-'))
  const signalPath = join(root, 'notify.signal.d', 'codex.json')
  const errors = []

  try {
    await mkdir(join(root, 'notify.signal.d'), { recursive: true })
    await writeFile(signalPath, `${JSON.stringify({ source: 'codex' })}\n`)
    const exitCode = await runNotifyCli({
      env: {
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root,
        TOKENBOARD_NOTIFY_COOLDOWN_MS: 'invalid'
      },
      readConfig: () => ({ updatedAt: 'test-version' }),
      configDir: () => root,
      error: (message) => errors.push(message),
      runNotify: (options) => runNotify({ ...options, argv: ['--source', 'codex'] })
    })

    assert.equal(exitCode, 1)
    assert.deepEqual(errors, ['TOKENBOARD_NOTIFY_COOLDOWN_MS must be an integer number of milliseconds'])
    assert.match(await readFile(signalPath, 'utf8'), /"source":"codex"/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify CLI reports an unrecovered coordinator error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-fatal-'))
  const errors = []
  try {
    const exitCode = await runNotifyCli({
      env: { TOKENBOARD_CONFIG_DIR: root, TOKENBOARD_STATE_DIR: root },
      readConfig: () => ({ updatedAt: 'test-version' }),
      configDir: () => root,
      error: (message) => errors.push(message),
      runNotify: () => ({ error: 'Invalid TokenBoard signal recovery journal', trailingScheduled: false })
    })

    assert.equal(exitCode, 1)
    assert.deepEqual(errors, ['Invalid TokenBoard signal recovery journal'])
    // The hook handler spawns this process with stdio ignored, so the fatal
    // message also lands in the state directory where status.mjs can read it.
    const recorded = readNotifyWorkerErrors(root)
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0].message, 'Invalid TokenBoard signal recovery journal')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// A detached worker's failure must not write a credential-bearing URL or token
// into a file that outlives the process.
test('the worker error log redacts credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-fatal-redact-'))
  try {
    await runNotifyCli({
      env: { TOKENBOARD_CONFIG_DIR: root, TOKENBOARD_STATE_DIR: root },
      readConfig: () => ({ updatedAt: 'test-version' }),
      configDir: () => root,
      error: () => {},
      runNotify: () => ({
        error: 'POST https://user:tb_upload_secret@host.example/ingest failed',
        trailingScheduled: false
      })
    })

    const raw = await readFile(join(root, 'notify-worker-errors.log'), 'utf8')
    assert.doesNotMatch(raw, /tb_upload_secret/)
    assert.doesNotMatch(raw, /user:/)
    assert.match(raw, /https:\/\/host\.example\/ingest/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// The endpoint survives (with credentials stripped) — that is what the
// operator needs — but a filesystem path in the same message still names the
// home directory, and this file is read back by status and pasted into issues.
test('the worker error log redacts local paths but keeps the endpoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-fatal-redact-path-'))
  try {
    await runNotifyCli({
      env: { TOKENBOARD_CONFIG_DIR: root, TOKENBOARD_STATE_DIR: root },
      readConfig: () => ({ updatedAt: 'test-version' }),
      configDir: () => root,
      error: () => {},
      runNotify: () => ({
        error: 'POST https://host.example/ingest failed: EACCES reading /Users/Alice Bob/.tokenboard/state.json',
        trailingScheduled: false
      })
    })

    const raw = await readFile(join(root, 'notify-worker-errors.log'), 'utf8')
    assert.doesNotMatch(raw, /Alice|Bob/)
    assert.doesNotMatch(raw, /\.tokenboard[\\/]state\.json/)
    assert.match(raw, /https:\/\/host\.example\/ingest/)
    assert.match(raw, /<path>/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// The append has to be one `O_APPEND` write, not a read-modify-rewrite. Rewriting the whole file
// truncates before it writes, so `status.mjs` (which reads this while a detached worker appends)
// could see it empty and drop the earlier entries; temp-file-plus-rename fixed that reader but
// silently dropped a *concurrent* appender's entry instead. Both halves are pinned here: a second
// worker's line survives, and the bound still converges by trimming only once the file outgrows it.
test('a concurrent worker entry survives the append', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-fatal-race-'))
  const logPath = join(root, 'notify-worker-errors.log')
  try {
    await writeFile(logPath, '{"message":"initial","at":null}\n')

    // Worker B lands in the middle of worker A's append — between the point where the old
    // implementation took its snapshot and where it rewrote the file. With an append-only write
    // there is no snapshot to be stale, so both entries survive regardless of the interleaving.
    let injected = false
    recordNotifyWorkerError(logPath, 'worker-A', {
      appendFile: (path, value, options) => {
        if (!injected) {
          injected = true
          recordNotifyWorkerError(logPath, 'worker-B')
        }
        return appendFileSync(path, value, options)
      }
    })

    const recorded = readNotifyWorkerErrors(root)
    assert.deepEqual(recorded.map((entry) => entry.message).sort(), ['initial', 'worker-A', 'worker-B'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the worker error log is trimmed once it outgrows the bound', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-fatal-bound-'))
  const logPath = join(root, 'notify-worker-errors.log')
  try {
    // Already over the 64 KiB cap, so this write takes the trim branch. The earlier version of
    // this test used a 60 KiB filler and never reached it — every assertion passed on the append
    // path, so the trim could have been deleted without a failure.
    const filler = `${JSON.stringify({ message: 'x'.repeat(70 * 1024), at: null })}\n`
    await writeFile(logPath, filler)
    const before = readFileSync(logPath, 'utf8').length
    assert.ok(before > 64 * 1024, `fixture must start over the cap, was ${before} bytes`)

    let rewrites = 0
    recordNotifyWorkerError(logPath, 'after-trim', {
      writeFile: (...args) => {
        rewrites += 1
        return writeFileSync(...args)
      }
    })

    assert.equal(rewrites, 1, 'an over-cap log is rewritten, not appended to')
    const after = readFileSync(logPath, 'utf8')
    assert.ok(after.length <= 64 * 1024, `log is ${after.length} bytes, over the cap`)
    assert.match(after, /after-trim/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify CLI preserves and reports a malformed recovery journal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-recovery-journal-'))
  const journalPath = join(root, 'notify.signal.recovery.900.1.deadbeef.json')
  const errors = []

  try {
    await writeFile(journalPath, '{not-json}\n')
    const exitCode = await runNotifyCli({
      env: { TOKENBOARD_CONFIG_DIR: root, TOKENBOARD_STATE_DIR: root },
      readConfig: () => ({ updatedAt: 'test-version' }),
      configDir: () => root,
      error: (message) => errors.push(message),
      runNotify: (options) => runNotify({ ...options, argv: ['--source', 'codex'] })
    })

    assert.equal(exitCode, 1)
    assert.match(errors[0], /Invalid TokenBoard signal recovery journal/)
    assert.equal(await readFile(journalPath, 'utf8'), '{not-json}\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify CLI keeps a scheduled retry for a coordinator error', async () => {
  const errors = []
  const exitCode = await runNotifyCli({
    env: { TOKENBOARD_CONFIG_DIR: '/state', TOKENBOARD_STATE_DIR: '/state' },
    readConfig: () => ({ updatedAt: 'test-version' }),
    configDir: () => '/state',
    error: (message) => errors.push(message),
    runNotify: () => ({ error: 'lock timeout', trailingScheduled: true })
  })

  assert.equal(exitCode, 0)
  assert.deepEqual(errors, ['TokenBoard hook sync retry scheduled after error: lock timeout'])
})

test('notify passes the coordinator lock token to its child sync', () => {
  let invocation

  const result = executeTokenBoardSync('codex', {
    nodePath: '/usr/bin/node',
    syncScriptPath: '/repo/sync.mjs',
    env: { TOKENBOARD_STATE_DIR: '/state' },
    lockToken: 'coordinator-token',
    spawn: (command, args, options) => {
      invocation = { command, args, options }
      return { status: 0 }
    }
  })

  assert.deepEqual(result, { source: 'codex', exitCode: 0 })
  assert.equal(invocation.command, '/usr/bin/node')
  assert.deepEqual(invocation.args, ['/repo/sync.mjs', '--mode', 'sync', '--source', 'codex', '--hook'])
  assert.equal(invocation.options.env.TOKENBOARD_COORDINATOR_LOCK_HELD, '1')
  assert.equal(invocation.options.env.TOKENBOARD_COORDINATOR_LOCK_TOKEN, 'coordinator-token')
  assert.equal(invocation.options.env.TOKENBOARD_STATE_DIR, '/state')
})

// The hook child's whole stdout/stderr are captured to build the failure message, and Node's
// default maxBuffer (1 MiB) is smaller than a diagnostic-heavy run prints. An ENOBUFS kill
// mid-run would be indistinguishable from a real sync failure and would repeat deterministically
// on every retry of the same hook event — so the capture needs the explicit headroom every
// other spawn in the skill sets.
test('notify bounds the hook child capture with an explicit maxBuffer', () => {
  let options
  executeTokenBoardSync('codex', {
    syncScriptPath: '/repo/sync.mjs',
    env: {},
    lockToken: 'coordinator-token',
    spawn: (command, args, opts) => {
      options = opts
      return { status: 0 }
    }
  })

  assert.equal(options.maxBuffer, 64 * 1024 * 1024)
})

test('notify carries the sync phase timings back to the coordinator', () => {
  const result = executeTokenBoardSync('claude-code', {
    syncScriptPath: '/repo/sync.mjs',
    env: { TOKENBOARD_STATE_DIR: '/state' },
    lockToken: 'coordinator-token',
    spawn: () => ({
      status: 0,
      stdout: JSON.stringify({ upserted: 3, timings: { ccusageDaily: 91_000, ccusageSession: 40_500, upload: 220 } })
    })
  })

  assert.deepEqual(result, {
    source: 'claude-code',
    exitCode: 0,
    timings: { ccusageDaily: 91_000, ccusageSession: 40_500, upload: 220 }
  })
})

// The hook path is the one that runs unattended, so a child that printed
// something unexpected must not turn a successful sync into a failed one.
test('notify ignores unparseable or non-numeric sync timings', () => {
  for (const stdout of [
    undefined,
    '',
    'not json',
    '[]',
    JSON.stringify({ upserted: 1 }),
    JSON.stringify({ timings: 'x' })
  ]) {
    const result = executeTokenBoardSync('codex', {
      syncScriptPath: '/repo/sync.mjs',
      env: { TOKENBOARD_STATE_DIR: '/state' },
      lockToken: 'coordinator-token',
      spawn: () => ({ status: 0, stdout })
    })
    assert.deepEqual(result, { source: 'codex', exitCode: 0 }, `stdout: ${String(stdout)}`)
  }

  const filtered = executeTokenBoardSync('codex', {
    syncScriptPath: '/repo/sync.mjs',
    env: { TOKENBOARD_STATE_DIR: '/state' },
    lockToken: 'coordinator-token',
    spawn: () => ({
      status: 0,
      stdout: JSON.stringify({ timings: { upload: 5, bogus: 'slow', negative: -1 } })
    })
  })
  assert.deepEqual(filtered.timings, { upload: 5 })
})

test('notify refuses to start a hook sync without coordinator lock ownership', () => {
  assert.throws(
    () =>
      executeTokenBoardSync('codex', {
        spawn: () => {
          throw new Error('should not spawn')
        }
      }),
    /coordinator lock token is required/
  )
})

test('notify forwards the resource-pressure probe to the coordinator', () => {
  let runs = 0
  const result = runNotify({
    argv: ['--source', 'codex'],
    stateDir: '/state',
    cooldownMs: 0,
    mkdir: () => {},
    exists: () => false,
    readFile: () => {
      const error = new Error('ENOENT')
      error.code = 'ENOENT'
      throw error
    },
    writeFile: () => {},
    unlink: () => {},
    resourcePressure: () => ({ pressured: true, reason: 'memory', detail: 'memory free 2% < 10%' }),
    executeSync: () => {
      runs += 1
      return {}
    }
  })

  assert.equal(runs, 0)
  assert.equal(result.skippedSync, true)
  assert.equal(result.skippedReason, 'resource-pressure')
})

test('notify runs source-specific sync through coordinator', () => {
  const calls = []
  const result = runNotify({
    argv: ['--source', 'codex'],
    stateDir: '/state',
    cooldownMs: 0,
    mkdir: () => {},
    exists: () => false,
    readFile: () => {
      const error = new Error('ENOENT')
      error.code = 'ENOENT'
      throw error
    },
    writeFile: () => {},
    unlink: () => {},
    executeSync: (trigger, lockToken) => {
      calls.push({ lockToken, trigger })
      return { source: trigger.source }
    }
  })

  assert.equal(result.skippedSync, false)
  assert.deepEqual(
    calls.map(({ trigger }) => trigger),
    [{ kind: 'notify', source: 'codex' }]
  )
  assert.match(calls[0].lockToken, /^[a-f0-9]{32}$/)
})

test('notify coalesces a pending signal through the fifteen-minute default cooldown', () => {
  const files = memoryFileMap([['/state/last-success.json', '2026-05-22T10:00:00.000Z']])
  const trailing = []
  const result = runNotify({
    argv: ['--source', 'codex'],
    stateDir: '/state',
    ...memoryFileOps(files),
    now: () => Date.parse('2026-05-22T10:01:00.000Z'),
    mkdir: () => {},
    exists: (path) => files.has(path),
    readdir: () => [],
    writeFile: (path, value, options = {}) => {
      if (options.flag === 'wx' && files.has(path)) {
        const error = new Error(`EEXIST: ${path}`)
        error.code = 'EEXIST'
        throw error
      }
      files.set(path, String(value))
    },
    scheduleTrailing: (trigger, delayMs) => {
      trailing.push({ trigger, delayMs })
      return true
    },
    executeSync: () => {
      throw new Error('should not run')
    }
  })

  assert.equal(result.skippedReason, 'cooldown')
  assert.equal(result.cooldownRemainingMs, 840_000)
  assert.deepEqual(trailing, [{ trigger: { kind: 'notify', source: 'codex' }, delayMs: 840_000 }])
  assert.match(files.get('/state/notify.signal.d/codex.json'), /"source":"codex"/)
})

test('releaseDispatchLock only removes the matching dispatcher owner', () => {
  const workerPath = '/state/notify.dispatch.worker'
  const files = memoryFileMap([
    ['/state/notify.dispatch.lock', JSON.stringify({ pid: 10, token: 'owner-a' })],
    [workerPath, JSON.stringify({ pid: 11, token: 'owner-a' })]
  ])
  const fileOps = memoryFileOps(files)

  assert.equal(releaseDispatchLock('/state/notify.dispatch.lock', 'owner-b', { ...fileOps, workerPath }), false)
  assert.equal(files.has('/state/notify.dispatch.lock'), true)
  assert.equal(files.has(workerPath), true)
  assert.equal(releaseDispatchLock('/state/notify.dispatch.lock', 'owner-a', { ...fileOps, workerPath }), true)
  assert.equal(files.has('/state/notify.dispatch.lock'), false)
  assert.equal(files.has(workerPath), false)
})

test('notify releases dispatcher ownership when config loading fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-dispatch-cleanup-'))
  const lockPath = join(root, 'notify.dispatch.lock')
  const token = 'test-owner'

  try {
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }))
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./notify.mjs', import.meta.url)), '--source', 'codex'],
      {
        env: {
          ...process.env,
          TOKENBOARD_CONFIG_DIR: root,
          TOKENBOARD_STATE_DIR: root,
          TOKENBOARD_NOTIFY_DISPATCH_LOCK_PATH: lockPath,
          TOKENBOARD_NOTIFY_DISPATCH_LOCK_TOKEN: token
        }
      }
    )

    assert.equal(result.status, 1)
    assert.equal(existsSync(lockPath), false)
    assert.equal(existsSync(`${lockPath}.worker`), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify releases dispatcher ownership after a cooldown skip', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-dispatch-cooldown-'))
  const lockPath = join(root, 'notify.dispatch.lock')
  const token = 'test-owner'

  try {
    await writeFile(join(root, 'config.json'), JSON.stringify({ updatedAt: new Date().toISOString() }))
    await writeFile(join(root, 'last-success.json'), new Date().toISOString())
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }))
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./notify.mjs', import.meta.url)), '--source', 'codex'],
      {
        env: {
          ...process.env,
          TOKENBOARD_CONFIG_DIR: root,
          TOKENBOARD_STATE_DIR: root,
          TOKENBOARD_NOTIFY_TRAILING_DELAY_MS: '1',
          TOKENBOARD_NOTIFY_DISPATCH_LOCK_PATH: lockPath,
          TOKENBOARD_NOTIFY_DISPATCH_LOCK_TOKEN: token
        }
      }
    )

    assert.equal(result.status, 0)
    assert.equal(existsSync(lockPath), false)
    assert.equal(existsSync(`${lockPath}.worker`), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify releases dispatcher ownership when a cooldown schedules trailing work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-dispatch-trailing-'))
  const lockPath = join(root, 'notify.dispatch.lock')
  const trailingLockPath = join(root, 'trailing.lock')
  const token = 'test-owner'
  let trailingPid

  try {
    await writeFile(join(root, 'config.json'), JSON.stringify({ updatedAt: new Date().toISOString() }))
    await writeFile(join(root, 'last-success.json'), new Date().toISOString())
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }))
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./notify.mjs', import.meta.url)), '--source', 'codex'],
      {
        env: {
          ...process.env,
          TOKENBOARD_CONFIG_DIR: root,
          TOKENBOARD_STATE_DIR: root,
          TOKENBOARD_NOTIFY_DISPATCH_LOCK_PATH: lockPath,
          TOKENBOARD_NOTIFY_DISPATCH_LOCK_TOKEN: token
        }
      }
    )

    trailingPid = JSON.parse(await readFile(trailingLockPath, 'utf8')).pid
    assert.equal(result.status, 0)
    assert.equal(existsSync(lockPath), false)
    assert.equal(existsSync(`${lockPath}.worker`), false)
  } finally {
    if (trailingPid) {
      try {
        process.kill(trailingPid, 'SIGTERM')
      } catch {}
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('dispatch worker claim stops when the foreground lock is replaced', () => {
  const files = memoryFileMap([['/state/notify.dispatch.lock', JSON.stringify({ pid: 10, token: 'owner-a' })]])
  const fileOps = memoryFileOps(files)
  const writeFile = (path, value) => {
    files.set(path, String(value))
    if (path.replaceAll('\\', '/').endsWith('.worker')) {
      files.set('/state/notify.dispatch.lock', JSON.stringify({ pid: 20, token: 'owner-b' }))
    }
  }

  assert.equal(
    claimDispatchLock('/state/notify.dispatch.lock', 'owner-a', {
      ...fileOps,
      writeFile,
      pid: 11,
      now: () => Date.parse('2026-05-22T10:00:00.000Z')
    }),
    false
  )
  assert.equal(files.has('/state/notify.dispatch.lock.worker'), false)
  assert.equal(JSON.parse(files.get('/state/notify.dispatch.lock')).token, 'owner-b')
})

test('dispatch worker claim records the current process start identity', () => {
  const lockPath = '/state/notify.dispatch.lock'
  const workerPath = `${lockPath}.worker`
  const files = memoryFileMap([[lockPath, JSON.stringify({ pid: 10, token: 'owner-a' })]])
  const fileOps = memoryFileOps(files)

  assert.equal(
    claimDispatchLock(lockPath, 'owner-a', {
      ...fileOps,
      writeFile: (path, value) => files.set(path, String(value)),
      workerPath,
      pid: process.pid,
      processStartIdentity: 'linux:test:123'
    }),
    true
  )
  assert.equal(JSON.parse(files.get(workerPath)).processStartIdentity, 'linux:test:123')
})

test('dispatch worker claim probes the current process identity when no identity is supplied', () => {
  const lockPath = '/state/notify.dispatch.lock'
  const workerPath = `${lockPath}.worker`
  const files = memoryFileMap([[lockPath, JSON.stringify({ pid: 10, token: 'owner-a' })]])
  const fileOps = memoryFileOps(files)

  assert.equal(
    claimDispatchLock(lockPath, 'owner-a', {
      ...fileOps,
      writeFile: (path, value) => files.set(path, String(value)),
      workerPath,
      pid: process.pid,
      readProcessStartIdentity: () => 'linux:test:456'
    }),
    true
  )
  assert.equal(JSON.parse(files.get(workerPath)).processStartIdentity, 'linux:test:456')
})

test('dispatch worker claim tolerates an unavailable automatic process identity probe', () => {
  const lockPath = '/state/notify.dispatch.lock'
  const workerPath = `${lockPath}.worker`
  const files = memoryFileMap([[lockPath, JSON.stringify({ pid: 10, token: 'owner-a' })]])
  const fileOps = memoryFileOps(files)

  assert.equal(
    claimDispatchLock(lockPath, 'owner-a', {
      ...fileOps,
      writeFile: (path, value) => files.set(path, String(value)),
      workerPath,
      pid: process.pid,
      platform: 'linux',
      nodeVersion: '24.0.0'
    }),
    true
  )
  assert.equal(Object.hasOwn(JSON.parse(files.get(workerPath)), 'processStartIdentity'), false)
})

test('dispatch worker claim does not overwrite a replacement marker with another pid', () => {
  const lockPath = '/state/notify.dispatch.lock'
  const workerPath = `${lockPath}.worker`
  const files = memoryFileMap([[lockPath, JSON.stringify({ pid: 10, token: 'owner-a' })]])
  const fileOps = memoryFileOps(files)
  let workerWrites = 0
  const writeFile = (path, value) => {
    files.set(path, String(value))
    if (sameMemoryPath(path, workerPath)) {
      workerWrites += 1
      if (workerWrites === 1) {
        files.set(
          workerPath,
          JSON.stringify({
            token: 'owner-a',
            pid: 99,
            startedAt: '2026-05-22T10:00:00.000Z',
            processStartIdentity: 'linux:replacement:99'
          })
        )
      }
    }
  }

  assert.equal(
    claimDispatchLock(lockPath, 'owner-a', {
      ...fileOps,
      writeFile,
      workerPath,
      pid: 11,
      processStartIdentity: 'linux:test:123'
    }),
    true
  )
  assert.deepEqual(JSON.parse(files.get(workerPath)), {
    token: 'owner-a',
    pid: 99,
    startedAt: '2026-05-22T10:00:00.000Z',
    processStartIdentity: 'linux:replacement:99'
  })
})

test('dispatch worker claim removes its marker when the lock recheck fails', () => {
  const lockPath = '/state/notify.dispatch.lock'
  const workerPath = `${lockPath}.worker`
  const files = memoryFileMap([[lockPath, JSON.stringify({ pid: 10, token: 'owner-a' })]])
  const fileOps = memoryFileOps(files)
  let lockReads = 0
  const readFile = (path) => {
    if (sameMemoryPath(path, lockPath)) {
      lockReads += 1
      if (lockReads === 2) {
        const error = new Error('dispatch lock read failed')
        error.code = 'EACCES'
        throw error
      }
    }
    return fileOps.readFile(path)
  }

  assert.throws(
    () =>
      claimDispatchLock(lockPath, 'owner-a', {
        ...fileOps,
        readFile,
        writeFile: (path, value) => files.set(path, String(value)),
        workerPath,
        pid: 11,
        now: () => Date.parse('2026-05-22T10:00:00.000Z')
      }),
    /dispatch lock read failed/
  )
  assert.equal(files.has(workerPath), false)
  assert.equal(files.has(lockPath), false)
})

test('dispatch worker claim releases the lock when the worker marker disappears during identity binding', () => {
  const lockPath = '/state/notify.dispatch.lock'
  const workerPath = `${lockPath}.worker`
  const files = memoryFileMap([[lockPath, JSON.stringify({ pid: 10, token: 'owner-a' })]])
  const fileOps = memoryFileOps(files)
  let workerRead = true
  const readFile = (path) => {
    if (sameMemoryPath(path, workerPath) && workerRead) {
      workerRead = false
      const error = new Error('worker marker disappeared')
      error.code = 'ENOENT'
      throw error
    }
    return fileOps.readFile(path)
  }

  assert.equal(
    claimDispatchLock(lockPath, 'owner-a', {
      ...fileOps,
      readFile,
      writeFile: (path, value) => files.set(path, String(value)),
      workerPath,
      pid: 11,
      processStartIdentity: 'linux:test:123'
    }),
    false
  )
  assert.equal(files.has(workerPath), false)
  assert.equal(files.has(lockPath), false)
})

test('dispatch worker claim preserves the primary error code when cleanup also fails', () => {
  const lockPath = '/state/notify.dispatch.lock'
  const workerPath = `${lockPath}.worker`
  const files = memoryFileMap([[lockPath, JSON.stringify({ pid: 10, token: 'owner-a' })]])
  const fileOps = memoryFileOps(files)
  let lockReads = 0
  const readFile = (path) => {
    if (sameMemoryPath(path, lockPath)) {
      lockReads += 1
      if (lockReads === 2) {
        const error = new Error('dispatch lock read failed')
        error.code = 'EACCES'
        throw error
      }
    }
    return fileOps.readFile(path)
  }
  const rename = (from, to) => {
    if (sameMemoryPath(from, lockPath)) {
      const error = new Error('dispatch lock cleanup failed')
      error.code = 'EPERM'
      throw error
    }
    return fileOps.rename(from, to)
  }

  assert.throws(
    () =>
      claimDispatchLock(lockPath, 'owner-a', {
        ...fileOps,
        readFile,
        rename,
        writeFile: (path, value) => files.set(path, String(value)),
        workerPath,
        pid: 11,
        now: () => Date.parse('2026-05-22T10:00:00.000Z')
      }),
    (error) => {
      assert.equal(error instanceof AggregateError, true)
      assert.equal(error.code, 'EACCES')
      assert.equal(error.errors[0].code, 'EACCES')
      assert.equal(error.errors[1].code, 'EPERM')
      return true
    }
  )
  assert.equal(files.has(workerPath), false)
  assert.equal(files.has(lockPath), true)
})

test('dispatch worker claim preserves a cleanup error when the primary failure is ENOENT', () => {
  const lockPath = '/state/notify.dispatch.lock'
  const workerPath = `${lockPath}.worker`
  const files = memoryFileMap([[lockPath, JSON.stringify({ pid: 10, token: 'owner-a' })]])
  const fileOps = memoryFileOps(files)
  let workerRead = true
  const readFile = (path) => {
    if (sameMemoryPath(path, workerPath) && workerRead) {
      workerRead = false
      const error = new Error('worker marker disappeared')
      error.code = 'ENOENT'
      throw error
    }
    return fileOps.readFile(path)
  }
  const rename = (from, to) => {
    if (sameMemoryPath(from, lockPath)) {
      const error = new Error('dispatch lock cleanup failed')
      error.code = 'EPERM'
      throw error
    }
    return fileOps.rename(from, to)
  }

  assert.throws(
    () =>
      claimDispatchLock(lockPath, 'owner-a', {
        ...fileOps,
        readFile,
        rename,
        writeFile: (path, value) => files.set(path, String(value)),
        workerPath,
        pid: 11,
        processStartIdentity: 'linux:test:123'
      }),
    (error) => {
      assert.equal(error instanceof AggregateError, true)
      assert.equal(error.code, 'EPERM')
      assert.equal(error.errors[0].code, 'ENOENT')
      assert.equal(error.errors[1].code, 'EPERM')
      return true
    }
  )
  assert.equal(files.has(workerPath), false)
  assert.equal(files.has(lockPath), true)
})

test('releaseDispatchLock preserves a newer worker marker', () => {
  const files = memoryFileMap([
    ['/state/notify.dispatch.lock', JSON.stringify({ pid: 20, token: 'owner-b' })],
    ['/state/notify.dispatch.lock.worker', JSON.stringify({ pid: 21, token: 'owner-b' })]
  ])
  const fileOps = memoryFileOps(files)

  assert.equal(releaseDispatchLock('/state/notify.dispatch.lock', 'owner-a', fileOps), false)
  assert.equal(JSON.parse(files.get('/state/notify.dispatch.lock')).token, 'owner-b')
  assert.equal(JSON.parse(files.get('/state/notify.dispatch.lock.worker')).token, 'owner-b')
})

test('releaseDispatchLock preserves a replacement created after it quarantines its lock', () => {
  const lockPath = '/state/notify.dispatch.lock'
  const workerPath = `${lockPath}.worker`
  const files = memoryFileMap([
    [lockPath, JSON.stringify({ pid: 10, token: 'owner-a' })],
    [workerPath, JSON.stringify({ pid: 11, token: 'owner-a' })]
  ])
  const fileOps = memoryFileOps(files)
  const rename = (from, to) => {
    fileOps.rename(from, to)
    if (sameMemoryPath(from, lockPath)) {
      files.set(lockPath, JSON.stringify({ pid: 20, token: 'owner-b' }))
      files.set(workerPath, JSON.stringify({ pid: 21, token: 'owner-b' }))
    }
  }

  assert.equal(releaseDispatchLock(lockPath, 'owner-a', { ...fileOps, rename, workerPath }), true)
  assert.equal(JSON.parse(files.get(lockPath)).token, 'owner-b')
  assert.equal(JSON.parse(files.get(workerPath)).token, 'owner-b')
})

test('releaseDispatchLock cleans the worker marker when foreground lock cleanup fails', () => {
  const lockPath = '/state/notify.dispatch.lock'
  const workerPath = `${lockPath}.worker`
  const files = memoryFileMap([
    [lockPath, JSON.stringify({ pid: 10, token: 'owner-a' })],
    [workerPath, JSON.stringify({ pid: 11, token: 'owner-a' })]
  ])
  const fileOps = memoryFileOps(files)
  const rename = (from, to) => {
    if (sameMemoryPath(from, lockPath)) {
      const error = new Error('dispatch lock cleanup failed')
      error.code = 'EACCES'
      throw error
    }
    return fileOps.rename(from, to)
  }

  assert.throws(
    () => releaseDispatchLock(lockPath, 'owner-a', { ...fileOps, workerPath, rename }),
    /dispatch lock cleanup failed/
  )
  assert.equal(files.has(lockPath), true)
  assert.equal(files.has(workerPath), false)
})

test('trailing notifier preserves a replacement lock during cleanup', async () => {
  const stateDir = '/state'
  const lockPath = join(stateDir, 'trailing.lock')
  const replacement = JSON.stringify({ pid: 902, token: 'replacement' })
  const files = memoryFileMap([[lockPath, JSON.stringify({ pid: 901, token: 'owner-a' })]])
  let replaced = false
  const replaceOwner = () => {
    if (replaced) return
    replaced = true
    files.set(lockPath, replacement)
  }
  const runtime = {
    stateDir,
    configDir: stateDir,
    now: () => Date.parse('2026-07-18T10:00:00.000Z'),
    process: { pid: 901, kill: () => true },
    ownerToken: 'owner-a',
    readFile: (path) => readMemoryFile(files, path),
    rename: (from, to) => {
      replaceOwner()
      moveMemoryFile(files, from, to)
    },
    link: (from, to) => linkMemoryFile(files, from, to),
    unlink: (path) => {
      replaceOwner()
      removeMemoryFile(files, path)
    }
  }

  const exitCode = await runNotifyCli({
    env: {
      TOKENBOARD_CONFIG_DIR: stateDir,
      TOKENBOARD_STATE_DIR: stateDir,
      TOKENBOARD_NOTIFY_TRAILING_LOCK_PATH: lockPath
    },
    configDir: () => stateDir,
    readConfig: () => ({ updatedAt: 'test-version' }),
    trailingRuntime: runtime,
    waitTrailingDelay: async () => {},
    runNotify: () => ({ trailingScheduled: false })
  })

  assert.equal(exitCode, 0)
  assert.equal(files.get(lockPath), replacement)
})

test('notify CLI fails when trailing lock cleanup fails', async () => {
  const stateDir = '/state/notify-trailing-cleanup'
  const errors = []
  const exitCode = await runNotifyCli({
    env: { TOKENBOARD_CONFIG_DIR: stateDir, TOKENBOARD_STATE_DIR: stateDir },
    readConfig: () => ({ updatedAt: 'test-version' }),
    configDir: () => stateDir,
    error: (message) => errors.push(message),
    runNotify: () => ({ trailingScheduled: false }),
    trailingRuntime: {
      process: { pid: 101 },
      ownerToken: 'owner-a',
      readFile: () => JSON.stringify({ pid: 101, token: 'owner-a' })
    },
    releaseDispatchLock: () => true
  })

  assert.equal(exitCode, 0)
  assert.deepEqual(errors, [])

  const cleanupErrors = []
  const failedExitCode = await runNotifyCli({
    env: {
      TOKENBOARD_CONFIG_DIR: stateDir,
      TOKENBOARD_STATE_DIR: stateDir,
      TOKENBOARD_NOTIFY_TRAILING_LOCK_PATH: `${stateDir}/trailing.lock`
    },
    readConfig: () => ({ updatedAt: 'test-version' }),
    configDir: () => stateDir,
    error: (message) => cleanupErrors.push(message),
    runNotify: () => ({ trailingScheduled: false }),
    trailingRuntime: {
      process: { pid: 101 },
      ownerToken: 'owner-a',
      readFile: () => JSON.stringify({ pid: 101, token: 'owner-a' })
    },
    releaseDispatchLock: () => true
  })

  assert.equal(failedExitCode, 1)
  assert.deepEqual(cleanupErrors, [
    'TokenBoard trailing lock cleanup failed: TokenBoard trailing lock cleanup requires atomic rename and link operations'
  ])
})

test('notify CLI fails when dispatch lock cleanup fails', async () => {
  const errors = []
  const exitCode = await runNotifyCli({
    env: { TOKENBOARD_CONFIG_DIR: '/state', TOKENBOARD_STATE_DIR: '/state' },
    readConfig: () => ({ updatedAt: 'test-version' }),
    configDir: () => '/state',
    error: (message) => errors.push(message),
    runNotify: () => ({ trailingScheduled: false }),
    claimDispatchLock: () => true,
    releaseDispatchLock: () => {
      throw new Error('dispatch cleanup failed')
    }
  })

  assert.equal(exitCode, 1)
  assert.deepEqual(errors, ['TokenBoard dispatch lock cleanup failed: dispatch cleanup failed'])
})

test('notify hides the sync child process on Windows', () => {
  const spawned = []
  const result = runNotify({
    argv: ['--source', 'codex'],
    stateDir: '/state',
    cooldownMs: 0,
    mkdir: () => {},
    exists: () => false,
    readFile: () => {
      const error = new Error('ENOENT')
      error.code = 'ENOENT'
      throw error
    },
    writeFile: () => {},
    unlink: () => {},
    spawn: (command, args, options) => {
      spawned.push({ command, args, options })
      return { status: 0, stderr: '' }
    }
  })

  assert.equal(result.skippedSync, false)
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].options.windowsHide, true)
})

test('notify replaces malformed trailing lock during cooldown', () => {
  const files = memoryFileMap([
    ['/state/last-success.json', '2026-05-22T10:00:00.000Z'],
    ['/state/trailing.lock', '{ invalid json']
  ])
  const spawned = []
  const result = runNotify({
    argv: ['--source', 'codex'],
    stateDir: '/state',
    ...memoryFileOps(files),
    now: () => Date.parse('2026-05-22T10:01:00.000Z'),
    mkdir: () => {},
    exists: (path) => files.has(path),
    readFile: (path) => files.get(path) || '',
    writeFile: (path, value, options = {}) => {
      if (options.flag === 'wx' && files.has(path)) {
        const error = new Error('EEXIST')
        error.code = 'EEXIST'
        throw error
      }
      files.set(path, String(value))
    },
    unlink: (path) => files.delete(path),
    process: {
      pid: 503,
      kill: () => true
    },
    spawnDetached: (command, args, options) => {
      spawned.push({ command, args, options })
      return { pid: 704, unref: () => {} }
    },
    executeSync: () => {
      throw new Error('should not run')
    }
  })

  assert.equal(result.trailingScheduled, true)
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].options.windowsHide, true)
  assert.equal(JSON.parse(files.get('/state/trailing.lock')).pid, 704)
})

test('notify replaces a trailing lock with an invalid numeric pid during cooldown', () => {
  const stateDir = '/state/notify-invalid-pid'
  const trailingLockPath = `${stateDir}/trailing.lock`
  const files = memoryFileMap([
    [`${stateDir}/last-success.json`, '2026-05-22T10:00:00.000Z'],
    [trailingLockPath, JSON.stringify({ pid: -1 })]
  ])
  const spawned = []
  const result = runNotify({
    argv: ['--source', 'codex'],
    stateDir,
    ...memoryFileOps(files),
    now: () => Date.parse('2026-05-22T10:01:00.000Z'),
    mkdir: () => {},
    exists: (path) => files.has(path),
    readFile: (path) => files.get(path) || '',
    writeFile: (path, value, options = {}) => {
      if (options.flag === 'wx' && files.has(path)) {
        const error = new Error('EEXIST')
        error.code = 'EEXIST'
        throw error
      }
      files.set(path, String(value))
    },
    unlink: (path) => files.delete(path),
    process: {
      pid: 503,
      kill: () => true
    },
    spawnDetached: (command, args, options) => {
      spawned.push({ command, args, options })
      return { pid: 704, unref: () => {} }
    },
    executeSync: () => {
      throw new Error('should not run')
    }
  })

  assert.equal(result.trailingScheduled, true)
  assert.equal(spawned.length, 1)
  assert.equal(JSON.parse(files.get(trailingLockPath)).pid, 704)
})

test('trailing process retains its lock when pending signals remain in cooldown', () => {
  const files = memoryFileMap([
    ['/state/last-success.json', '2026-05-22T10:02:00.000Z'],
    ['/state/notify.signal', `${JSON.stringify({ source: 'codex' })}\n`],
    ['/state/trailing.lock', JSON.stringify({ pid: 800, token: 'owner-a' })]
  ])
  const spawned = []
  const result = runNotify({
    argv: ['--source', 'codex'],
    stateDir: '/state',
    ...memoryFileOps(files),
    now: () => Date.parse('2026-05-22T10:03:00.000Z'),
    mkdir: () => {},
    exists: (path) => files.has(path),
    readFile: (path) => files.get(path) || '',
    writeFile: (path, value, options = {}) => {
      if (options.flag === 'wx' && files.has(path)) {
        const error = new Error('EEXIST')
        error.code = 'EEXIST'
        throw error
      }
      files.set(path, String(value))
    },
    unlink: (path) => files.delete(path),
    process: {
      pid: 800,
      kill: () => true
    },
    ownerToken: 'owner-a',
    trailingProcess: true,
    spawnDetached: () => {
      spawned.push('spawned')
      return { pid: 801, unref: () => {} }
    },
    executeSync: () => {
      throw new Error('should not run')
    }
  })

  assert.equal(result.skippedReason, 'cooldown')
  assert.equal(result.trailingScheduled, true)
  assert.deepEqual(spawned, [])
  assert.equal(JSON.parse(files.get('/state/trailing.lock')).pid, 800)
})

test('trailing CLI waits under its existing lock and completes pending work without spawning again', async () => {
  const stateDir = '/state'
  const trailingLockPath = join(stateDir, 'trailing.lock')
  let nowMs = Date.parse('2026-05-22T10:00:05.000Z')
  const files = memoryFileMap([
    [join(stateDir, 'last-success.json'), '2026-05-22T10:00:00.000Z'],
    [join(stateDir, 'notify.signal'), `${JSON.stringify({ source: 'codex' })}\n`],
    [trailingLockPath, JSON.stringify({ pid: 800, token: 'owner-a' })]
  ])
  const waits = []
  const spawned = []
  const synced = []
  const readFile = (path) => {
    if (!files.has(path)) {
      const error = new Error(`ENOENT: ${path}`)
      error.code = 'ENOENT'
      throw error
    }
    return files.get(path)
  }
  const writeFile = (path, value, options = {}) => {
    if (options.flag === 'wx' && files.has(path)) {
      const error = new Error(`EEXIST: ${path}`)
      error.code = 'EEXIST'
      throw error
    }
    files.set(path, String(value))
  }
  const runtime = {
    stateDir,
    configDir: stateDir,
    now: () => nowMs,
    process: { pid: 800, kill: () => true },
    ownerToken: 'owner-a',
    readFile,
    writeFile,
    unlink: (path) => files.delete(path),
    rename: memoryFileOps(files).rename,
    link: memoryFileOps(files).link
  }

  const exitCode = await runNotifyCli({
    env: {
      TOKENBOARD_CONFIG_DIR: stateDir,
      TOKENBOARD_STATE_DIR: stateDir,
      TOKENBOARD_NOTIFY_TRAILING_LOCK_PATH: trailingLockPath,
      TOKENBOARD_NOTIFY_TRAILING_LOCK_TOKEN: 'owner-a',
      TOKENBOARD_NOTIFY_TRAILING_DELAY_MS: '0'
    },
    readConfig: () => ({ updatedAt: 'test-version' }),
    configDir: () => stateDir,
    trailingRuntime: runtime,
    waitTrailingDelay: async (delayMs) => {
      waits.push(delayMs)
      nowMs += Math.max(0, delayMs)
    },
    runNotify: (options) =>
      runNotify({
        ...options,
        argv: ['--source', 'codex'],
        cooldownMs: 10_000,
        now: () => nowMs,
        mkdir: () => {},
        exists: (path) => files.has(path),
        readFile,
        writeFile,
        unlink: (path) => files.delete(path),
        rename: memoryFileOps(files).rename,
        link: memoryFileOps(files).link,
        process: runtime.process,
        spawnDetached: () => {
          spawned.push('spawned')
          return { pid: 801, unref: () => {} }
        },
        executeSync: (trigger) => {
          synced.push(trigger.source)
          return { source: trigger.source }
        }
      })
  })

  assert.equal(exitCode, 0)
  assert.deepEqual(waits, [0, 5_000])
  assert.deepEqual(synced, ['codex'])
  assert.deepEqual(spawned, [])
  assert.equal(files.has(trailingLockPath), false)
})

test('trailing CLI does not spin when a continuation reports zero delay', async () => {
  const stateDir = '/state'
  const trailingLockPath = join(stateDir, 'trailing.lock')
  const files = memoryFileMap([[trailingLockPath, JSON.stringify({ pid: 800, token: 'owner-a' })]])
  const waits = []
  const runtime = {
    stateDir,
    configDir: stateDir,
    process: { pid: 800, kill: () => true },
    ownerToken: 'owner-a',
    readFile: memoryFileOps(files).readFile,
    writeFile: (path, value) => files.set(path, String(value)),
    unlink: (path) => files.delete(path),
    rename: memoryFileOps(files).rename,
    link: memoryFileOps(files).link
  }

  const exitCode = await runNotifyCli({
    env: {
      TOKENBOARD_CONFIG_DIR: stateDir,
      TOKENBOARD_STATE_DIR: stateDir,
      TOKENBOARD_NOTIFY_TRAILING_LOCK_PATH: trailingLockPath,
      TOKENBOARD_NOTIFY_TRAILING_LOCK_TOKEN: 'owner-a',
      TOKENBOARD_NOTIFY_TRAILING_DELAY_MS: '0'
    },
    readConfig: () => ({ updatedAt: 'test-version' }),
    configDir: () => stateDir,
    trailingRuntime: runtime,
    waitTrailingDelay: async (delayMs) => waits.push(delayMs),
    runNotify: () => ({ trailingScheduled: true, trailingDelayMs: 0 })
  })

  assert.equal(exitCode, 0)
  assert.deepEqual(waits, [0])
  assert.equal(files.has(trailingLockPath), false)
})

function memoryFileOps(files) {
  return {
    readFile: (path) => {
      const value = files.get(path)
      if (value !== undefined) return value
      const error = new Error(`ENOENT: ${path}`)
      error.code = 'ENOENT'
      throw error
    },
    rename: (from, to) => {
      const value = files.get(from)
      if (value === undefined) {
        const error = new Error(`ENOENT: ${from}`)
        error.code = 'ENOENT'
        throw error
      }
      files.set(to, value)
      files.delete(from)
    },
    link: (from, to) => {
      const value = files.get(from)
      if (value === undefined) {
        const error = new Error(`ENOENT: ${from}`)
        error.code = 'ENOENT'
        throw error
      }
      if (files.has(to)) {
        const error = new Error(`EEXIST: ${to}`)
        error.code = 'EEXIST'
        throw error
      }
      files.set(to, value)
    },
    unlink: (path) => removeMemoryFile(files, path)
  }
}

function readMemoryFile(files, path) {
  const value = files.get(path)
  if (value !== undefined) return value
  const error = new Error(`ENOENT: ${path}`)
  error.code = 'ENOENT'
  throw error
}

function moveMemoryFile(files, from, to) {
  const value = readMemoryFile(files, from)
  files.set(to, value)
  files.delete(from)
}

function linkMemoryFile(files, from, to) {
  if (files.has(to)) {
    const error = new Error(`EEXIST: ${to}`)
    error.code = 'EEXIST'
    throw error
  }
  files.set(to, readMemoryFile(files, from))
}

function removeMemoryFile(files, path) {
  if (!files.has(path)) {
    const error = new Error(`ENOENT: ${path}`)
    error.code = 'ENOENT'
    throw error
  }
  files.delete(path)
}

// The child's stderr is echoed into the terminal, where it can be pasted into a chat or a log.
// A provider or `ccusage` error can carry `tb_upload_…` or `https://user:token@host/…`, so the
// failure message has to go through the same redaction every other output path uses.
test('redacts credentials from a failed hook sync message', () => {
  assert.throws(
    () =>
      executeTokenBoardSync('codex', {
        lockToken: 'a'.repeat(32),
        spawn: () => ({
          status: 1,
          error: undefined,
          stderr: 'POST https://user:tb_secret@example.com/upload failed with tb_upload_abcdef123456'
        })
      }),
    (error) => {
      assert.match(error.message, /TokenBoard hook sync failed with exit code 1/)
      assert.match(error.message, /https:\/\/example\.com\/upload/)
      assert.doesNotMatch(error.message, /tb_secret/)
      assert.doesNotMatch(error.message, /tb_upload_abcdef123456/)
      return true
    }
  )
})

// A sync that fails without stderr still has to report the exit code, and the message must not
// grow a trailing colon with nothing after it.
test('reports a hook sync failure with no stderr without a dangling separator', () => {
  assert.throws(
    () => executeTokenBoardSync('codex', { lockToken: 'a'.repeat(32), spawn: () => ({ status: 2, error: undefined }) }),
    (error) => {
      assert.equal(error.message, 'TokenBoard hook sync failed with exit code 2')
      return true
    }
  )
})

// Exit 75 is the collector saying "the lock was busy, retry later". The hook cannot retry inline,
// so the error is still thrown — but it carries the marker the coordinator needs to schedule a
// trailing retry instead of treating the source as lost until some later trigger covers it.
test('marks a transient collector exit as retryable', () => {
  assert.throws(
    () =>
      executeTokenBoardSync('codex', {
        lockToken: 'a'.repeat(32),
        spawn: () => ({ status: 75, error: undefined, stderr: 'TokenBoard collector lock timed out' })
      }),
    (error) => {
      assert.equal(error.transient, true)
      assert.equal(error.exitCode, 75)
      return true
    }
  )
})

// Every other exit code stays a plain failure: a broken provider would fail identically on a
// retry, and marking it retryable would chain unattended background runs.
test('leaves a non-transient failure unmarked', () => {
  assert.throws(
    () =>
      executeTokenBoardSync('codex', {
        lockToken: 'a'.repeat(32),
        spawn: () => ({ status: 1, error: undefined, stderr: 'codex transcript unreadable' })
      }),
    (error) => {
      assert.equal(error.transient, undefined)
      assert.equal(error.exitCode, undefined)
      return true
    }
  )
})

// The terminal error must survive on its own in the thrown message and in run-log cycles;
// expected diagnostics (pricing fallbacks, oversized-row skips) move to a separate
// diagnostics field so a 25-minute failure is attributable without reading the noise.
test('separates terminal sync errors from expected diagnostic noise', () => {
  assert.throws(
    () =>
      executeTokenBoardSync('codex', {
        lockToken: 'a'.repeat(32),
        spawn: () => ({
          status: 1,
          error: undefined,
          stderr: [
            'TokenBoard: warning: this machine runs Node.js 22.18.0, outside the supported range ^22.23.4 || ^24.22.1 || >=26.12.1. Older releases carry known TLS and decompression vulnerabilities, and sqlite/zstd-backed sources may fail to collect. Upgrade Node when you can (nvm install --lts, or the installer from nodejs.org); continuing anyway.',
            'TokenBoard model pricing unavailable for Codex model gpt-6-luna; preserving collected result',
            'Skipped 310 oversized codex session JSONL rows without usage or subagent metadata (largest 8724765 bytes)',
            'ccusage exited with code 2: cannot read config'
          ].join('\n')
        })
      }),
    (error) => {
      assert.equal(
        error.message,
        'TokenBoard hook sync failed with exit code 1: ccusage exited with code 2: cannot read config'
      )
      assert.match(error.diagnostics, /outside the supported range/)
      assert.match(error.diagnostics, /model gpt-6-luna/)
      assert.match(error.diagnostics, /Skipped 310 oversized/)
      assert.doesNotMatch(error.diagnostics, /ccusage exited/)
      assert.ok(error.diagnostics.length <= 8192)
      return true
    }
  )
})

test('all-noise stderr keeps the plain message and parks everything in diagnostics', () => {
  assert.throws(
    () =>
      executeTokenBoardSync('codex', {
        lockToken: 'a'.repeat(32),
        spawn: () => ({
          status: 1,
          error: undefined,
          stderr:
            'TokenBoard model pricing unavailable for Codex model x; preserving collected result\nSkipping unavailable pi source: none'
        })
      }),
    (error) => {
      assert.equal(error.message, 'TokenBoard hook sync failed with exit code 1')
      assert.match(error.diagnostics, /model x/)
      assert.match(error.diagnostics, /Skipping unavailable pi source/)
      return true
    }
  )
})

test('a substantive Skipping warning reaches the terminal failure line instead of diagnostics', () => {
  assert.throws(
    () =>
      executeTokenBoardSync('codex', {
        lockToken: 'a'.repeat(32),
        spawn: () => ({
          status: 1,
          error: undefined,
          stderr:
            'TokenBoard sync failed: ccusage exited with code 2\nSkipping Codex subagent usage correction for 2026-10-14/gpt-5: corrected usage exceeds session row'
        })
      }),
    (error) => {
      assert.match(error.message, /ccusage exited with code 2/)
      assert.match(error.diagnostics ?? '', /Skipping Codex subagent usage correction/)
      return true
    }
  )
})

// The Codex cloner's fallback notice is per-run and harmless (the scope still copies the
// file), and it is printed before the upload. On 2026-11-24 it won the terminal slot and a
// run that had failed on a TLS handshake timeout was reported as "clone unavailable".
test('the Codex cloner fallback notice is noise, not the terminal failure reason', () => {
  assert.throws(
    () =>
      executeTokenBoardSync('codex', {
        lockToken: 'a'.repeat(32),
        spawn: () => ({
          status: 1,
          error: undefined,
          stderr: [
            'Codex copy-on-write clone is unavailable; using a bounded standard file copy',
            'Post "https://tokenboard.example": net/http: TLS handshake timeout'
          ].join('\n')
        })
      }),
    (error) => {
      assert.match(error.message, /TLS handshake timeout/)
      assert.doesNotMatch(error.message, /copy-on-write clone is unavailable/)
      assert.match(error.diagnostics ?? '', /copy-on-write clone is unavailable/)
      return true
    }
  )
})

// The client-version probe only ever warns — sync.mjs catches its failure and returns null — and it
// runs before the collector, so its line reaches stderr first and wins the terminal slot. A real
// failure then appears only in diagnostics: on 2026-11-18 a vanished session file was reported to
// the operator as "client version not recorded".
test('a version-probe warning is noise, not the terminal failure reason', () => {
  assert.throws(
    () =>
      executeTokenBoardSync('claude-code', {
        lockToken: 'a'.repeat(32),
        spawn: () => ({
          status: 1,
          error: undefined,
          stderr: [
            'TokenBoard client version not recorded: /Users/example/.tokenboard/bin/tokenboard did not answer version',
            'claude: open /Users/example/.claude/projects/p/s.jsonl: open /Users/example/.claude/projects/p/s.jsonl: no such file or directory'
          ].join('\n')
        })
      }),
    (error) => {
      assert.match(error.message, /claude: open /)
      assert.doesNotMatch(error.message, /client version not recorded/)
      assert.match(error.diagnostics ?? '', /client version not recorded/)
      return true
    }
  )
})

// Every warn() in sync.mjs's pre-collect phase is a caught diagnostic, and each runs before the
// collector: a version change notice, and the binary-recovery skip (which hook runs reach, since
// recovery sits before the upgrade gate). They must not describe a failure they did not cause.
test('pre-collect warnings never own the terminal failure line', () => {
  const warnings = [
    'TokenBoard client version 0.3.0 (was 0.2.0)',
    'TokenBoard binary recovery skipped: EBUSY',
    'TokenBoard self-update skipped: fetch failed',
    'TokenBoard binary recovery skipped: the target is missing',
    'TokenBoard release check could not be recorded (permission denied)',
    'TokenBoard release check could not be discarded (permission denied)',
    'TokenBoard upload: server asked for a retry no earlier than 2026-11-29T10:01:00.000Z',
    'TokenBoard upload deferral could not be recorded: EACCES',
    'TokenBoard upload deferral could not be cleared: EACCES'
  ]
  for (const warning of warnings) {
    assert.throws(
      () =>
        executeTokenBoardSync('codex', {
          lockToken: 'a'.repeat(32),
          spawn: () => ({
            status: 1,
            error: undefined,
            stderr: `${warning}\nTokenBoard collector lock timed out`
          })
        }),
      (error) => {
        assert.equal(error.message, 'TokenBoard hook sync failed with exit code 1: TokenBoard collector lock timed out')
        assert.match(error.diagnostics ?? '', new RegExp(warning.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        return true
      }
    )
  }
})

test('config notifyCooldownMs applies when env is unset', () => {
  assert.equal(readNotifyCooldownMs(undefined, {}, 1_800_000), 1_800_000)
})

test('env overrides config; explicit overrides both', () => {
  assert.equal(readNotifyCooldownMs(undefined, { TOKENBOARD_NOTIFY_COOLDOWN_MS: '900000' }, 1_800_000), 900_000)
  assert.equal(readNotifyCooldownMs(60_000, { TOKENBOARD_NOTIFY_COOLDOWN_MS: '900000' }, 1_800_000), 60_000)
})

test('invalid config value throws the same range error naming the config key', () => {
  assert.throws(() => readNotifyCooldownMs(undefined, {}, 100), /notifyCooldownMs must be between/)
  assert.throws(() => readNotifyCooldownMs(undefined, {}, 'soon'), /notifyCooldownMs must be an integer/)
})

// The collector prints its pricing fallbacks as `TokenBoard model pricing: ...` (colon), while
// the unpriced-model warning uses `TokenBoard model pricing unavailable ...` (space). A filter
// that only covers the space form makes a benign fallback the terminal error and buries the
// real cause in diagnostics — which is how ten claude-code hook failures (2026-10-23/24) were
// all attributed to the pricing cache instead of the oversized row that actually failed them.
test('a pricing fallback diagnostic is noise in both its spellings', () => {
  assert.throws(
    () =>
      executeTokenBoardSync('claude-code', {
        lockToken: 'a'.repeat(32),
        spawn: () => ({
          status: 1,
          error: undefined,
          stderr: [
            'TokenBoard model pricing: hook mode has no usable cache; using bundled static pricing',
            'Session JSONL contains an oversized line with an unknown record type'
          ].join('\n')
        })
      }),
    (error) => {
      assert.match(error.message, /oversized line with an unknown record type/)
      assert.match(error.diagnostics ?? '', /hook mode has no usable cache/)
      return true
    }
  )
})

// The attempt number has to survive the hop from the coordinator into the spawned worker, or the
// cap in coordinator.mjs never sees anything but 0 and the chain is unbounded again.
test('the trailing spawn carries the transient attempt number', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-attempts-'))
  const spawned = []
  try {
    scheduleTrailingNotify({ kind: 'notify', source: 'codex', transientAttempts: 2 }, 60_000, {
      stateDir: root,
      configDir: root,
      env: { TOKENBOARD_STATE_DIR: root, TOKENBOARD_CONFIG_DIR: root },
      spawnDetached: (command, args, options) => {
        spawned.push(options.env)
        return { pid: 4242, unref() {} }
      }
    })

    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].TOKENBOARD_NOTIFY_TRANSIENT_ATTEMPTS, '2')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a hook-triggered trailing spawn carries no attempt number', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-attempts-none-'))
  const spawned = []
  try {
    scheduleTrailingNotify({ kind: 'notify', source: 'codex' }, 60_000, {
      stateDir: root,
      configDir: root,
      env: { TOKENBOARD_STATE_DIR: root, TOKENBOARD_CONFIG_DIR: root },
      spawnDetached: (command, args, options) => {
        spawned.push(options.env)
        return { pid: 4243, unref() {} }
      }
    })

    assert.equal(spawned[0].TOKENBOARD_NOTIFY_TRANSIENT_ATTEMPTS, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// The in-process continuation loop re-runs the coordinator with the same `env`, so a worker that
// inherited attempt 1 kept computing 2 on every round: the coordinator's cap never bit and the
// chain had no length. The attempt number has to advance here, per round.
test('the trailing loop advances the transient attempt across its own rounds', async () => {
  const stateDir = '/state'
  const trailingLockPath = join(stateDir, 'trailing.lock')
  const files = memoryFileMap([
    [join(stateDir, 'last-success.json'), '2026-05-22T10:00:00.000Z'],
    [trailingLockPath, JSON.stringify({ pid: 802, token: 'owner-a' })]
  ])
  const attempts = []
  const runtime = {
    stateDir,
    configDir: stateDir,
    now: () => Date.parse('2026-05-22T10:00:05.000Z'),
    process: { pid: 802, kill: () => true },
    ownerToken: 'owner-a',
    readFile: memoryFileOps(files).readFile,
    writeFile: (path, value) => files.set(path, String(value)),
    unlink: (path) => files.delete(path),
    rename: memoryFileOps(files).rename,
    link: memoryFileOps(files).link
  }

  await runNotifyCli({
    env: {
      TOKENBOARD_CONFIG_DIR: stateDir,
      TOKENBOARD_STATE_DIR: stateDir,
      TOKENBOARD_NOTIFY_TRAILING_LOCK_PATH: trailingLockPath,
      TOKENBOARD_NOTIFY_TRAILING_LOCK_TOKEN: 'owner-a',
      TOKENBOARD_NOTIFY_TRAILING_DELAY_MS: '0',
      TOKENBOARD_NOTIFY_TRANSIENT_ATTEMPTS: '1'
    },
    readConfig: () => ({ updatedAt: 'test-version' }),
    configDir: () => stateDir,
    trailingRuntime: runtime,
    waitTrailingDelay: async () => {},
    // Stands in for the coordinator: it reports the attempt it was handed and always asks for
    // one more round, which is what makes the loop's own accounting observable.
    runNotify: (options) => {
      attempts.push(options.transientAttempts)
      if (attempts.length >= 3) return { source: 'codex', exitCode: 0 }
      return {
        source: 'codex',
        exitCode: 0,
        transientAttempt: (options.transientAttempts || 0) + 1,
        trailingScheduled: true,
        trailingDelayMs: 1
      }
    }
  })

  assert.deepEqual(attempts, [1, 2, 3])
})

// The coverage gate can trim a round down to the sources a scheduled run has not covered,
// and the loop re-enters the coordinator with the worker's original argv. Continuing under
// the original `--source` merges the covered trigger straight back in and scans it after
// all — the duplicate scan C4 exists to prevent. The loop has to run the sources the gate
// left open.
test('the trailing loop continues as the sources the gate left open', async () => {
  const stateDir = '/state'
  const trailingLockPath = join(stateDir, 'trailing.lock')
  const files = memoryFileMap([
    [join(stateDir, 'last-success.json'), '2026-05-22T10:00:00.000Z'],
    [trailingLockPath, JSON.stringify({ pid: 802, token: 'owner-a' })]
  ])
  const rounds = []
  const runtime = {
    stateDir,
    configDir: stateDir,
    now: () => Date.parse('2026-05-22T10:00:05.000Z'),
    process: { pid: 802, kill: () => true },
    ownerToken: 'owner-a',
    readFile: memoryFileOps(files).readFile,
    writeFile: (path, value) => files.set(path, String(value)),
    unlink: (path) => files.delete(path),
    rename: memoryFileOps(files).rename,
    link: memoryFileOps(files).link
  }

  await runNotifyCli({
    env: {
      TOKENBOARD_CONFIG_DIR: stateDir,
      TOKENBOARD_STATE_DIR: stateDir,
      TOKENBOARD_NOTIFY_TRAILING_LOCK_PATH: trailingLockPath,
      TOKENBOARD_NOTIFY_TRAILING_LOCK_TOKEN: 'owner-a',
      TOKENBOARD_NOTIFY_TRAILING_DELAY_MS: '0'
    },
    readConfig: () => ({ updatedAt: 'test-version' }),
    configDir: () => stateDir,
    trailingRuntime: runtime,
    waitTrailingDelay: async () => {},
    runNotify: (options) => {
      rounds.push(options.flags)
      if (rounds.length >= 2) return { source: 'claude-code', exitCode: 0 }
      return {
        source: 'codex',
        exitCode: 0,
        trailingScheduled: true,
        trailingDelayMs: 1,
        trailingSources: ['claude-code']
      }
    }
  })

  assert.equal(rounds.length, 2)
  assert.equal(rounds[0], undefined, 'the first round runs the worker argv as spawned')
  assert.deepEqual(rounds[1], { source: 'claude-code' })
})

// A single `setTimeout(delayMs)` for a long trailing delay owns no absolute deadline: the
// timer's clock is suspended while the host sleeps and is not re-anchored when it wakes or
// when the wall clock is stepped, so a worker can sit past its wake time for hours with an
// idle event loop (observed on a loaded macOS host: 34 minutes late with 0.23s of CPU). The
// wait has to be sliced against a deadline taken from the wall clock, so each slice is short
// enough to be re-evaluated and the total is bounded by real elapsed time, not by one timer.

test('trailing wait slices a long delay so each sleep is bounded', async () => {
  const sleeps = []
  let nowMs = 0
  await waitTrailingDelay(3 * 60 * 60 * 1000, {
    now: () => nowMs,
    sleep: async (ms) => {
      sleeps.push(ms)
      nowMs += ms
    },
    maxSliceMs: 60_000
  })

  assert.ok(sleeps.length >= 180, `expected the 3h wait to be sliced, got ${sleeps.length} sleeps`)
  assert.ok(
    sleeps.every((ms) => ms > 0 && ms <= 60_000),
    `every slice must be positive and at most 60s, got ${JSON.stringify(sleeps.slice(0, 5))}`
  )
  assert.equal(
    sleeps.reduce((sum, ms) => sum + ms, 0),
    3 * 60 * 60 * 1000
  )
})

// A covered exit ends the worker. A signal that lands after the gate's last re-read while
// the worker still holds its locks waits for the next trigger; its data is safe because
// hook signals carry only the source name. A regression reintroducing an in-process
// resume would re-read the planted queued file and run a second round. The fixture carries
// the old resume gate's `coveredAcks` so reviving that implementation fails the order
// assertion instead of silently declining to resume.
test('a covered exit runs one round and releases the dispatch lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-covered-single-round-'))
  const rounds = []
  const order = []
  try {
    await mkdir(join(root, 'notify.signal.d'), { recursive: true })
    await writeFile(
      join(root, 'notify.signal.d', 'codex.json'),
      `${JSON.stringify({ source: 'codex', requestedAt: '2026-05-22T10:00:00.000Z' })}\n`
    )
    const exitCode = await runNotifyCli({
      env: { TOKENBOARD_CONFIG_DIR: root, TOKENBOARD_STATE_DIR: root },
      readConfig: () => ({ updatedAt: 'test-version' }),
      configDir: () => root,
      runNotify: (options) => {
        rounds.push(options)
        order.push(`round-${rounds.length}`)
        return { source: 'codex', exitCode: 0, skippedReason: 'scheduled-covered', coveredAcks: 1 }
      },
      releaseDispatchLock: () => {
        order.push('release-dispatch')
        return true
      }
    })
    assert.equal(exitCode, 0)
    assert.deepEqual(order, ['round-1', 'release-dispatch'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('trailing wait ends on the wall clock even when a slice overruns', async () => {
  const sleeps = []
  let nowMs = 0
  // The first slice overruns its budget by an hour — the shape a suspended host produces.
  const overruns = [0, 60 * 60 * 1000]
  await waitTrailingDelay(90 * 60 * 1000, {
    now: () => nowMs,
    sleep: async (ms) => {
      sleeps.push(ms)
      nowMs += ms + (overruns.shift() ?? 0)
    },
    maxSliceMs: 60_000
  })

  // The deadline is reached by elapsed wall time, so the overrun does not add another wake.
  assert.equal(nowMs >= 90 * 60 * 1000, true)
  assert.ok(nowMs < 90 * 60 * 1000 + 60 * 60 * 1000, `the wait must not sleep past its deadline, elapsed ${nowMs}`)
})

test('trailing wait returns immediately for a non-positive delay', async () => {
  const sleeps = []
  const sleep = async (ms) => sleeps.push(ms)
  await waitTrailingDelay(0, { sleep })
  await waitTrailingDelay(-5, { sleep })
  await waitTrailingDelay(Number.NaN, { sleep })
  assert.deepEqual(sleeps, [])
})

// The cap is a byte budget (`Buffer.byteLength` decides when to trim), but the trim itself
// sliced the JS string — `slice(-64 * 1024)` counts UTF-16 code units, not bytes. With
// multi-byte text every retained character costs 2–3 bytes, so a Chinese-language error log
// landed at 167 KB against a 64 KiB cap and kept growing from there. The trim has to land on a
// byte offset that is also a character boundary.
test('the worker error log trim is bounded in bytes for multi-byte text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-fatal-multibyte-'))
  const logPath = join(root, 'notify-worker-errors.log')
  try {
    const line = `${JSON.stringify({ message: `采集失败：${'错误'.repeat(80)}`, at: '2026-11-16T00:00:00.000Z' })}\n`
    await writeFile(logPath, line.repeat(400))
    assert.ok(Buffer.byteLength(readFileSync(logPath, 'utf8')) > 64 * 1024)

    recordNotifyWorkerError(logPath, '最终错误')

    const after = readFileSync(logPath)
    assert.ok(
      after.length <= 64 * 1024,
      `log is ${after.length} bytes, over the 64 KiB cap (multi-byte text must not multiply it)`
    )
    const text = after.toString('utf8')
    assert.doesNotMatch(text, /�/, 'the trim must not split a multi-byte character')
    assert.match(text, /最终错误/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the worker error log keeps whole lines after a multi-byte trim', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-notify-fatal-lines-'))
  const logPath = join(root, 'notify-worker-errors.log')
  try {
    const line = `${JSON.stringify({ message: `失败：${'原因'.repeat(40)}`, at: '2026-11-16T00:00:00.000Z' })}\n`
    await writeFile(logPath, line.repeat(600))

    recordNotifyWorkerError(logPath, '最后一条')

    const entries = readNotifyWorkerErrors(root)
    assert.ok(entries.length > 0, 'the trimmed log must still parse')
    assert.ok(
      entries.some((entry) => String(entry.message).includes('最后一条')),
      'the newest error must survive the trim'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// K1b-5: the hook child bounds itself (sync.mjs hook timeout + bounded kill),
// but a wedged child would still park this process forever while sync.lock is
// held, and the notify coordinator runs with maxFollowUps 0 by default — no
// second watcher. The outer wait takes back its own bound: the child's budget
// plus a minute for the child to shut itself down first.
test('executeTokenBoardSync caps the wait on its sync child from the outside', () => {
  const calls = []
  const spawn = (command, args, options) => {
    calls.push(options)
    return { status: 0, stdout: '' }
  }
  executeTokenBoardSync('codex', {
    syncScriptPath: '/repo/sync.mjs',
    env: {},
    lockToken: 'coordinator-token',
    spawn
  })
  assert.equal(calls[0].timeout, 30 * 60_000 + 60_000, 'the default bound is the hook budget plus one minute')
  assert.equal(calls[0].killSignal, 'SIGKILL', 'a child that traps SIGTERM must still die at the boundary')

  executeTokenBoardSync('codex', {
    syncScriptPath: '/repo/sync.mjs',
    env: { TOKENBOARD_HOOK_SYNC_TIMEOUT_MS: '1000' },
    lockToken: 'coordinator-token',
    spawn
  })
  assert.equal(calls[1].timeout, 1_000 + 60_000, 'a configured child budget gets the same plus-one-minute headroom')

  // The same env is what the child reads; a malformed value must fail fast
  // here with the child's error rather than after spawning it.
  assert.throws(
    () =>
      executeTokenBoardSync('codex', {
        syncScriptPath: '/repo/sync.mjs',
        env: { TOKENBOARD_HOOK_SYNC_TIMEOUT_MS: 'abc' },
        lockToken: 'coordinator-token',
        spawn: () => {
          throw new Error('should not spawn')
        }
      }),
    /TOKENBOARD_HOOK_SYNC_TIMEOUT_MS must be a positive integer/
  )

  // A child killed at the boundary is a failure through the existing
  // diagnostic channel, never a silent success.
  assert.throws(
    () =>
      executeTokenBoardSync('codex', {
        syncScriptPath: '/repo/sync.mjs',
        env: {},
        lockToken: 'coordinator-token',
        spawn: () => ({
          error: Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true }),
          status: null,
          stdout: '',
          stderr: ''
        })
      }),
    /ETIMEDOUT/
  )
})

// Round-1 P3-1: sync.mjs deliberately validates TOKENBOARD_HOOK_SYNC_TIMEOUT_MS
// up to the int32 ceiling (setTimeout/spawnSync's own bound). Adding the
// outer +60s headroom to that maximum overflows past it; spawnSync then stops
// enforcing the bound at all (measured: no clamped kill), which is the exact
// silent-unbounded failure this wave removed. The outer wait must saturate at
// the shared ceiling instead.
test('executeTokenBoardSync saturates the outer bound at the int32 ceiling', () => {
  const calls = []
  const spawn = (command, args, options) => {
    calls.push(options)
    return { status: 0, stdout: '' }
  }
  executeTokenBoardSync('codex', {
    syncScriptPath: '/repo/sync.mjs',
    env: { TOKENBOARD_HOOK_SYNC_TIMEOUT_MS: String(maxHookSyncTimeoutMs) },
    lockToken: 'coordinator-token',
    spawn
  })
  assert.equal(calls[0].timeout, maxHookSyncTimeoutMs, 'budget+headroom past the ceiling must saturate, not overflow')
  assert.ok(
    Number.isInteger(calls[0].timeout) && calls[0].timeout <= maxHookSyncTimeoutMs,
    'the wait bound stays inside the range spawnSync enforces'
  )

  // A budget that still fits with its headroom keeps it unclamped: saturation
  // only starts where budget+60s crosses the ceiling.
  executeTokenBoardSync('codex', {
    syncScriptPath: '/repo/sync.mjs',
    env: { TOKENBOARD_HOOK_SYNC_TIMEOUT_MS: String(maxHookSyncTimeoutMs - 90_000) },
    lockToken: 'coordinator-token',
    spawn
  })
  assert.equal(calls[1].timeout, maxHookSyncTimeoutMs - 30_000, 'below the ceiling the full headroom applies')
})

test('the resource knobs are read from the env the caller passed, not the ambient one', () => {
  // `runNotify` resolves five settings from `options.env`; until this line the coordinator fell back
  // to `process.env`, so an embedder's env reached everything except the starvation gate.
  const files = new Map()
  const memoryFileOps = (map) => ({
    exists: (path) => map.has(path),
    readFile: (path) => {
      if (!map.has(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return map.get(path)
    },
    writeFile: () => {},
    unlink: () => {},
    rename: () => {},
    link: () => {},
    readdir: () => []
  })
  // The coordinator catches the throw into the run result rather than letting it escape the hook,
  // so the observable proof that the caller's env was read is the error text naming the knob: with
  // the ambient-only fallback this would have been a normal run.
  const result = runNotify({
    argv: ['--source', 'codex'],
    env: { TOKENBOARD_RESOURCE_WAIVER_GAP_MS: 'not-a-number' },
    stateDir: '/state',
    ...memoryFileOps(files),
    now: () => Date.parse('2026-05-22T10:00:30.000Z'),
    mkdir: () => {},
    process: { pid: 4401, kill: () => true },
    resourcePressure: () => ({ pressured: false, starved: true, detail: 'load 9/cpu' }),
    scheduleTrailing: () => true,
    executeSync: () => ({})
  })
  assert.match(result.error, /TOKENBOARD_RESOURCE_WAIVER_GAP_MS/)
})
