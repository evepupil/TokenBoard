import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { migrateToBinaryClient } from './upgrade.mjs'
import { defaultReleaseRepo } from './client-binary.mjs'

// What remains of upgrade.mjs is `--to-binary`: the checkout upgrade and the
// GA auto-migration retired with the TypeScript collector (issue #59, v0.7.0),
// and the step machinery that ran them retired in v0.7.1 with the git install
// path. The tests kept here cover migrateToBinaryClient itself and its CLI.

// The migration's plumbing steps (launcher, notify handler, schedule) are
// injected as no-ops wherever a test does not observe them: the production
// defaults would touch the real home directory of whoever runs the suite.
const inertPlumbing = {
  launcherInstaller: () => {},
  refreshNotifyHandler: () => {},
  migrateSchedule: () => {},
  homeDir: '/home/u',
  platform: 'linux',
  exists: () => false,
  spawn: () => ({ status: 0 })
}

test('migrateToBinaryClient moves the installed schedule and notify handler off the checkout', async () => {
  // The checkout upgrade used to end by migrating the schedule onto the
  // launcher and refreshing the notify handler; it retired in v0.7.0, so
  // --to-binary carries those steps. Both are best-effort: the migration has
  // already succeeded when they run, and a scheduler hiccup must be a log
  // line, not an error.
  const calls = []
  await migrateToBinaryClient({
    ...inertPlumbing,
    configDirectory: '/config',
    env: { TOKENBOARD_CONFIG_DIR: '/config' },
    saved: {},
    install: async () => ({ version: '0.7.0' }),
    mergeConfigFile: () => ({ clientType: 'binary' }),
    readSavedConfig: () => ({}),
    log: () => {},
    launcherInstaller: (options) => calls.push(['launcher', options]),
    refreshNotifyHandler: (options) => calls.push(['notify', options]),
    migrateSchedule: (options) => calls.push(['schedule', options]),
    homeDir: '/home/u',
    platform: 'linux',
    exists: () => true,
    spawn: () => ({ status: 0 })
  })

  const kinds = calls.map(([kind]) => kind)
  assert.deepEqual(kinds, ['launcher', 'notify', 'schedule'])
  const [launcherOptions, notifyOptions, schedule] = calls.map(([, options]) => options)
  // The launcher vendors its copies from the scripts directory of this skill
  // tree; pointing it at the skill root instead would install nothing usable.
  assert.equal(launcherOptions.configDir, '/config')
  assert.ok(launcherOptions.sourceDir.endsWith(join('skills', 'tokenboard', 'scripts')))
  assert.equal(launcherOptions.platform, 'linux')
  assert.equal(notifyOptions.configDirectory, '/config')
  assert.equal(notifyOptions.platform, 'linux')
  assert.equal(schedule.configDir, '/config')
  assert.equal(schedule.launcherPath, join('/config', 'bin', 'tokenboard-launcher.mjs'))
  assert.equal(schedule.platform, 'linux')
  assert.ok(schedule.skillDir.endsWith(join('skills', 'tokenboard')))
})

// codex review round 2 (P1): a schedule entry that still runs `node …/sync.mjs`
// keeps working; pointing it at a launcher that failed to install breaks every
// scheduled tick. The entry may only move once the launcher is verifiably
// there — the retired checkout upgrade aborted before this step on a failed
// refresh, and catching the error must not silently drop that ordering.

// codex review round 2 (P1): a schedule entry that still runs `node …/sync.mjs`
// keeps working; pointing it at a launcher that failed to install breaks every
// scheduled tick. The entry may only move once the launcher is verifiably
// there — the retired checkout upgrade aborted before this step on a failed
// refresh, and catching the error must not silently drop that ordering.
test('a failed launcher install leaves the installed schedule untouched', async () => {
  const calls = []
  const logs = []
  await migrateToBinaryClient({
    ...inertPlumbing,
    configDirectory: '/config',
    env: {},
    saved: {},
    install: async () => ({ version: '0.7.0' }),
    mergeConfigFile: () => ({ clientType: 'binary' }),
    readSavedConfig: () => ({}),
    log: (line) => logs.push(line),
    launcherInstaller: () => {
      throw new Error('launcher path occupied')
    },
    refreshNotifyHandler: () => {},
    migrateSchedule: (options) => calls.push(options),
    homeDir: '/home/u',
    platform: 'linux',
    exists: () => true,
    spawn: () => ({ status: 0 })
  })

  assert.deepEqual(calls, [])
  assert.equal(
    logs.some((line) => line.includes('schedule') && line.includes('launcher')),
    true
  )
})

test('a launcher that reports success but is absent still blocks the schedule move', async () => {
  const calls = []
  await migrateToBinaryClient({
    ...inertPlumbing,
    configDirectory: '/config',
    env: {},
    saved: {},
    install: async () => ({ version: '0.7.0' }),
    mergeConfigFile: () => ({ clientType: 'binary' }),
    readSavedConfig: () => ({}),
    log: () => {},
    launcherInstaller: () => {},
    refreshNotifyHandler: () => {},
    migrateSchedule: (options) => calls.push(options),
    homeDir: '/home/u',
    platform: 'linux',
    exists: (path) => !path.endsWith('tokenboard-launcher.mjs'),
    spawn: () => ({ status: 0 })
  })

  assert.deepEqual(calls, [])
})

test('migrateToBinaryClient survives a failing schedule migration with a log line', async () => {
  const logs = []
  const result = await migrateToBinaryClient({
    ...inertPlumbing,
    configDirectory: '/config',
    env: {},
    saved: {},
    install: async () => ({ version: '0.7.0' }),
    mergeConfigFile: () => ({ clientType: 'binary' }),
    readSavedConfig: () => ({}),
    log: (line) => logs.push(line),
    launcherInstaller: () => {},
    refreshNotifyHandler: () => {},
    migrateSchedule: () => {
      throw new Error('launchctl exploded')
    },
    homeDir: '/home/u',
    platform: 'linux',
    exists: () => true,
    spawn: () => ({ status: 0 })
  })

  assert.equal(result.clientType, 'binary')
  assert.equal(
    logs.some((line) => line.includes('schedule') && line.includes('launchctl exploded')),
    true
  )
})

test('migrateToBinaryClient installs the release and flips clientType without touching the checkout', async () => {
  const merged = []
  const installed = []
  const result = await migrateToBinaryClient({
    ...inertPlumbing,
    flags: {},
    env: {},
    configDirectory: '/home/user/.tokenboard',
    readSavedConfig: () => ({}),
    install: async (options) => {
      installed.push(options)
      return { version: '1.2.3', path: '/home/user/.tokenboard/bin/tokenboard', tag: 'v1.2.3' }
    },
    mergeConfigFile: (patch) => {
      merged.push(patch)
      return { ...patch }
    },
    log: () => {}
  })

  assert.deepEqual(installed, [
    {
      repo: defaultReleaseRepo,
      tag: undefined,
      baseUrl: undefined,
      configDir: '/home/user/.tokenboard',
      log: installed[0].log
    }
  ])
  // Only the switch is recorded: the install path is derived from the config
  // directory, so a config copied to another machine cannot point at this one.
  assert.deepEqual(merged, [{ clientType: 'binary' }])
  assert.equal(result.clientType, 'binary')
  assert.equal(result.installed.version, '1.2.3')
})

test('migrateToBinaryClient honors an explicit release repo, tag and base URL', async () => {
  const installed = []
  await migrateToBinaryClient({
    ...inertPlumbing,
    flags: {
      'release-tag': 'v9.9.9',
      'release-repo': 'other/TokenBoard',
      'release-base-url': 'https://github.example'
    },
    env: {},
    configDirectory: '/home/user/.tokenboard',
    readSavedConfig: () => ({}),
    install: async (options) => {
      installed.push(options)
      return { version: '9.9.9', path: '/x/tokenboard', tag: 'v9.9.9' }
    },
    mergeConfigFile: (patch) => ({ ...patch }),
    log: () => {}
  })

  assert.equal(installed[0].repo, 'other/TokenBoard')
  assert.equal(installed[0].tag, 'v9.9.9')
  assert.equal(installed[0].baseUrl, 'https://github.example')
})

// The install-time release source has to outlive the install: every later
// automatic `self-update` resolves the feed on its own, and without this the
// machine quietly starts updating from the default repository instead of the
// one it was installed from.

// The install-time release source has to outlive the install: every later
// automatic `self-update` resolves the feed on its own, and without this the
// machine quietly starts updating from the default repository instead of the
// one it was installed from.
test('migrateToBinaryClient records a non-default release source', async () => {
  const merged = []
  await migrateToBinaryClient({
    ...inertPlumbing,
    flags: { 'release-repo': 'other/TokenBoard', 'release-base-url': 'https://github.example' },
    env: {},
    configDirectory: '/home/user/.tokenboard',
    readSavedConfig: () => ({}),
    install: async () => ({ version: '9.9.9', path: '/x/tokenboard', tag: 'v9.9.9' }),
    mergeConfigFile: (patch) => {
      merged.push(patch)
      return { ...patch }
    },
    log: () => {}
  })

  assert.deepEqual(merged, [
    { clientType: 'binary', releaseRepo: 'other/TokenBoard', releaseBaseUrl: 'https://github.example' }
  ])
})

// The escape hatch for a machine stuck on a retired feed: passing the default
// repository explicitly must clear the recorded override, or the next
// self-update keeps following the old feed and refuses to move.

// The escape hatch for a machine stuck on a retired feed: passing the default
// repository explicitly must clear the recorded override, or the next
// self-update keeps following the old feed and refuses to move.
test('migrateToBinaryClient clears a recorded feed when the default is passed explicitly', async () => {
  const merged = []
  const installed = []
  await migrateToBinaryClient({
    ...inertPlumbing,
    flags: { 'release-repo': defaultReleaseRepo, 'release-base-url': '' },
    env: {},
    configDirectory: '/home/user/.tokenboard',
    saved: { releaseRepo: 'MisonL/TokenBoard', releaseBaseUrl: 'https://mirror.example' },
    install: async (options) => {
      installed.push(options)
      return { version: '0.3.0', path: '/x/tokenboard', tag: 'v0.3.0' }
    },
    mergeConfigFile: (patch) => {
      merged.push(patch)
      return { ...patch }
    },
    log: () => {}
  })

  assert.equal(installed[0].repo, defaultReleaseRepo)
  assert.equal(installed[0].baseUrl, undefined)
  assert.deepEqual(merged, [{ clientType: 'binary', releaseRepo: null, releaseBaseUrl: null }])
})

// With no feed flags the recorded feed is reused, the same rule
// install-collector follows; otherwise a mirror-backed machine would silently
// move onto the public feed.

// With no feed flags the recorded feed is reused, the same rule
// install-collector follows; otherwise a mirror-backed machine would silently
// move onto the public feed.
test('migrateToBinaryClient reuses the recorded feed when no flags are given', async () => {
  const merged = []
  const installed = []
  await migrateToBinaryClient({
    ...inertPlumbing,
    flags: {},
    env: {},
    configDirectory: '/home/user/.tokenboard',
    saved: { releaseRepo: 'MisonL/TokenBoard', releaseBaseUrl: 'https://mirror.example' },
    install: async (options) => {
      installed.push(options)
      return { version: '0.2.0', path: '/x/tokenboard', tag: 'v0.2.0' }
    },
    mergeConfigFile: (patch) => {
      merged.push(patch)
      return { ...patch }
    },
    log: () => {}
  })

  assert.equal(installed[0].repo, 'MisonL/TokenBoard')
  assert.equal(installed[0].baseUrl, 'https://mirror.example')
  assert.deepEqual(merged, [
    { clientType: 'binary', releaseRepo: 'MisonL/TokenBoard', releaseBaseUrl: 'https://mirror.example' }
  ])
})

// A tag pins one install; pinning it into the config would freeze the client
// on that version forever, since self-update reads the same field.

// A tag pins one install; pinning it into the config would freeze the client
// on that version forever, since self-update reads the same field.
test('migrateToBinaryClient never records the pinned tag', async () => {
  const merged = []
  await migrateToBinaryClient({
    ...inertPlumbing,
    flags: { 'release-tag': 'v9.9.9' },
    env: {},
    configDirectory: '/home/user/.tokenboard',
    readSavedConfig: () => ({}),
    install: async () => ({ version: '9.9.9', path: '/x/tokenboard', tag: 'v9.9.9' }),
    mergeConfigFile: (patch) => {
      merged.push(patch)
      return { ...patch }
    },
    log: () => {}
  })

  assert.deepEqual(merged, [{ clientType: 'binary' }])
})

test('migrateToBinaryClient leaves clientType alone when the install fails', async () => {
  const merged = []
  await assert.rejects(
    () =>
      migrateToBinaryClient({
        ...inertPlumbing,
        flags: {},
        env: {},
        configDirectory: '/home/user/.tokenboard',
        readSavedConfig: () => ({}),
        install: async () => {
          throw new Error('checksum mismatch for tokenboard_darwin_arm64.tar.gz')
        },
        mergeConfigFile: (patch) => {
          merged.push(patch)
          return patch
        },
        log: () => {}
      }),
    /checksum mismatch/
  )
  // A failed install must not flip the config: the machine would then spawn a
  // binary that does not exist and every sync would fail.
  assert.deepEqual(merged, [])
})

test('migrateToBinaryClient rejects a bare --release-tag', async () => {
  await assert.rejects(
    () =>
      migrateToBinaryClient({
        ...inertPlumbing,
        flags: { 'release-tag': true },
        env: {},
        configDirectory: '/home/user/.tokenboard',
        readSavedConfig: () => ({}),
        install: async () => ({ version: '1.2.3', path: '/x/tokenboard', tag: 'v1.2.3' }),
        mergeConfigFile: (patch) => ({ ...patch }),
        log: () => {}
      }),
    /--release-tag requires a value/
  )
})

test('migrateToBinaryClient surfaces a malformed saved config instead of using default feeds', async () => {
  // The recorded feed must outlive the switch, so an unreadable config is an
  // error — silently falling back to the default repository would retarget
  // every later self-update. (A merely absent config is not an error; that is
  // readSavedReleaseConfig's job and is covered by the default-feed cases.)
  await assert.rejects(
    () =>
      migrateToBinaryClient({
        ...inertPlumbing,
        flags: {},
        env: {},
        configDirectory: '/home/user/.tokenboard',
        readSavedConfig: () => {
          throw new Error('Unreadable TokenBoard config')
        },
        install: async () => {
          throw new Error('must not resolve a feed before the saved config is read')
        },
        mergeConfigFile: (patch) => ({ ...patch }),
        log: () => {}
      }),
    /Unreadable TokenBoard config/
  )
})

// upgrade.mjs without --to-binary used to run the checkout upgrade; since
// v0.7.0 it must print the replacement guidance and exit nonzero instead of
// silently doing nothing (or anything).

// upgrade.mjs without --to-binary used to run the checkout upgrade; since
// v0.7.0 it must print the replacement guidance and exit nonzero instead of
// silently doing nothing (or anything).
test('the upgrade CLI without --to-binary refuses with the retirement guidance', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./upgrade.mjs', import.meta.url))], {
    encoding: 'utf8',
    timeout: 30_000
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /retired in v0\.7\.0/)
  assert.match(result.stderr, /upgrade\.mjs --to-binary/)
})

// The stored-feed reader is what decides an unflagged --to-binary: a missing
// config means "defaults", a malformed one surfaces instead of silently
// installing from the default feed. Both halves are exercised here through the
// real reader (the other migrateToBinaryClient tests inject readSavedConfig,
// which covers the consumer, not the mapping).

// upgrade.mjs without --to-binary used to run the checkout upgrade; since
// v0.7.0 it must print the replacement guidance and exit nonzero instead of
// silently doing nothing (or anything).
test('the upgrade CLI without --to-binary refuses with the retirement guidance', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./upgrade.mjs', import.meta.url))], {
    encoding: 'utf8',
    timeout: 30_000
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /retired in v0\.7\.0/)
  assert.match(result.stderr, /upgrade\.mjs --to-binary/)
})

// The stored-feed reader is what decides an unflagged --to-binary: a missing
// config means "defaults", a malformed one surfaces instead of silently
// installing from the default feed. Both halves are exercised here through the
// real reader (the other migrateToBinaryClient tests inject readSavedConfig,
// which covers the consumer, not the mapping).
test('the stored-feed reader treats a missing config as empty and surfaces a malformed one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-feed-'))
  const previous = process.env.TOKENBOARD_CONFIG_DIR
  process.env.TOKENBOARD_CONFIG_DIR = dir
  try {
    const installs = []
    const result = await migrateToBinaryClient({
      ...inertPlumbing,
      configDirectory: dir,
      env: {},
      install: async (options) => {
        installs.push(options)
        return { version: '0.7.0' }
      },
      mergeConfigFile: (patch) => ({ ...patch }),
      log: () => {}
    })
    assert.equal(result.clientType, 'binary')
    assert.equal(installs.length, 1)
    assert.equal(installs[0].repo, defaultReleaseRepo)
    assert.equal(installs[0].tag, undefined)
    assert.equal(installs[0].baseUrl, undefined)
    assert.equal(installs[0].configDir, dir)

    writeFileSync(join(dir, 'config.json'), '{bad')
    await assert.rejects(
      migrateToBinaryClient({
        ...inertPlumbing,
        configDirectory: dir,
        env: {},
        install: async () => ({ version: '0.7.0' }),
        mergeConfigFile: (patch) => ({ ...patch }),
        log: () => {}
      }),
      /config is not valid JSON/
    )
    assert.equal(installs.length, 1, 'the malformed config must fail before any install')
  } finally {
    if (previous === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

// movePath backs the 'replace' step restored above: a cross-device rename
// falls back to copy+remove, and a failure during the remove must leave
// neither a half-moved destination nor a deleted source.
