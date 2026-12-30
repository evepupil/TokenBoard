import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { buildNotifyHandler, notifyHandlerErrorLogMaxBytes, processIdentityCacheTtlMs } from './hooks.mjs'
import {
  currentProcessStartIdentity,
  darwinProcessInfoSize,
  darwinStartMicrosecondsOffset,
  darwinStartSecondsOffset,
  processIdentityTimeoutMs,
  supportsReliableSignalZero,
  tasklistTimeoutMs
} from './process-liveness.mjs'

// The handler holds the dispatch lock while it probes the recorded worker's
// start identity, and that probe may retry once when the platform answer is
// indeterminate (see probeProcessStartIdentity). Each attempt is bounded by the
// handler's own 2s probe timeout, so the window a test can legitimately wait
// out is two attempts plus process start-up — longer than the 5s the plain
// background cases need. Every wait returns as soon as the condition holds, so
// the larger ceiling only costs time on a genuine failure.
const backgroundResultTimeoutMs = 15_000
const backgroundResultRetryMs = 25
const processIdentityAvailable = Boolean(currentProcessStartIdentity())

test('notify handler does not forward payload args to the TokenBoard background process', () => {
  const source = buildNotifyHandler({
    stateDir: '/home/user/.tokenboard',
    notifyScriptPath: '/repo/scripts/notify.mjs',
    nodePath: '/usr/bin/node'
  })

  assert.match(source, /spawn\(NODE_PATH, \[NOTIFY_SCRIPT, \.\.\.NOTIFY_SCRIPT_ARGS, "--source", source\]/)
  assert.doesNotMatch(
    source,
    /spawn\(NODE_PATH, \[NOTIFY_SCRIPT, \.\.\.NOTIFY_SCRIPT_ARGS, "--source", source, \.\.\.payloadArgs\]/
  )
  assert.match(source, /function acquireDispatchLock\(\)/)
  assert.match(source, /notify\.dispatch\.lock/)
  assert.match(source, /notify\.dispatch\.worker/)
  assert.match(source, /TOKENBOARD_NOTIFY_DISPATCH_LOCK_TOKEN/)
  assert.match(source, /TOKENBOARD_NOTIFY_DISPATCH_WORKER_PATH/)
  assert.match(source, /const TASKLIST_TIMEOUT_MS = 2000;/)
  assert.match(source, /timeout: TASKLIST_TIMEOUT_MS/)
  assert.match(source, /recordHandlerError\(\s*"process-liveness"/)
  assert.match(source, /DISPATCH_WORKER_IDENTITY_PROBE_GRACE_MS/)
  assert.match(source, /identityProbeStartedAt/)
  const workerMarkerStart = source.indexOf('function setDispatchWorkerPid')
  const workerMarkerEnd = source.indexOf('function releaseDispatchLock', workerMarkerStart)
  assert.ok(workerMarkerStart >= 0 && workerMarkerEnd > workerMarkerStart)
  assert.match(source.slice(workerMarkerStart, workerMarkerEnd), /identityProbeStartedAt: workerStartedAt/)
  assert.match(source, /PROCESS_IDENTITY_CACHE_PATH/)
  assert.doesNotMatch(source, /updateDispatchLockPid/)
  assert.match(
    source,
    /if \(currentIdentity\.status === "known"\) return currentIdentity\.value === worker\.processStartIdentity/
  )
  // A single indeterminate probe must not suppress the dispatch until the next
  // hook event: the probe retries once, and only the second answer is final.
  // The behaviour itself is pinned in the test below; this only guards the
  // generated source from dropping the retry silently.
  assert.match(source, /if \(result\.status === "unknown"\) result = readPlatformIdentity\(\);/)
})

test('notify handler retries an indeterminate start-identity probe exactly once', () => {
  const source = buildNotifyHandler({
    stateDir: '/home/user/.tokenboard',
    notifyScriptPath: '/repo/scripts/notify.mjs',
    nodePath: '/usr/bin/node'
  })
  const helperStart = source.indexOf('function probeProcessStartIdentity')
  const helperEnd = source.indexOf('function readCachedProcessStartIdentity', helperStart)
  assert.ok(helperStart >= 0 && helperEnd > helperStart)

  const run = (answers) =>
    runInNewContext(
      `
      const PROCESS_START_IDENTITY_CACHE = new Map();
      const readCachedProcessStartIdentity = () => null;
      const writeCachedProcessStartIdentity = () => {};
      const answers = ${JSON.stringify(answers)};
      let calls = 0;
      const readPlatformIdentityStub = () => answers[Math.min(calls++, answers.length - 1)];
      const readLinuxProcessStartIdentity = readPlatformIdentityStub;
      const readDarwinProcessStartIdentity = readPlatformIdentityStub;
      const readWindowsProcessStartIdentity = readPlatformIdentityStub;
      ${source.slice(helperStart, helperEnd)}
      const result = probeProcessStartIdentity(4321, "windows:42");
      JSON.stringify([calls, result.status, result.value === undefined ? null : result.value]);
      `,
      { process: { platform: 'win32', pid: 1 } }
    )
  const observe = (answers) => JSON.parse(run(answers))

  // A slow probe that answers on the second attempt is used, not discarded.
  assert.deepEqual(observe([{ status: 'unknown' }, { status: 'known', value: 'windows:42' }]), [
    2,
    'known',
    'windows:42'
  ])
  // Two indeterminate answers stay indeterminate and stop after the retry.
  assert.deepEqual(observe([{ status: 'unknown' }]), [2, 'unknown', null])
  // A determinate answer is never re-probed.
  assert.deepEqual(observe([{ status: 'known', value: 'windows:42' }]), [1, 'known', 'windows:42'])
  assert.deepEqual(observe([{ status: 'dead' }]), [1, 'dead', null])
})

test('notify handler coalesces background workers while the current worker is alive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-'))
  const handlerPath = join(root, 'notify.cjs')
  const backgroundScript = join(root, 'background.mjs')
  const countPath = join(root, 'background-count.txt')

  try {
    await writeFile(
      backgroundScript,
      [
        'import { readFileSync, writeFileSync } from "node:fs"',
        `const countPath = ${JSON.stringify(countPath)}`,
        'let count = 0',
        'try { count = Number(readFileSync(countPath, "utf8")) || 0 } catch {}',
        'writeFileSync(countPath, String(count + 1))',
        'await new Promise((resolve) => setTimeout(resolve, 1000))'
      ].join('\n')
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: backgroundScript,
        nodePath: process.execPath
      })
    )

    assert.equal(spawnSync(process.execPath, [handlerPath, '--source=codex']).status, 0)
    assert.equal(spawnSync(process.execPath, [handlerPath, '--source=codex']).status, 0)
    await waitFor(
      async () => {
        if (!existsSync(countPath)) return false
        return (await readFile(countPath, 'utf8')).trim() === '1'
      },
      () => readDispatchDiagnostic(root)
    )
    assert.deepEqual(await readdir(join(root, 'notify.signal.d')), ['codex.json'])
    await assert.rejects(readFile(join(root, 'notify.signal'), 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test(
  'notify handler replaces a dispatch worker marker when its pid was reused',
  { skip: !processIdentityAvailable },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-dispatch-worker-reused-'))
    const handlerPath = join(root, 'notify.cjs')
    const backgroundScript = join(root, 'background.mjs')
    const countPath = join(root, 'background-count.txt')
    const dispatchToken = 'reused-dispatch-owner'
    const staleIdentity = 'reused-process-identity'

    try {
      await writeFile(
        backgroundScript,
        ['import { writeFileSync } from "node:fs"', `writeFileSync(${JSON.stringify(countPath)}, "started")`].join('\n')
      )
      await writeFile(
        join(root, 'notify.dispatch.lock'),
        JSON.stringify({
          pid: process.pid,
          token: dispatchToken,
          startedAt: '2000-01-01T00:00:00.000Z',
          processStartIdentity: staleIdentity
        })
      )
      await writeFile(
        join(root, `notify.dispatch.worker.${dispatchToken}`),
        JSON.stringify({
          pid: process.pid,
          token: dispatchToken,
          startedAt: '2000-01-01T00:00:00.000Z',
          processStartIdentity: staleIdentity
        })
      )
      await writeFile(
        handlerPath,
        buildNotifyHandler({
          stateDir: root,
          notifyScriptPath: backgroundScript,
          nodePath: process.execPath
        })
      )

      assert.equal(spawnSync(process.execPath, [handlerPath, '--source=codex']).status, 0)
      await waitForText(countPath, 'started', () => readDispatchDiagnostic(root))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)

test('notify handler does not trust a live pid-only dispatch worker marker after startup grace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-dispatch-worker-legacy-'))
  const handlerPath = join(root, 'notify.cjs')
  const backgroundScript = join(root, 'background.mjs')
  const countPath = join(root, 'background-count.txt')
  const dispatchToken = 'legacy-dispatch-owner'

  try {
    await writeFile(
      backgroundScript,
      ['import { writeFileSync } from "node:fs"', `writeFileSync(${JSON.stringify(countPath)}, "started")`].join('\n')
    )
    await writeFile(
      join(root, 'notify.dispatch.lock'),
      JSON.stringify({
        pid: process.pid,
        token: dispatchToken,
        startedAt: '2000-01-01T00:00:00.000Z'
      })
    )
    await writeFile(
      join(root, `notify.dispatch.worker.${dispatchToken}`),
      JSON.stringify({
        pid: process.pid,
        token: dispatchToken,
        startedAt: '2000-01-01T00:00:00.000Z'
      })
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: backgroundScript,
        nodePath: process.execPath
      })
    )

    assert.equal(spawnSync(process.execPath, [handlerPath, '--source=codex']).status, 0)
    await waitForText(countPath, 'started', () => readDispatchDiagnostic(root))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify handler reclaims a markerless dispatch lock after startup grace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-dispatch-markerless-'))
  const handlerPath = join(root, 'notify.cjs')
  const backgroundScript = join(root, 'background.mjs')
  const countPath = join(root, 'background-count.txt')

  try {
    await writeFile(
      backgroundScript,
      ['import { writeFileSync } from "node:fs"', `writeFileSync(${JSON.stringify(countPath)}, "started")`].join('\n')
    )
    await writeFile(
      join(root, 'notify.dispatch.lock'),
      JSON.stringify({
        pid: process.pid,
        token: 'markerless-dispatch-owner',
        startedAt: '2000-01-01T00:00:00.000Z'
      })
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: backgroundScript,
        nodePath: process.execPath
      })
    )

    assert.equal(spawnSync(process.execPath, [handlerPath, '--source=codex']).status, 0)
    await waitForText(countPath, 'started', () => readDispatchDiagnostic(root))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify handler recovers a malformed dispatch lock before starting a worker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-dispatch-recovery-'))
  const handlerPath = join(root, 'notify.cjs')
  const backgroundScript = join(root, 'background.mjs')
  const countPath = join(root, 'background-count.txt')

  try {
    await writeFile(
      backgroundScript,
      ['import { writeFileSync } from "node:fs"', `writeFileSync(${JSON.stringify(countPath)}, "started")`].join('\n')
    )
    await writeFile(join(root, 'notify.dispatch.lock'), '{ truncated')
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: backgroundScript,
        nodePath: process.execPath
      })
    )

    assert.equal(spawnSync(process.execPath, [handlerPath, '--source=codex']).status, 0)
    await waitForText(countPath, 'started', () => readDispatchDiagnostic(root))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify handler keeps the original notify alive when dispatch lock is a directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-dispatch-directory-'))
  const handlerPath = join(root, 'notify.cjs')
  const originalScript = join(root, 'original.mjs')
  const originalResult = join(root, 'original-result.txt')

  try {
    await writeFile(
      originalScript,
      ['import { writeFileSync } from "node:fs"', `writeFileSync(${JSON.stringify(originalResult)}, "forwarded")`].join(
        '\n'
      )
    )
    await writeFile(
      join(root, 'codex_notify_original.json'),
      JSON.stringify({
        notify: [process.execPath, originalScript]
      })
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: join(root, 'missing-background.mjs'),
        nodePath: process.execPath
      })
    )
    await import('node:fs/promises').then(({ mkdir }) => mkdir(join(root, 'notify.dispatch.lock')))

    const result = spawnSync(process.execPath, [handlerPath, '--source=codex'])

    assert.equal(result.status, 0)
    await waitForText(originalResult, 'forwarded', () => readDispatchDiagnostic(root))
    assert.match(await readFile(join(root, 'notify-handler-errors.log'), 'utf8'), /dispatch-lock/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify handler records a background spawn error and releases its dispatch lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-spawn-error-'))
  const handlerPath = join(root, 'notify.cjs')

  try {
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: '\u0000',
        nodePath: process.execPath
      })
    )

    assert.equal(
      spawnSync(process.execPath, [handlerPath, '--source=codex'], {
        timeout: backgroundResultTimeoutMs
      }).status,
      0
    )
    await waitFor(async () => {
      try {
        return (await readFile(join(root, 'notify-handler-errors.log'), 'utf8')).includes('"stage":"background"')
      } catch {
        return false
      }
    })
    const log = await readFile(join(root, 'notify-handler-errors.log'), 'utf8')
    assert.equal(log.includes(root), false)
    assert.equal(log.includes('\\u0000'), false)
    assert.equal(existsSync(join(root, 'notify.dispatch.lock')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify handler leaves cooldown work to a live trailing process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-trailing-'))
  const handlerPath = join(root, 'notify.cjs')
  const backgroundScript = join(root, 'background.mjs')
  const countPath = join(root, 'background-count.txt')
  const trailingScript = join(root, 'trailing.mjs')
  const trailingLockPath = join(root, 'trailing.lock')
  let trailingPid

  try {
    await writeFile(
      backgroundScript,
      ['import { writeFileSync } from "node:fs"', `writeFileSync(${JSON.stringify(countPath)}, "started")`].join('\n')
    )
    await writeFile(
      trailingScript,
      [
        'import { writeFileSync } from "node:fs"',
        `writeFileSync(${JSON.stringify(trailingLockPath)}, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))`,
        // Outlive the whole test. Resolving a Windows start identity is a ~1.5s
        // PowerShell spawn (2s cap), so under a loaded suite both the probe here
        // and the handler's later read can need the child alive for many seconds;
        // a 5s life let the fixture become a "dead" pid mid-test.
        'await new Promise((resolve) => setTimeout(resolve, 120000))'
      ].join('\n')
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: backgroundScript,
        nodePath: process.execPath
      })
    )
    const trailing = spawn(process.execPath, [trailingScript], { detached: true, stdio: 'ignore' })
    trailingPid = trailing.pid
    trailing.unref()

    await waitFor(() => existsSync(trailingLockPath))
    let processStartIdentity
    // Each attempt spawns PowerShell with a 2s cap on Windows, so the default 5s
    // budget affords barely two tries before the probe itself eats it — under a
    // loaded suite that reads as "identity never resolved" while the child is
    // alive. Give the probe room to retry a few times.
    await waitFor(
      () => {
        processStartIdentity = currentProcessStartIdentity({ pid: trailingPid })
        return Boolean(processStartIdentity)
      },
      undefined,
      30_000
    )
    assert.ok(processStartIdentity)
    await writeFile(
      trailingLockPath,
      JSON.stringify({
        pid: trailingPid,
        startedAt: new Date().toISOString(),
        processStartIdentity
      })
    )
    assert.equal(spawnSync(process.execPath, [handlerPath, '--source=codex']).status, 0)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(existsSync(countPath), false)
    assert.match(await readFile(join(root, 'notify.signal.d', 'codex.json'), 'utf8'), /"source":"codex"/)
  } finally {
    if (trailingPid) {
      try {
        process.kill(trailingPid, 'SIGTERM')
      } catch {}
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('notify handler does not trust a legacy pid-only trailing lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-trailing-legacy-'))
  const handlerPath = join(root, 'notify.cjs')
  const backgroundScript = join(root, 'background.mjs')
  const countPath = join(root, 'background-count.txt')
  const trailingScript = join(root, 'trailing.mjs')
  const trailingLockPath = join(root, 'trailing.lock')
  let trailingPid

  try {
    await writeFile(
      backgroundScript,
      ['import { writeFileSync } from "node:fs"', `writeFileSync(${JSON.stringify(countPath)}, "started")`].join('\n')
    )
    await writeFile(
      trailingScript,
      [
        'import { writeFileSync } from "node:fs"',
        `writeFileSync(${JSON.stringify(trailingLockPath)}, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))`,
        'await new Promise((resolve) => setTimeout(resolve, 5000))'
      ].join('\n')
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: backgroundScript,
        nodePath: process.execPath
      })
    )
    const trailing = spawn(process.execPath, [trailingScript], { detached: true, stdio: 'ignore' })
    trailingPid = trailing.pid
    trailing.unref()

    await waitFor(() => existsSync(trailingLockPath))
    assert.equal(spawnSync(process.execPath, [handlerPath, '--source=codex']).status, 0)
    await waitForText(countPath, 'started', () => readDispatchDiagnostic(root))
  } finally {
    if (trailingPid) {
      try {
        process.kill(trailingPid, 'SIGTERM')
      } catch {}
    }
    await rm(root, { recursive: true, force: true })
  }
})

test(
  'notify handler dispatches when a live trailing pid has been reused',
  { skip: !processIdentityAvailable },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-trailing-reused-'))
    const handlerPath = join(root, 'notify.cjs')
    const backgroundScript = join(root, 'background.mjs')
    const countPath = join(root, 'background-count.txt')
    const trailingScript = join(root, 'trailing.mjs')
    const trailingLockPath = join(root, 'trailing.lock')
    let trailingPid

    try {
      await writeFile(
        backgroundScript,
        ['import { writeFileSync } from "node:fs"', `writeFileSync(${JSON.stringify(countPath)}, "started")`].join('\n')
      )
      await writeFile(
        trailingScript,
        [
          'import { writeFileSync } from "node:fs"',
          `writeFileSync(${JSON.stringify(trailingLockPath)}, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), processStartIdentity: "reused-process-identity" }))`,
          'await new Promise((resolve) => setTimeout(resolve, 5000))'
        ].join('\n')
      )
      await writeFile(
        handlerPath,
        buildNotifyHandler({
          stateDir: root,
          notifyScriptPath: backgroundScript,
          nodePath: process.execPath
        })
      )
      const trailing = spawn(process.execPath, [trailingScript], { detached: true, stdio: 'ignore' })
      trailingPid = trailing.pid
      trailing.unref()

      await waitFor(() => existsSync(trailingLockPath))
      assert.equal(spawnSync(process.execPath, [handlerPath, '--source=codex']).status, 0)
      await waitForText(countPath, 'started', () => readDispatchDiagnostic(root))
    } finally {
      if (trailingPid) {
        try {
          process.kill(trailingPid, 'SIGTERM')
        } catch {}
      }
      await rm(root, { recursive: true, force: true })
    }
  }
)

test('detached notify worker releases dispatch ownership after scheduling trailing work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-dispatch-'))
  const handlerPath = join(root, 'notify.cjs')
  const notifyPath = fileURLToPath(new URL('./notify.mjs', import.meta.url))
  let trailingPid

  try {
    await writeFile(join(root, 'config.json'), JSON.stringify({ updatedAt: new Date().toISOString() }))
    await writeFile(join(root, 'last-success.json'), new Date().toISOString())
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: notifyPath,
        nodePath: process.execPath
      })
    )

    assert.equal(spawnSync(process.execPath, [handlerPath, '--source=codex']).status, 0)
    await assertTrailingLockAlwaysParses(join(root, 'trailing.lock'))
    trailingPid = JSON.parse(await readFile(join(root, 'trailing.lock'), 'utf8')).pid
    await waitFor(() => !existsSync(join(root, 'notify.dispatch.lock')))
    await waitFor(
      async () => !(await readdir(root)).some((name) => name.startsWith('notify.dispatch.worker.')),
      () => readDispatchDiagnostic(root)
    )
    assert.equal(existsSync(join(root, 'notify.dispatch.worker')), false)
    assert.equal(
      (await readdir(root)).some((name) => name.startsWith('notify.dispatch.worker.')),
      false
    )
  } finally {
    // `trailingPid` was read while the lock could still hold the dispatch worker's own pid:
    // the worker writes the lock on acquire and only republishes it with the detached child's
    // pid once that child has spawned, which can land after the read above. Killing only the
    // stale pid leaves the real child alive to wake up minutes later and recreate this state
    // directory after the removal below. The dispatch waits above guarantee the republish has
    // happened, so re-read and kill whatever the lock names now, alongside the earlier pid.
    let publishedPid
    try {
      publishedPid = JSON.parse(await readFile(join(root, 'trailing.lock'), 'utf8')).pid
    } catch {}
    for (const pid of new Set([trailingPid, publishedPid])) {
      if (Number.isSafeInteger(pid)) {
        try {
          process.kill(pid, 'SIGTERM')
        } catch {}
      }
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('notify handler preserves payload source args for the original Codex notify command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-'))
  const handlerPath = join(root, 'notify.cjs')
  const backgroundScript = join(root, 'background.mjs')
  const originalScript = join(root, 'original.mjs')
  const backgroundArgsPath = join(root, 'background-args.json')
  const originalArgsPath = join(root, 'original-args.json')

  try {
    await writeFile(
      backgroundScript,
      [
        'import { writeFileSync } from "node:fs"',
        `writeFileSync(${JSON.stringify(backgroundArgsPath)}, JSON.stringify(process.argv.slice(2)))`
      ].join('\n')
    )
    await writeFile(
      originalScript,
      [
        'import { writeFileSync } from "node:fs"',
        `writeFileSync(${JSON.stringify(originalArgsPath)}, JSON.stringify(process.argv.slice(2)))`
      ].join('\n')
    )
    await writeFile(
      join(root, 'codex_notify_original.json'),
      `${JSON.stringify({
        notify: [process.execPath, originalScript]
      })}\n`
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: backgroundScript,
        nodePath: process.execPath
      })
    )

    const result = spawnSync(process.execPath, [
      handlerPath,
      '--source=codex',
      '--source',
      'payload-source',
      '--payload',
      'value'
    ])

    assert.equal(result.status, 0)
    assert.match(await readFile(join(root, 'notify.signal.d', 'codex.json'), 'utf8'), /"source":"codex"/)
    assert.deepEqual(await readJsonFile(backgroundArgsPath), ['--source', 'codex'])
    assert.deepEqual(await readJsonFile(originalArgsPath), ['--source', 'payload-source', '--payload', 'value'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify handler strips self --previous-notify from original Codex wrapper without looping', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-unwrap-'))
  const handlerPath = join(root, 'notify.cjs')
  const backgroundScript = join(root, 'background.mjs')
  const originalWrapperScript = join(root, 'wrapper.mjs')
  const originalArgsPath = join(root, 'wrapper-args.json')

  try {
    await writeFile(backgroundScript, 'export {}')
    await writeFile(
      originalWrapperScript,
      [
        'import { writeFileSync } from "node:fs"',
        `writeFileSync(${JSON.stringify(originalArgsPath)}, JSON.stringify(process.argv.slice(2)))`
      ].join('\n')
    )
    await writeFile(
      join(root, 'codex_notify_original.json'),
      JSON.stringify({
        notify: [
          process.execPath,
          originalWrapperScript,
          'turn-ended',
          '--previous-notify',
          JSON.stringify([process.execPath, handlerPath, '--source=codex'])
        ]
      })
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: backgroundScript,
        nodePath: process.execPath,
        notifyHandlerPath: handlerPath
      })
    )

    const result = spawnSync(process.execPath, [handlerPath, '--source=codex', '{"type":"agent-turn-complete"}'])

    assert.equal(result.status, 0)
    assert.deepEqual(await readJsonFile(originalArgsPath), ['turn-ended', '{"type":"agent-turn-complete"}'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify handler recognises a self chain recorded through another symlink alias', async () => {
  // A symlinked HOME (or any symlinked state directory) makes Node's
  // __filename a realpath while notify commands recorded in configs keep a
  // symlink spelling. This chain uses a *second* alias — neither the runtime
  // realpath nor the install spelling baked into the handler — so only the
  // realpath canonicalization of the recorded path can recognise it. Junction
  // links keep the case runnable on Windows, where plain symlinks need extra
  // privileges.
  const base = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-symlink-'))
  const realRoot = join(base, 'real')
  const installLink = join(base, 'install-link')
  const recordedLink = join(base, 'recorded-link')
  const handlerPath = join(realRoot, 'notify.cjs')
  const installHandlerPath = join(installLink, 'notify.cjs')
  const recordedHandlerPath = join(recordedLink, 'notify.cjs')
  const backgroundScript = join(realRoot, 'background.mjs')
  const originalWrapperScript = join(realRoot, 'wrapper.mjs')
  const originalArgsPath = join(realRoot, 'wrapper-args.json')

  try {
    await mkdir(realRoot)
    await symlink(realRoot, installLink, 'junction')
    await symlink(realRoot, recordedLink, 'junction')
    await writeFile(backgroundScript, 'export {}')
    await writeFile(
      originalWrapperScript,
      [
        'import { writeFileSync } from "node:fs"',
        `writeFileSync(${JSON.stringify(originalArgsPath)}, JSON.stringify(process.argv.slice(2)))`
      ].join('\n')
    )
    await writeFile(
      join(realRoot, 'codex_notify_original.json'),
      JSON.stringify({
        notify: [
          process.execPath,
          originalWrapperScript,
          'turn-ended',
          '--previous-notify',
          JSON.stringify([process.execPath, recordedHandlerPath, '--source=codex'])
        ]
      })
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: realRoot,
        notifyScriptPath: backgroundScript,
        nodePath: process.execPath,
        notifyHandlerPath: installHandlerPath
      })
    )

    const result = spawnSync(process.execPath, [installHandlerPath, '--source=codex', '{"type":"agent-turn-complete"}'])

    assert.equal(result.status, 0)
    assert.deepEqual(await readJsonFile(originalArgsPath), ['turn-ended', '{"type":"agent-turn-complete"}'])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('notify handler skips direct self-referencing original notify commands even in shell wrappers', async () => {
  // The recorded command is a shell one-liner that embeds the handler path as
  // text, so the candidate is not a path realpath can resolve. The self-check
  // must recognise the install spelling inside the string — here through a
  // symlinked state directory, where the runtime realpath differs from the
  // spelling written into configs.
  const base = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-self-skip-'))
  const realRoot = join(base, 'real')
  const linkRoot = join(base, 'link')
  const handlerPath = join(realRoot, 'notify.cjs')
  const linkedHandlerPath = join(linkRoot, 'notify.cjs')
  const backgroundScript = join(realRoot, 'background.mjs')
  const markerPath = join(realRoot, 'unexpected-original.txt')

  try {
    await mkdir(realRoot)
    await symlink(realRoot, linkRoot, 'junction')
    await writeFile(backgroundScript, 'export {}')
    await writeFile(
      join(realRoot, 'codex_notify_original.json'),
      JSON.stringify({
        notify: [
          process.execPath,
          '-e',
          `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, ${JSON.stringify(linkedHandlerPath)})`
        ]
      })
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: realRoot,
        notifyScriptPath: backgroundScript,
        nodePath: process.execPath,
        notifyHandlerPath: linkedHandlerPath
      })
    )

    const result = spawnSync(process.execPath, [linkedHandlerPath, '--source=codex'])
    assert.equal(result.status, 0)
    // The forwarder spawns detached, so absence cannot be proven instantly.
    // Poll for a bounded window and fail the moment the marker appears; a
    // fixed sleep shorter than a loaded machine's Node start-up would let a
    // broken self-check pass by timing.
    const markerDeadline = Date.now() + 5_000
    while (!existsSync(markerPath) && Date.now() < markerDeadline) {
      await new Promise((resolve) => setTimeout(resolve, backgroundResultRetryMs))
    }
    assert.equal(existsSync(markerPath), false)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('notify handler records an original notify spawn error without blocking the hook', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-original-error-'))
  const handlerPath = join(root, 'notify.cjs')

  try {
    await writeFile(
      join(root, 'codex_notify_original.json'),
      JSON.stringify({
        notify: [join(root, 'missing-original-command')]
      })
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: join(root, 'missing-background.mjs'),
        nodePath: process.execPath
      })
    )

    assert.equal(
      spawnSync(process.execPath, [handlerPath, '--source=codex'], {
        timeout: backgroundResultTimeoutMs
      }).status,
      0
    )
    await waitFor(async () => {
      try {
        return (await readFile(join(root, 'notify-handler-errors.log'), 'utf8')).includes('"stage":"original"')
      } catch {
        return false
      }
    })
    const log = await readFile(join(root, 'notify-handler-errors.log'), 'utf8')
    assert.equal(log.includes(root), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify handler records foreground failures for local diagnosis', () => {
  const source = buildNotifyHandler({
    stateDir: '/home/user/.tokenboard',
    notifyScriptPath: '/repo/scripts/notify.mjs',
    nodePath: '/usr/bin/node'
  })

  assert.match(source, /notify-handler-errors\.log/)
  assert.match(source, /recordHandlerError\("enqueue", error\)/)
  assert.match(
    source,
    /recordHandlerError\("background", error, \[NODE_PATH, NOTIFY_SCRIPT, \.\.\.NOTIFY_SCRIPT_ARGS\]\)/
  )
  assert.match(source, /function errorMessage\(error\)/)
  assert.match(source, /function safeErrorString\(value\)/)
  assert.doesNotMatch(source, /: String\(error\)/)
  assert.match(source, /return "Unknown error"/)
})

test('notify handler formats hostile errors without throwing at runtime', () => {
  const source = buildNotifyHandler({
    stateDir: '/home/user/.tokenboard',
    notifyScriptPath: '/repo/scripts/notify.mjs',
    nodePath: '/usr/bin/node'
  })
  const helperStart = source.indexOf('function errorMessage(error)')
  const helperEnd = source.indexOf('function isMissingFileError(error)')

  assert.notEqual(helperStart, -1)
  assert.notEqual(helperEnd, -1)
  const results = runInNewContext(`
    ${source.slice(helperStart, helperEnd)}
    const hostileError = new Error("failed");
    Object.defineProperties(hostileError, {
      message: { get() { throw new Error("message failed"); } },
      name: { get() { throw new Error("name failed"); } }
    });
    [
      errorMessage(new Error("")),
      errorMessage(Object.create(null)),
      errorMessage({ toString() { throw new Error("toString failed"); } }),
      errorMessage(hostileError)
    ];
  `)

  assert.deepEqual(Array.from(results), ['Error', 'Unknown error', 'Unknown error', 'Unknown error'])
})

test('notify handler records invalid source without enqueueing background work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-'))
  const handlerPath = join(root, 'notify.cjs')
  const backgroundScript = join(root, 'background.mjs')
  const backgroundArgsPath = join(root, 'background-args.json')

  try {
    await writeFile(
      backgroundScript,
      [
        'import { writeFileSync } from "node:fs"',
        `writeFileSync(${JSON.stringify(backgroundArgsPath)}, JSON.stringify(process.argv.slice(2)))`
      ].join('\n')
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: backgroundScript,
        nodePath: process.execPath
      })
    )

    const result = spawnSync(process.execPath, [handlerPath, '--source=bad-source'])

    assert.equal(result.status, 0)
    await assert.rejects(readFile(join(root, 'notify.signal'), 'utf8'))
    await assert.rejects(readFile(backgroundArgsPath, 'utf8'))
    const log = await readFile(join(root, 'notify-handler-errors.log'), 'utf8')
    assert.match(log, /Unsupported TokenBoard hook source/)
    assert.doesNotMatch(log, /bad-source/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('notify handler bounds its error log while retaining recent diagnostics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-hook-handler-log-bound-'))
  const handlerPath = join(root, 'notify.cjs')
  const logPath = join(root, 'notify-handler-errors.log')

  try {
    const oldLine = '{"stage":"old"}\n'
    await writeFile(
      logPath,
      oldLine.repeat(Math.ceil((notifyHandlerErrorLogMaxBytes + oldLine.length) / oldLine.length))
    )
    await writeFile(
      handlerPath,
      buildNotifyHandler({
        stateDir: root,
        notifyScriptPath: join(root, 'missing-background.mjs'),
        nodePath: process.execPath
      })
    )

    assert.equal(spawnSync(process.execPath, [handlerPath, '--source=bad-source']).status, 0)
    const log = await readFile(logPath, 'utf8')
    assert.ok(Buffer.byteLength(log) <= notifyHandlerErrorLogMaxBytes)
    assert.match(log.trimEnd().split('\n').at(-1) ?? '', /"stage":"source"/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function readJsonFile(path) {
  let lastError
  const deadline = Date.now() + backgroundResultTimeoutMs
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(path, 'utf8'))
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, backgroundResultRetryMs))
    }
  }
  throw lastError
}

// K1b-1: while the dispatched worker lived (a sync can run 30 minutes), every
// hook event re-spawned the identity probe storm: the persistent disk cache
// TTL was 1000ms, so any two events more than a second apart always missed,
// and the win32 liveness branch spawned tasklist even on Node runtimes whose
// kill(pid, 0) is reliable. These tests bound the processes started per event
// with counting injections and a deterministic fake clock — no timing
// assertions: the fake clock is an input, the assertions are probe counts and
// the dispatch-gate verdict.

// P3-4 (round 1) + P3-a (round 2): the generated handler carries
// hand-mirrored copies of process-liveness.mjs — the Windows signal-zero
// version gate, both probe timeouts (TASKLIST_TIMEOUT_MS,
// PROCESS_IDENTITY_TIMEOUT_MS) and the three Darwin process-info offsets
// (DARWIN_PROCESS_INFO_SIZE, DARWIN_START_SECONDS_OFFSET,
// DARWIN_START_MICROSECONDS_OFFSET). Nothing else pinned them; changing a
// threshold on one side kept the suite green while behavior silently forked.
// The version table is the third opinion so both copies must be broken
// together to pass. Sensitivity was mutation-proven before and after
// extension (gate 16→15, TASKLIST_TIMEOUT_MS 2000→3000, module-side
// tasklistTimeoutMs and Darwin size 136→137 all turn this red).
test('the handler mirrors of process-liveness gate and constants stay pinned', () => {
  const source = buildNotifyHandler({
    stateDir: '/home/user/.tokenboard',
    notifyScriptPath: '/repo/scripts/notify.mjs',
    nodePath: '/usr/bin/node'
  })
  const block = sliceHandlerSource(
    source,
    'function supportsReliableSignalZero()',
    'function normalizeNotifyPath(value)'
  )

  const evaluateMirror = (nodeVersion) => {
    const context = {
      process: { pid: 1, platform: 'win32', versions: { node: nodeVersion }, kill: () => true },
      spawnSync: () => ({ status: 0, stdout: '', stderr: '' }),
      TASKLIST_COMMAND: 'tasklist.exe',
      TASKLIST_TIMEOUT_MS: 2000,
      recordHandlerError: () => {},
      result: undefined
    }
    runInNewContext(block + '\nresult = supportsReliableSignalZero();', context)
    return context.result
  }

  for (const [nodeVersion, expected] of [
    ['22.12.0', false],
    ['22.15.9', false],
    ['22.16.0', true],
    ['23.9.0', false],
    ['24.0.0', true],
    ['26.0.0', true]
  ]) {
    assert.equal(
      supportsReliableSignalZero('win32', nodeVersion),
      expected,
      `process-liveness module gate at node ${nodeVersion}`
    )
    assert.equal(
      evaluateMirror(nodeVersion),
      expected,
      `handler-mirrored gate at node ${nodeVersion} must agree with process-liveness.mjs`
    )
  }

  const tasklistMirror = Number(source.match(/const TASKLIST_TIMEOUT_MS = (\d+);/)?.[1])
  const identityMirror = Number(source.match(/const PROCESS_IDENTITY_TIMEOUT_MS = (\d+);/)?.[1])
  assert.equal(
    tasklistMirror,
    tasklistTimeoutMs,
    'handler TASKLIST_TIMEOUT_MS must equal process-liveness tasklistTimeoutMs'
  )
  assert.equal(
    identityMirror,
    processIdentityTimeoutMs,
    'handler PROCESS_IDENTITY_TIMEOUT_MS must equal process-liveness processIdentityTimeoutMs'
  )

  for (const [name, moduleValue] of [
    ['DARWIN_PROCESS_INFO_SIZE', darwinProcessInfoSize],
    ['DARWIN_START_SECONDS_OFFSET', darwinStartSecondsOffset],
    ['DARWIN_START_MICROSECONDS_OFFSET', darwinStartMicrosecondsOffset]
  ]) {
    const mirror = Number(source.match(new RegExp(`const ${name} = (\\d+);`))?.[1])
    assert.equal(mirror, moduleValue, `handler ${name} must equal the process-liveness.mjs constant it mirrors`)
  }
})

function sliceHandlerSource(source, startAnchor, endAnchor) {
  const start = source.indexOf(startAnchor)
  const end = source.indexOf(endAnchor, start)
  assert.ok(start >= 0, `generated handler is missing ${startAnchor}`)
  assert.ok(end > start, `generated handler slice ${startAnchor}..${endAnchor} is malformed`)
  return source.slice(start, end)
}

function identityCacheDeclarations(source) {
  const ttl = source.match(/const PROCESS_IDENTITY_CACHE_TTL_MS = (\d+);/)?.[1]
  const grace = source.match(/const TRAILING_WORKER_IDENTITY_PROBE_GRACE_MS = (\d+);/)?.[1]
  assert.ok(ttl, 'generated handler must declare PROCESS_IDENTITY_CACHE_TTL_MS')
  assert.ok(grace, 'generated handler must declare TRAILING_WORKER_IDENTITY_PROBE_GRACE_MS')
  return [
    'const PROCESS_START_IDENTITY_CACHE = new Map();',
    `const TRAILING_WORKER_IDENTITY_PROBE_GRACE_MS = ${grace};`,
    `const PROCESS_IDENTITY_CACHE_TTL_MS = ${ttl};`,
    ''
  ].join('\n')
}

function memoryFs(entries = []) {
  const files = new Map(entries)
  return {
    files,
    mkdirSync: () => {},
    readFileSync: (path) => {
      const value = files.get(path)
      if (value === undefined) {
        const error = new Error(`ENOENT: ${path}`)
        error.code = 'ENOENT'
        throw error
      }
      return value
    },
    writeFileSync: (path, value) => {
      files.set(path, String(value))
    },
    renameSync: (from, to) => {
      files.set(to, files.get(from))
      files.delete(from)
    },
    unlinkSync: (path) => {
      files.delete(path)
    }
  }
}

function baseProbeContext(overrides = {}) {
  const clock = { t: 1_700_000_000_000 }
  const identity = { answer: 'windows:42', probes: 0 }
  const fs = memoryFs()
  // Each hook event is a fresh handler process: every event re-evaluates the
  // sliced helpers in a NEW context (the in-memory map resets), while the fake
  // fs, the clock and the probe counter close over shared state — exactly the
  // split between the per-process cache and the persistent disk cache.
  const makeContext = () => ({
    process: { pid: 1, platform: 'win32' },
    Date: { now: () => clock.t },
    readFileSync: fs.readFileSync,
    writeFileSync: fs.writeFileSync,
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
    mkdirSync: fs.mkdirSync,
    STATE_DIR: '/state',
    PROCESS_IDENTITY_CACHE_PATH: '/state/notify-process-identity-cache.json',
    join: (...parts) => parts.join('/'),
    recordHandlerError: () => {},
    readLinuxProcessStartIdentity: () => ({ status: 'unknown' }),
    readDarwinProcessStartIdentity: () => ({ status: 'unknown' }),
    readWindowsProcessStartIdentity: () => {
      identity.probes += 1
      return { status: 'known', value: identity.answer }
    },
    result: undefined,
    ...overrides
  })
  const run = (block, expr) => {
    const context = makeContext()
    runInNewContext(`${block}\nresult = ${expr};`, context)
    return context.result
  }
  return { clock, identity, fs, run }
}

test('notify handler caches probed process identities across hook events, not just one second', () => {
  const source = buildNotifyHandler({
    stateDir: '/home/user/.tokenboard',
    notifyScriptPath: '/repo/scripts/notify.mjs',
    nodePath: '/usr/bin/node'
  })

  // A one-second TTL guaranteed a cross-event miss: the identity probe storm
  // this guards against was the normal case, never the exception. The window
  // must sit between 10 and 30 seconds so a burst of hook events over one
  // live worker pays for the probe once.
  assert.ok(
    processIdentityCacheTtlMs >= 10_000 && processIdentityCacheTtlMs <= 30_000,
    `processIdentityCacheTtlMs must be within 10-30s, got ${processIdentityCacheTtlMs}`
  )
  assert.match(source, new RegExp(`const PROCESS_IDENTITY_CACHE_TTL_MS = ${processIdentityCacheTtlMs};`))
  // The win32 tasklist probe is only for runtimes without reliable signal-zero.
  assert.match(source, /if \(process\.platform === "win32" && !supportsReliableSignalZero\(\)\) \{/)
})

test('notify handler skips the tasklist probe on Windows runtimes with reliable signal-zero', () => {
  const source = buildNotifyHandler({
    stateDir: '/home/user/.tokenboard',
    notifyScriptPath: '/repo/scripts/notify.mjs',
    nodePath: '/usr/bin/node'
  })
  const block = sliceHandlerSource(
    source,
    'function supportsReliableSignalZero()',
    'function normalizeNotifyPath(value)'
  )

  const run = ({ nodeVersion, killBehavior, tasklistStdout = '', platform = 'win32' }) => {
    const spawnCalls = []
    const handlerErrors = []
    const context = {
      process: {
        pid: 1,
        platform,
        versions: { node: nodeVersion },
        kill: () => {
          if (killBehavior === 'ok') return true
          const error = new Error(`kill failed: ${killBehavior}`)
          error.code = killBehavior
          throw error
        }
      },
      spawnSync: (command, args, options) => {
        spawnCalls.push({ command, args, options })
        return { status: 0, stdout: tasklistStdout, stderr: '' }
      },
      TASKLIST_COMMAND: 'tasklist.exe',
      TASKLIST_TIMEOUT_MS: 2000,
      // The third parameter of recordHandlerError is the sensitiveValues
      // REDACTION list, not a detail tag (round 2 P2-a): the logged record
      // is { stage, message, at } and any listed literal is replaced by
      // <redacted>. Passing ["kill"] here would scrub the very word that
      // names the failed call. Nothing in this message is sensitive: [].
      recordHandlerError: (stage, error, sensitiveValues) =>
        handlerErrors.push({ stage, sensitiveValues: [...(sensitiveValues ?? [])] }),
      result: undefined
    }
    runInNewContext(`${block}\nresult = isProcessAlive(4321);`, context)
    return { alive: context.result, spawnCalls, handlerErrors }
  }

  const csvWithPid = '"node.exe","4321","Console","1","10,000 K"'
  const csvWithoutPid = '"node.exe","777","Console","1","10,000 K"'
  const livenessRecord = [{ stage: 'process-liveness', sensitiveValues: [] }]

  // Reliable signal-zero runtimes answer from kill(pid, 0) and start no process.
  for (const nodeVersion of ['22.16.0', '24.4.1']) {
    assert.deepEqual(
      run({ nodeVersion, killBehavior: 'ok' }),
      { alive: true, spawnCalls: [], handlerErrors: [] },
      `${nodeVersion}: a live pid must be alive without spawning tasklist`
    )
    assert.deepEqual(
      run({ nodeVersion, killBehavior: 'ESRCH' }),
      { alive: false, spawnCalls: [], handlerErrors: [] },
      `${nodeVersion}: ESRCH must read as dead without spawning tasklist`
    )
    assert.deepEqual(
      run({ nodeVersion, killBehavior: 'EPERM' }),
      { alive: true, spawnCalls: [], handlerErrors: [] },
      `${nodeVersion}: EPERM proves existence, not death, and must not fall through to tasklist`
    )
    // Any other error leaves the answer unknown; like the POSIX branch the
    // handler keeps the lock fail-open rather than paying for a spawn. But
    // fail-open must not be INVISIBLE: the tasklist branch this replaced
    // logged every probe failure, so a permanently broken kill-0 host would
    // suppress dispatch on every event with zero trace in the log — exactly
    // the "no new record == healthy" acceptance the Windows check reads.
    // Neither ESRCH nor EPERM means the signal-0 answer itself broke.
    assert.deepEqual(
      run({ nodeVersion, killBehavior: 'ERR_UNKNOWN' }),
      { alive: true, spawnCalls: [], handlerErrors: livenessRecord },
      `${nodeVersion}: an unclassified kill error must stay fail-open without spawning tasklist, and must leave a process-liveness record`
    )
  }

  // The POSIX branch predates this gate and its noise surface stays as is:
  // fail-open verdict, no log record for the same class of error.
  assert.deepEqual(
    run({ nodeVersion: '24.4.1', killBehavior: 'EINVAL', platform: 'linux' }),
    { alive: true, spawnCalls: [], handlerErrors: [] },
    'linux must keep the pre-existing silent fail-open'
  )

  // Legacy Windows runtimes (Node < 22.16, and the 23.x line process-liveness
  // refuses to trust) keep the bounded tasklist probe exactly as before.
  const legacyAlive = run({ nodeVersion: '22.12.0', killBehavior: 'ok', tasklistStdout: csvWithPid })
  assert.equal(legacyAlive.alive, true)
  assert.equal(legacyAlive.spawnCalls.length, 1)
  assert.equal(legacyAlive.spawnCalls[0].command, 'tasklist.exe')
  assert.equal(legacyAlive.spawnCalls[0].options.timeout, 2000)
  const legacyDead = run({ nodeVersion: '22.12.0', killBehavior: 'ESRCH', tasklistStdout: csvWithoutPid })
  assert.equal(legacyDead.alive, false)
  assert.equal(legacyDead.spawnCalls.length, 1)
})

test('notify handler logs the kill-0 failure so the record names the call and the errno', () => {
  const source = buildNotifyHandler({
    stateDir: '/state',
    notifyScriptPath: '/repo/notify.mjs',
    nodePath: '/usr/bin/node'
  })
  const gateBlock = sliceHandlerSource(
    source,
    'function supportsReliableSignalZero()',
    'function normalizeNotifyPath(value)'
  )
  const logBlock = sliceHandlerSource(
    source,
    'function recordHandlerError(stage, error, sensitiveValues = [])',
    'function writeQueuedSignal(payload, source)'
  )

  const lines = []
  const context = {
    process: {
      pid: 1,
      platform: 'win32',
      versions: { node: '22.16.0' },
      kill: () => {
        const error = new Error('kill EINVAL')
        error.code = 'EINVAL'
        throw error
      },
      stderr: { write: (chunk) => lines.push(`stderr:${chunk}`) }
    },
    spawnSync: () => ({ status: 0, stdout: '', stderr: '' }),
    STATE_DIR: '/state',
    SIGNAL_DIR: '/state/notify.signal.d',
    DISPATCH_LOCK_PATH: '/state/notify.dispatch.lock',
    DISPATCH_WORKER_PATH: '/state/notify.dispatch.worker',
    TASKLIST_COMMAND: 'C:\\Windows\\System32\\tasklist.exe',
    NODE_PATH: 'C:\\Program Files\\nodejs\\node.exe',
    NOTIFY_SCRIPT: '/repo/notify.mjs',
    SELF_PATH: '/state/notify.cjs',
    HOME_DIR: '/home/user',
    HANDLER_ERROR_LOG_PATH: '/state/notify-handler-errors.log',
    HANDLER_ERROR_LOG_MAX_BYTES: 65_536,
    HANDLER_ERROR_MESSAGE_MAX_CHARS: 4_096,
    Buffer,
    Date: class {
      toISOString() {
        return '2026-01-01T00:00:00.000Z'
      }
      static now() {
        return 1_767_225_600_000
      }
    },
    mkdirSync: () => {},
    appendFileSync: (path, line) => lines.push(String(line)),
    openSync: () => 42,
    fstatSync: () => ({ size: 128 }),
    readSync: () => 0,
    closeSync: () => {},
    writeSync: () => {},
    renameSync: () => {},
    unlinkSync: () => {},
    result: undefined
  }
  runInNewContext(`${gateBlock}${logBlock}\nresult = isProcessAlive(4321);`, context)
  assert.equal(context.result, true)
  assert.equal(lines.length, 1, 'the broken probe must leave exactly one handler-log record')
  const record = JSON.parse(lines[0].trim())
  assert.equal(record.stage, 'process-liveness')
  // Round 1 made win32 kill-0 failures visible; round 2 caught that the call
  // passed ["kill"] as the THIRD parameter, which is the sensitiveValues
  // redaction list — the record on disk scrubbed the very word naming the
  // failed syscall ("<redacted> EINVAL"). The whole point is that an operator
  // can see which call broke and with what: both the call name and the errno
  // must survive into the logged message.
  assert.match(record.message, /kill/, `the record must name the failed call, got: ${record.message}`)
  assert.match(record.message, /EINVAL/, `the record must show the errno, got: ${record.message}`)
  assert.doesNotMatch(record.message, /<redacted>/, `nothing here is sensitive, got: ${record.message}`)
})

test('notify handler probes a worker identity once per cache window, not once per hook event', () => {
  const source = buildNotifyHandler({
    stateDir: '/home/user/.tokenboard',
    notifyScriptPath: '/repo/scripts/notify.mjs',
    nodePath: '/usr/bin/node'
  })
  const block =
    identityCacheDeclarations(source) +
    sliceHandlerSource(source, 'function probeProcessStartIdentity', 'function readLinuxProcessStartIdentity')

  // Each "event" re-evaluates the sliced helpers in a fresh context: that is
  // the real handler shape — a new process per hook event whose only
  // cross-event state is the persistent disk cache.
  const harness = baseProbeContext()
  const probe = () => JSON.parse(harness.run(block, 'JSON.stringify(probeProcessStartIdentity(4321, "windows:42"))'))

  // Two probes inside one event (trailing + dispatch-lock paths) already coalesce.
  const firstEvent = JSON.parse(
    harness.run(
      block,
      'JSON.stringify([probeProcessStartIdentity(4321, "windows:42"), probeProcessStartIdentity(4321, "windows:42")])'
    )
  )
  assert.deepEqual(firstEvent, [
    { status: 'known', value: 'windows:42' },
    { status: 'known', value: 'windows:42' }
  ])
  assert.equal(harness.identity.probes, 1, 'one probe per event, the second call must hit the cache')

  // The next hook event five seconds later (within the new window, far beyond
  // the old 1000ms TTL) must not spawn the probe again.
  harness.clock.t += 5_000
  assert.deepEqual(probe(), { status: 'known', value: 'windows:42' })
  assert.equal(
    harness.identity.probes,
    1,
    'a cross-event probe within the identity cache window must be served from the disk cache'
  )

  // The delay is bounded: past the window the probe runs again and the changed
  // identity is observed, so a stale worker is found late, never never.
  harness.identity.answer = 'windows:99'
  harness.clock.t += processIdentityCacheTtlMs
  assert.deepEqual(probe(), { status: 'known', value: 'windows:99' })
  assert.equal(harness.identity.probes, 2, 'the re-probe after the window must not be lost')
})

test('notify handler defers stale trailing discovery inside the cache window but never double-dispatches', () => {
  const source = buildNotifyHandler({
    stateDir: '/home/user/.tokenboard',
    notifyScriptPath: '/repo/scripts/notify.mjs',
    nodePath: '/usr/bin/node'
  })
  const block =
    identityCacheDeclarations(source) +
    sliceHandlerSource(source, 'function hasLiveTrailingWorker()', 'function setDispatchWorkerPid') +
    sliceHandlerSource(source, 'function probeProcessStartIdentity', 'function readLinuxProcessStartIdentity')

  let livenessCalls = 0
  const harness = baseProbeContext({
    isProcessAlive: () => {
      livenessCalls += 1
      return true
    }
  })
  harness.fs.files.set(
    '/state/trailing.lock',
    JSON.stringify({
      pid: 4321,
      startedAt: new Date(harness.clock.t).toISOString(),
      processStartIdentity: 'windows:42'
    })
  )
  const run = () => {
    const keeps = harness.run(block, 'hasLiveTrailingWorker()')
    return { keeps, probes: harness.identity.probes, livenessCalls }
  }

  // Event A: the trailing worker is alive and its identity is verified once.
  const first = run()
  assert.equal(first.keeps, true)
  assert.equal(first.probes, 1)

  // The worker dies and its pid is immediately reused. The next event inside
  // the cache window sees the cached match: the stale worker is discovered
  // LATE. That is the accepted trade — it suppresses a dispatch, and a
  // suppressed dispatch can never start a second worker next to a live one.
  harness.identity.answer = 'windows:99'
  harness.clock.t += 5_000
  const second = run()
  assert.deepEqual(
    { keeps: second.keeps, probes: second.probes },
    { keeps: true, probes: 1 },
    'within the identity cache window the gate must stay closed (skip dispatch), not re-probe'
  )

  // Past the window the gate re-opens exactly once: late discovery, not lost
  // discovery, so the queued signal is eventually dispatched.
  harness.clock.t += processIdentityCacheTtlMs
  const third = run()
  assert.deepEqual(
    { keeps: third.keeps, probes: third.probes },
    { keeps: false, probes: 2 },
    'after the cache window a reused pid must be detected as stale so exactly one dispatch can proceed'
  )
})

test('notify handler never opens the dispatch gate on a cache hit for a live worker', () => {
  const source = buildNotifyHandler({
    stateDir: '/home/user/.tokenboard',
    notifyScriptPath: '/repo/scripts/notify.mjs',
    nodePath: '/usr/bin/node'
  })
  const block =
    identityCacheDeclarations(source) +
    sliceHandlerSource(source, 'function hasLiveTrailingWorker()', 'function setDispatchWorkerPid') +
    sliceHandlerSource(source, 'function probeProcessStartIdentity', 'function readLinuxProcessStartIdentity')

  const harness = baseProbeContext({ isProcessAlive: () => true })
  harness.fs.files.set(
    '/state/trailing.lock',
    JSON.stringify({
      pid: 4321,
      startedAt: new Date(harness.clock.t).toISOString(),
      processStartIdentity: 'windows:42'
    })
  )

  // A live worker's identity never changes, so a cache hit can only ever
  // confirm it: across the whole cache window the gate stays closed and the
  // probe is paid once. This is the direction the TTL increase must preserve —
  // fewer dispatches, never a second worker beside a live one.
  for (let event = 0; event < 3; event += 1) {
    harness.clock.t += 4_000
    assert.equal(
      harness.run(block, 'hasLiveTrailingWorker()'),
      true,
      `event ${event + 1}: a live worker must never be judged stale`
    )
    assert.equal(harness.identity.probes, 1, `event ${event + 1}: the cached identity must be reused`)
  }
})

// Waiting for the file to merely exist is a TOCTOU race: the writer creates it with open()
// and only then writes, so under load a poll can observe an empty file and a single read
// returns ''. Wait for the content the caller actually asserts on.
async function waitForText(path, expected, diagnostic) {
  await waitFor(async () => {
    try {
      return (await readFile(path, 'utf8')).trim() === expected
    } catch {
      return false
    }
  }, diagnostic)
}

async function waitFor(condition, diagnostic, timeoutMs = backgroundResultTimeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, backgroundResultRetryMs))
  }
  assert.fail(`Timed out waiting for detached notify worker state${diagnostic ? `: ${await diagnostic()}` : ''}`)
}

async function assertTrailingLockAlwaysParses(lockPath) {
  // The lock is first created with a non-atomic `writeFile(..., { flag: 'wx' })`, so a reader
  // can observe the file after `open` but before the JSON payload lands. Waiting only for
  // `existsSync` therefore races the writer and `JSON.parse` throws on the empty file. Wait for
  // the first parseable record, then keep asserting every read parses: from here on the record
  // is only ever replaced by an atomic rename, so any unparseable read is a real regression.
  await waitFor(
    async () => {
      try {
        const lock = JSON.parse(await readFile(lockPath, 'utf8'))
        return Number.isSafeInteger(lock.pid) && lock.pid > 0
      } catch {
        return false
      }
    },
    () => `trailing lock at ${lockPath} never became parseable`
  )
  const deadline = Date.now() + 250
  while (Date.now() < deadline) {
    const lock = JSON.parse(await readFile(lockPath, 'utf8'))
    assert.equal(Number.isSafeInteger(lock.pid), true)
    assert.equal(lock.pid > 0, true)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

async function readDispatchDiagnostic(root) {
  const readJson = async (name) => {
    try {
      return JSON.parse(await readFile(join(root, name), 'utf8'))
    } catch {
      return null
    }
  }
  const [lock, worker, run, entries] = await Promise.all([
    readJson('notify.dispatch.lock'),
    readJson('notify.dispatch.worker'),
    readJson('last-run.json'),
    readdir(root)
  ])
  return JSON.stringify({
    lockPid: lock?.pid ?? null,
    workerPid: worker?.pid ?? null,
    tokenWorkers: entries.filter((name) => name.startsWith('notify.dispatch.worker.')),
    runStatus: run?.status ?? null,
    skippedReason: run?.coordination?.skippedReason ?? null
  })
}
