import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { buildNotifyHandler, notifyHandlerErrorLogMaxBytes } from './hooks.mjs'
import { currentProcessStartIdentity } from './process-liveness.mjs'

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
