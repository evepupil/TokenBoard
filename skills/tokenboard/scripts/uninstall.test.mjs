import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uninstallClient } from './uninstall.mjs'

test('uninstalls schedule only by default', () => {
  const harness = createHarness()

  const removed = uninstallClient(harness.options)

  assert.deepEqual(removed, {
    hook: false,
    schedule: true,
    collector: false,
    config: false,
    configDir: false,
    deviceLink: false
  })
  assert.equal(harness.scheduleCalls, 1)
  assert.equal(harness.hookCalls, 0)
  assert.deepEqual(harness.removedPaths, [])
})

test('uninstalls hooks only when explicitly requested', () => {
  const harness = createHarness()

  const removed = uninstallClient({
    ...harness.options,
    argv: ['--remove-hooks']
  })

  assert.deepEqual(removed, {
    hook: true,
    schedule: true,
    collector: false,
    config: false,
    configDir: false,
    deviceLink: false
  })
  assert.equal(harness.scheduleCalls, 1)
  assert.equal(harness.hookCalls, 1)
})

test('removes collector and config only when explicitly requested', () => {
  const harness = createHarness()

  const removed = uninstallClient({
    ...harness.options,
    argv: ['--remove-collector', '--remove-config']
  })

  assert.deepEqual(removed, {
    hook: true,
    schedule: true,
    collector: true,
    config: true,
    configDir: false,
    deviceLink: false
  })
  // P2-2 order: the config file goes first, inside the credentials lock; the
  // recursive collector delete runs after release, outside it (P3-1).
  assert.deepEqual(harness.removedPaths, [
    '/home/tokenboard/.tokenboard/config.json',
    '/home/tokenboard/.tokenboard/TokenBoard'
  ])
})

test('removes hooks when deleting only the config file', () => {
  const harness = createHarness()

  const removed = uninstallClient({
    ...harness.options,
    argv: ['--remove-config']
  })

  assert.deepEqual(removed, {
    hook: true,
    schedule: true,
    collector: false,
    config: true,
    configDir: false,
    deviceLink: false
  })
  assert.equal(harness.hookCalls, 1)
  assert.deepEqual(harness.removedPaths, ['/home/tokenboard/.tokenboard/config.json'])
})

test('removes whole config directory only when explicitly requested', () => {
  const harness = createHarness()

  const removed = uninstallClient({
    ...harness.options,
    argv: ['--remove-config-dir']
  })

  assert.deepEqual(removed, {
    hook: true,
    schedule: true,
    collector: false,
    config: false,
    configDir: true,
    deviceLink: true
  })
  assert.deepEqual(harness.removedPaths, ['/home/tokenboard/.tokenboard'])
})

test('removes collector and config directory with all flag', () => {
  const harness = createHarness()

  const removed = uninstallClient({
    ...harness.options,
    argv: ['--all']
  })

  assert.deepEqual(removed, {
    hook: true,
    schedule: true,
    collector: true,
    config: false,
    configDir: true,
    deviceLink: true
  })
  assert.deepEqual(harness.removedPaths, ['/home/tokenboard/.tokenboard', '/home/tokenboard/.tokenboard/TokenBoard'])
})

// `TOKENBOARD_CONFIG_DIR` is unvalidated and the removal is recursive, so a value like
// `$HOME` or `/` used to delete that whole tree with no prompt. A TokenBoard config
// directory is always the tool's own `~/.tokenboard` (or a `.tokenboard-*` variant), never
// a home directory, a filesystem root, or another dot-directory the user happens to own.
for (const unsafe of [
  '/home/tokenboard',
  '/',
  '/tmp',
  '/home',
  'relative-config',
  '/Users/example',
  // Dot-directories the tool never created: an "any dot-directory" guard would delete these
  // recursively, taking SSH keys, cloud credentials, or the user's Claude config with them.
  '/Users/example/.ssh',
  '/Users/example/.aws',
  '/Users/example/.claude',
  '/Users/example/.config',
  '/home/tokenboard/.gnupg'
]) {
  test(`refuses to remove an unsafe config directory: ${unsafe}`, () => {
    const harness = createHarness()

    // The harness only reports its seeded paths as existing, so the unsafe directory has
    // to be seeded too — otherwise the handler skips the branch before the guard runs.
    harness.options.exists = (p) => p === unsafe || p.startsWith('/home/tokenboard/.tokenboard')

    assert.throws(
      () => uninstallClient({ ...harness.options, configDir: unsafe, argv: ['--remove-config-dir'] }),
      /Refusing to remove/
    )
    assert.deepEqual(harness.removedPaths, [])
  })
}

for (const safe of [
  '/home/tokenboard/.tokenboard',
  '/home/tokenboard/.tokenboard-work',
  // A user whose home is `/root` installs into `/root/.tokenboard`: two segments, but
  // still the tool's own directory. The old three-segment minimum refused it, so
  // `sudo` installs could not be uninstalled at all.
  '/root/.tokenboard'
]) {
  test(`still removes the tool's own config dir: ${safe}`, () => {
    const harness = createHarness()

    const removed = uninstallClient({
      ...harness.options,
      configDir: safe,
      // Removal-aware: the report is sampled after the delete.
      exists: (p) => !harness.removedPaths.includes(p) && p === safe,
      argv: ['--remove-config-dir']
    })

    assert.equal(removed.configDir, true)
    assert.deepEqual(harness.removedPaths, [safe])
  })
}

for (const flag of ['--all', '--remove-config-dir', '--remove-collector', '--remove-config', '--remove-hooks']) {
  test(`does not remove recovery state after an incomplete Antigravity uninstall with ${flag}`, () => {
    const harness = createHarness()

    assert.throws(
      () =>
        uninstallClient({
          ...harness.options,
          argv: [flag],
          uninstallHooks: () => {
            harness.recordHookCall()
            return {
              hooks: [
                {
                  source: 'antigravity-cli',
                  action: 'skip',
                  changed: false,
                  incomplete: true,
                  detail: 'Antigravity statusline not checked: Invalid Antigravity settings.json'
                }
              ]
            }
          }
        }),
      /Antigravity statusline restoration is incomplete/
    )
    assert.equal(harness.hookCalls, 1)
    // The schedule is removed even on this abort: what the throw preserves is the recovery
    // data (the collector and config directories), and stopping the scheduled syncs is
    // part of the uninstall the user asked for.
    assert.equal(harness.scheduleCalls, 1)
    assert.deepEqual(harness.removedPaths, [])
  })
}

test('leaves collector directory before removing it', () => {
  const harness = createHarness()
  let currentDirectory = '/home/tokenboard/.tokenboard/TokenBoard/skills/tokenboard'

  uninstallClient({
    ...harness.options,
    argv: ['--all'],
    cwd: () => currentDirectory,
    chdir: (path) => {
      currentDirectory = path
      harness.changedDirectories.push(path)
    }
  })

  assert.deepEqual(harness.changedDirectories, ['/home/tokenboard'])
  assert.deepEqual(harness.removedPaths, ['/home/tokenboard/.tokenboard', '/home/tokenboard/.tokenboard/TokenBoard'])
})

test('does not delete the config directory before the collector when they are the same path', () => {
  const harness = createHarness()

  const removed = uninstallClient({
    ...harness.options,
    collectorDir: '/home/tokenboard/.tokenboard',
    argv: ['--all']
  })

  assert.deepEqual(removed, {
    hook: true,
    schedule: true,
    collector: false,
    config: false,
    configDir: true,
    deviceLink: true
  })
  assert.deepEqual(harness.removedPaths, ['/home/tokenboard/.tokenboard'])
})

test('treats case-variant Windows collector and config paths as the same path', () => {
  const harness = createHarness()

  const removed = uninstallClient({
    ...harness.options,
    platform: 'win32',
    collectorDir: 'C:\\Users\\TokenBoard\\.tokenboard',
    configDir: 'c:\\users\\tokenboard\\.TOKENBOARD',
    configPath: 'c:\\users\\tokenboard\\.TOKENBOARD\\config.json',
    deviceLinkPath: 'c:\\users\\tokenboard\\.TOKENBOARD\\device-link.json',
    argv: ['--all'],
    // Removal-aware: the report is sampled after the delete, so the stub has
    // to reflect what the fake `rm` already removed.
    exists: (path) => !harness.removedPaths.includes(path) && path.toLowerCase().includes('tokenboard')
  })

  assert.equal(removed.collector, false)
  assert.equal(removed.configDir, true)
})

test('does not change directory for a Windows cwd on another drive', () => {
  const harness = createHarness()
  let chdirCalls = 0

  const removed = uninstallClient({
    ...harness.options,
    platform: 'win32',
    collectorDir: 'C:\\Users\\TokenBoard\\.tokenboard\\TokenBoard',
    configDir: 'C:\\Users\\TokenBoard\\.tokenboard',
    configPath: 'C:\\Users\\TokenBoard\\.tokenboard\\config.json',
    deviceLinkPath: 'C:\\Users\\TokenBoard\\.tokenboard\\device-link.json',
    fallbackCwd: 'Z:\\missing',
    cwd: () => 'D:\\work',
    chdir: () => {
      chdirCalls += 1
      throw new Error('fallback directory should not be used')
    },
    // Removal-aware: the report is sampled after the delete.
    exists: (path) => !harness.removedPaths.includes(path),
    argv: ['--all']
  })

  assert.equal(chdirCalls, 0)
  assert.equal(removed.collector, true)
  assert.equal(removed.configDir, true)
})

test('changes directory for a Windows cwd in a child named ..cache', () => {
  const harness = createHarness()
  let chdirCalls = 0

  uninstallClient({
    ...harness.options,
    platform: 'win32',
    collectorDir: 'C:\\work\\.tokenboard\\TokenBoard',
    configDir: 'C:\\work\\.tokenboard',
    configPath: 'C:\\work\\.tokenboard\\config.json',
    deviceLinkPath: 'C:\\work\\.tokenboard\\device-link.json',
    fallbackCwd: 'C:\\safe',
    cwd: () => 'C:\\work\\.tokenboard\\..cache',
    chdir: () => {
      chdirCalls += 1
    },
    exists: () => true,
    argv: ['--all']
  })

  assert.equal(chdirCalls, 1)
})

// `TOKENBOARD_COLLECTOR_DIR` is unvalidated and the collector checkout is removed
// recursively, so a value like `$HOME` used to delete that whole tree. The checkout has no
// fixed name — an override may point at any clone — so identity is checked by content: a
// real checkout carries package.json and skills/tokenboard, and anything else is refused.
// Validation runs before the hooks and schedule are touched, so a refusal leaves the
// machine exactly as it was.
for (const unsafe of ['/home/tokenboard', '/', '/tmp', '/home/tokenboard/.ssh', '/home/tokenboard/notes']) {
  test(`refuses to remove a collector directory without checkout markers: ${unsafe}`, () => {
    const harness = createHarness()

    assert.throws(
      () =>
        uninstallClient({
          ...harness.options,
          collectorDir: unsafe,
          argv: ['--remove-collector'],
          exists: (p) => p === unsafe || p.startsWith('/home/tokenboard/.tokenboard')
        }),
      /Refusing to remove/
    )
    assert.deepEqual(harness.removedPaths, [])
    assert.equal(harness.hookCalls, 0)
    assert.equal(harness.scheduleCalls, 0)
  })
}

test('refuses a home directory even when it carries checkout markers', () => {
  const harness = createHarness()

  assert.throws(
    () =>
      uninstallClient({
        ...harness.options,
        collectorDir: '/home/tokenboard',
        argv: ['--remove-collector'],
        exists: () => true
      }),
    /Refusing to remove/
  )
  assert.deepEqual(harness.removedPaths, [])
  assert.equal(harness.hookCalls, 0)
  assert.equal(harness.scheduleCalls, 0)
})

// The collector is removed before the config directory in the `--all` flow. Validating both
// targets up front is what keeps a refused config directory from leaving the machine with
// the collector already gone — and, since the guards run before any teardown, with the
// hooks or schedule already removed either.
test('validates the config directory before removing the collector', () => {
  const harness = createHarness()

  assert.throws(
    () =>
      uninstallClient({
        ...harness.options,
        configDir: '/home/tokenboard/.ssh',
        argv: ['--all'],
        exists: (p) => p === '/home/tokenboard/.ssh' || p.startsWith('/home/tokenboard/.tokenboard')
      }),
    /Refusing to remove/
  )
  assert.deepEqual(harness.removedPaths, [])
  assert.equal(harness.hookCalls, 0)
  assert.equal(harness.scheduleCalls, 0)
})

// `--remove-config` deletes the single config file without the directory guard the
// recursive delete has. The file only ever lives inside the tool's own config directory,
// so a stray `TOKENBOARD_CONFIG_DIR` must not turn this into "delete some other
// directory's config.json".
test('refuses to remove the config file from a directory that is not a TokenBoard directory', () => {
  const harness = createHarness()

  assert.throws(
    () =>
      uninstallClient({
        ...harness.options,
        configDir: '/home/tokenboard/.ssh',
        configPath: '/home/tokenboard/.ssh/config.json',
        argv: ['--remove-config'],
        exists: (p) => p === '/home/tokenboard/.ssh/config.json' || p.startsWith('/home/tokenboard/.tokenboard')
      }),
    /Refusing to remove/
  )
  assert.deepEqual(harness.removedPaths, [])
  assert.equal(harness.hookCalls, 0)
  assert.equal(harness.scheduleCalls, 0)
})

function createHarness() {
  const existingPaths = new Set([
    '/home/tokenboard/.tokenboard',
    '/home/tokenboard/.tokenboard/TokenBoard',
    '/home/tokenboard/.tokenboard/TokenBoard/package.json',
    '/home/tokenboard/.tokenboard/TokenBoard/skills/tokenboard',
    '/home/tokenboard/.tokenboard/config.json',
    '/home/tokenboard/.tokenboard/device-link.json'
  ])
  const removedPaths = []
  const changedDirectories = []
  const calls = {
    hook: 0,
    schedule: 0
  }
  return {
    get hookCalls() {
      return calls.hook
    },
    get scheduleCalls() {
      return calls.schedule
    },
    removedPaths,
    changedDirectories,
    existingPaths,
    recordHookCall() {
      calls.hook += 1
    },
    options: {
      collectorDir: '/home/tokenboard/.tokenboard/TokenBoard',
      configDir: '/home/tokenboard/.tokenboard',
      configPath: '/home/tokenboard/.tokenboard/config.json',
      deviceLinkPath: '/home/tokenboard/.tokenboard/device-link.json',
      fallbackCwd: '/home/tokenboard',
      homeDir: '/home/tokenboard',
      // The seeded paths above are POSIX, so the guard must resolve them with the
      // POSIX path API regardless of the host. The Windows-specific tests pass
      // `platform: 'win32'` alongside Windows-style paths of their own.
      platform: 'linux',
      log: () => {},
      exists: (path) => existingPaths.has(path),
      // Fixture premise, same channel as `exists`: these are the tool's own
      // PLAIN directories, never symlinks. Without the injection the P2-4
      // guard would lstat these virtual paths on the real host and CI
      // (`/root/.tokenboard`, 0700, non-root runner) died with EACCES.
      // The permission-denied refusal has its own case.
      lstat: () => ({ isSymbolicLink: () => false }),
      // A real `rmSync(dir, { recursive: true })` takes the whole subtree with
      // it, and the uninstall report is now sampled from the post-delete state,
      // so the fake has to model the recursion it replaces.
      rm: (path) => {
        removedPaths.push(path)
        for (const tracked of [...existingPaths]) {
          if (tracked === path || tracked.startsWith(`${path}/`)) existingPaths.delete(tracked)
        }
      },
      // The unit tests run on virtual paths that do not exist on disk, so the
      // credentials lock arrives as an injected passthrough. The two
      // K1a-1 tests that exercise real serialization either spawn child
      // processes against a temp directory (default lock) or inject a
      // resurrecting fake rm.
      withCredentialsLock: (_root, callback) => callback(),
      uninstallSchedule: () => {
        calls.schedule += 1
      },
      uninstallHooks: () => {
        calls.hook += 1
      }
    }
  }
}

// K1a-1: `--remove-config` deleted the config file without ever taking the
// credentials lock. A writer already inside `withCredentialsLock` (the same
// lock every credential write takes, `config.mjs` `updateConfig`) continues
// into `writeConfig` after the delete lands: `mkdirSync(recursive)` + tmp +
// rename recreates config.json with the old uploadToken inside the supposedly
// uninstalled directory, while `removed.*` — sampled before the delete —
// still claims success. Uninstall must serialize with those writers.
test('uninstall blocks while a lock-holding writer is in flight and still removes the resurrected config', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'tokenboard-uninstall-lock-'))
  const configDir = join(parent, '.tokenboard')
  mkdirSync(configDir)
  const configPath = join(configDir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ uploadToken: 'token-before-uninstall' }))
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        "import { existsSync, writeFileSync } from 'node:fs'",
        "import { join } from 'node:path'",
        "import { withCredentialsLock } from './credentials-lock.mjs'",
        "import { writeConfig } from './config.mjs'",
        'const dir = process.env.TOKENBOARD_CONFIG_DIR',
        'const sleepState = new Int32Array(new SharedArrayBuffer(4))',
        'withCredentialsLock(dir, () => {',
        "  writeFileSync(join(dir, 'writer-holding'), '1')",
        '  const until = Date.now() + Number(process.env.TOKENBOARD_WRITER_HOLD_MS)',
        '  while (Date.now() < until) Atomics.wait(sleepState, 0, 0, 25)',
        '  writeConfig(JSON.parse(process.env.TOKENBOARD_WRITER_CONFIG))',
        '})'
      ].join('\n')
    ],
    {
      cwd: new URL('.', import.meta.url),
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: configDir,
        TOKENBOARD_WRITER_HOLD_MS: '800',
        TOKENBOARD_WRITER_CONFIG: JSON.stringify({ uploadToken: 'token-before-uninstall' })
      },
      stdio: ['ignore', 'ignore', 'pipe']
    }
  )
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // already gone
      }
      resolve('hung: the writer child did not exit within 30s')
    }, 30000)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve(status === 0 ? null : `exit ${status}: ${stderr}`)
    })
  })
  try {
    const held = join(configDir, 'writer-holding')
    const deadline = Date.now() + 5000
    while (!existsSync(held)) {
      if (Date.now() > deadline) assert.fail(`the lock-holding writer never started: ${stderr}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    const removed = uninstallClient({
      configDir,
      configPath,
      deviceLinkPath: join(configDir, 'device-link.json'),
      argv: ['--remove-config'],
      // Hooks and schedule are the OS-facing half of the uninstall; this test
      // is only about the credentials-directory interplay.
      uninstallHooks: () => ({ hooks: [] }),
      uninstallSchedule: () => {}
    })
    const writerFailure = await exited
    assert.equal(writerFailure, null, `the lock-holding writer child failed: ${writerFailure ?? ''}`)

    // The old implementation deleted while the writer held the lock; the
    // writer's writeConfig then recreated the file behind the report.
    assert.equal(
      existsSync(configPath),
      false,
      'config.json must not exist after uninstall returns, even when a credential writer held the lock through it'
    )
    assert.equal(removed.config, true)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('the uninstall report is sampled after the delete, not before it', () => {
  const harness = createHarness()
  // A writer that recreates `device-link.json` the moment the directory
  // removal lands must flip the report: the fields describe the final state.
  let wroteBack = false
  const resurrectingRm = (path, options) => {
    harness.options.rm(path, options)
    if (path === '/home/tokenboard/.tokenboard' && !wroteBack) {
      wroteBack = true
      harness.existingPaths.add('/home/tokenboard/.tokenboard/device-link.json')
    }
  }

  const removed = uninstallClient({
    ...harness.options,
    rm: resurrectingRm,
    argv: ['--remove-config-dir']
  })

  assert.equal(removed.configDir, true, 'the directory itself is gone, and the report may say so')
  assert.equal(
    removed.deviceLink,
    false,
    'the device link exists again after the delete; the report may not claim it is gone'
  )
})

// P2-2: the lock was acquired only AFTER the hooks and the schedule had been
// torn down, so a busy credentials lock (a sync mid-run) exited the uninstall
// 1 with the hooks and schedule already gone and every file still in place —
// the half-uninstalled machine the header comment says the guard ordering
// exists to prevent. Fail-fast means the lock attempt precedes all teardown.
test('uninstall withholds every teardown when the credentials lock cannot be acquired', () => {
  const harness = createHarness()

  assert.throws(
    () =>
      uninstallClient({
        ...harness.options,
        argv: ['--all'],
        withCredentialsLock: () => {
          throw new Error('Timed out waiting for TokenBoard credentials lock')
        }
      }),
    /Timed out waiting for TokenBoard credentials lock/
  )
  assert.equal(harness.hookCalls, 0, 'a lock timeout must not have uninstalled the hooks')
  assert.equal(harness.scheduleCalls, 0, 'a lock timeout must not have uninstalled the schedule')
  assert.deepEqual(harness.removedPaths, [], 'a lock timeout must not have removed a single path')
})

// P3-1: the collector checkout delete (thousands of files, AV-scanning on
// Windows) ran inside the credentials lock, where it can starve a credential
// writer past its 6s budget. It must run outside the locked section — and,
// per the Antigravity-incomplete invariant, still only after the hook-restore
// check passed.
test('the collector checkout is deleted outside the credentials lock', () => {
  const harness = createHarness()
  const sequence = []

  uninstallClient({
    ...harness.options,
    argv: ['--all'],
    rm: (path, options) => {
      sequence.push(`rm:${path}`)
      harness.options.rm(path, options)
    },
    withCredentialsLock: (_root, callback) => {
      sequence.push('lock')
      callback()
      return 'released'
    }
  })

  assert.deepEqual(sequence, ['lock', 'rm:/home/tokenboard/.tokenboard', 'rm:/home/tokenboard/.tokenboard/TokenBoard'])
})

// P2-4: a symlinked config directory made `existsSync` report everything
// "present", `rmSync(link, {recursive})` unlink only the link, and the
// post-delete sample then confirmed the LINK's disappearance — so the report
// claimed `configDir:true / deviceLink:true` while config.json and
// device-link.json survived in the target. Worse, this wave's lock call
// writes `device-link.json.lock` through the link into that target (against
// the client-binary invariant "no lock file may be written through the
// link"). An lstat check in the guard phase refuses before hooks, schedule,
// or the lock ever run.
test('refuses to uninstall a symlinked config directory before any teardown', async (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'tokenboard-uninstall-symlink-'))
  const target = join(parent, 'linked-target')
  mkdirSync(target)
  writeFileSync(join(target, 'config.json'), JSON.stringify({ uploadToken: 'token-through-link' }))
  writeFileSync(join(target, 'device-link.json'), JSON.stringify({ version: 2, servers: {} }))
  const link = join(parent, '.tokenboard')
  try {
    symlinkSync(target, link)
  } catch {
    t.skip('this host refuses symlink creation (Windows without privilege)')
    rmSync(parent, { recursive: true, force: true })
    return
  }
  let hookCalls = 0
  let scheduleCalls = 0
  try {
    assert.throws(
      () =>
        uninstallClient({
          configDir: link,
          configPath: join(link, 'config.json'),
          deviceLinkPath: join(link, 'device-link.json'),
          collectorDir: join(link, 'TokenBoard'),
          fallbackCwd: parent,
          homeDir: parent,
          argv: ['--remove-config-dir'],
          log: () => {},
          uninstallHooks: () => {
            hookCalls += 1
            return { hooks: [] }
          },
          uninstallSchedule: () => {
            scheduleCalls += 1
          }
        }),
      /symbolic link/
    )
    assert.equal(hookCalls, 0, 'the refusal must precede hook teardown')
    assert.equal(scheduleCalls, 0, 'the refusal must precede schedule teardown')
    assert.equal(existsSync(join(target, 'config.json')), true, 'the refusal must not have touched the target')
    assert.ok(
      !readdirSync(target).includes('device-link.json.lock'),
      'uninstall may not write a credentials lock through the link'
    )
    assert.equal(existsSync(link), true, 'the refusal must not even unlink the link')
  } finally {
    rmSync(target, { recursive: true, force: true })
    rmSync(parent, { recursive: true, force: true })
  }
})

// CI counterpart of the `/root/.tokenboard` fixture failure: when lstat
// itself is denied (EACCES/EPERM — the CI user cannot traverse /root, mode
// 0700), the guard must REFUSE with a locatable message, not silently pass
// (silence would make the symlink check optional) and not raw-propagate a
// syscall stack that doesn't say what to do. The `/root` unit case now
// injects `lstat` to express its fixture premise ("this is the tool's own
// plain directory"); the real EACCES shape is this test's contract.
test('refuses a config directory whose lstat is permission-denied, naming the cause', () => {
  for (const code of ['EACCES', 'EPERM']) {
    const harness = createHarness()
    let hookCalls = 0
    let scheduleCalls = 0
    assert.throws(
      () =>
        uninstallClient({
          ...harness.options,
          lstat: () => {
            const error = new Error(`${code}: permission denied, lstat '/home/tokenboard/.tokenboard'`)
            error.code = code
            throw error
          },
          argv: ['--remove-config-dir'],
          uninstallHooks: () => {
            hookCalls += 1
            return { hooks: [] }
          },
          uninstallSchedule: () => {
            scheduleCalls += 1
          }
        }),
      (error) => {
        assert.match(error.message, new RegExp(`cannot verify .* symbolic link \\(lstat answered ${code}\\)`))
        assert.ok(!error.message.includes('at Object'), 'the refusal should be a plain diagnosis, not a raw stack')
        return true
      },
      `lstat ${code} must be refused with the cause named`
    )
    assert.equal(hookCalls, 0, 'an unverifiable config directory must not have torn down hooks')
    assert.equal(scheduleCalls, 0, 'an unverifiable config directory must not have torn down the schedule')
    assert.deepEqual(harness.removedPaths, [], 'an unverifiable config directory must not have removed anything')
  }
})
