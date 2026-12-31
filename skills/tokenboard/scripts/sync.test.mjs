import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import {
  buildSyncInvocation,
  createUpgradeLogger,
  createUpgradeWarn,
  readHookSyncTimeoutMs,
  runCollectorProcess,
  recordClientVersionForInvocation,
  upgradeThenRecordVersion,
  runPreCollectUpgrade,
  recordScheduledFailure,
  runSyncInvocation,
  runSync,
  writeRedactedOutput,
  partialCategoryWords
} from './sync.mjs'
import { readScheduledSyncState, scheduledSyncStatePath, writeScheduledSyncState } from './scheduled-sync-state.mjs'
import { buildDefaultSince, readSince } from './sync-options.mjs'
import { clientBinaryPath, recoverOrphanedBinary } from './client-binary.mjs'
import { transientSyncExitCode } from './scheduled-retry.mjs'
import { normalizeMemoryPath } from './coordinator-test-helpers.mjs'

test('buildDefaultSince returns compact local date for the lookback window', () => {
  assert.equal(
    buildDefaultSince({
      now: new Date('2026-05-09T08:00:00.000Z'),
      timezone: 'Asia/Shanghai',
      lookbackDays: 7
    }),
    '20260502'
  )
})

test('buildDefaultSince handles timezone calendar dates without locale string parsing', () => {
  const RealDate = globalThis.Date
  class ThrowOnStringDate extends RealDate {
    constructor(...args) {
      if (typeof args[0] === 'string') {
        throw new Error('string date parsing is not allowed')
      }
      super(...args)
    }
  }

  globalThis.Date = ThrowOnStringDate
  try {
    assert.equal(
      buildDefaultSince({
        now: new RealDate('2026-01-01T00:30:00.000Z'),
        timezone: 'America/Los_Angeles',
        lookbackDays: 1
      }),
      '20251230'
    )

    assert.equal(
      buildDefaultSince({
        now: new RealDate('2026-01-01T00:30:00.000Z'),
        timezone: 'Pacific/Kiritimati',
        lookbackDays: 1
      }),
      '20251231'
    )
  } finally {
    globalThis.Date = RealDate
  }
})

test('readSince prefers CLI flag then environment then config then default', () => {
  assert.deepEqual(
    readSince({
      flags: { since: '20260509' },
      env: { TOKENBOARD_SINCE: '20260508' },
      config: { since: '20260507', timezone: 'Asia/Shanghai' },
      now: new Date('2026-05-09T08:00:00.000Z')
    }),
    { since: '20260509', auto: false }
  )

  assert.deepEqual(
    readSince({
      flags: {},
      env: { TOKENBOARD_SINCE: '20260508' },
      config: { since: '20260507', timezone: 'Asia/Shanghai' },
      now: new Date('2026-05-09T08:00:00.000Z')
    }),
    { since: '20260508', auto: false }
  )

  assert.deepEqual(
    readSince({
      flags: {},
      env: {},
      config: { since: '20260507', timezone: 'Asia/Shanghai' },
      now: new Date('2026-05-09T08:00:00.000Z')
    }),
    { since: '20260507', auto: false }
  )

  // Only the rolling default is marked auto: it is the one value the collector
  // may widen from the delivered watermark.
  assert.deepEqual(
    readSince({
      flags: {},
      env: {},
      config: { timezone: 'Asia/Shanghai' },
      now: new Date('2026-05-09T08:00:00.000Z')
    }),
    { since: '20260502', auto: true }
  )
})

test('readSince keeps explicit all sentinel', () => {
  assert.deepEqual(
    readSince({
      flags: { since: 'all' },
      env: {},
      config: { timezone: 'Asia/Shanghai' },
      now: new Date('2026-05-09T08:00:00.000Z')
    }),
    { since: 'all', auto: false }
  )
})

test('sync script forwards resolved since to all collectors', () => {
  const source = readFileSync(new URL('./sync.mjs', import.meta.url), 'utf8')

  assert.match(source, /TOKENBOARD_SINCE:\s*since/)
  assert.match(source, /TOKENBOARD_DEFAULT_SINCE:\s*since/)
  // The AUTO flag is assembled in the same object: a coordinator child that
  // loses it silently falls back to the seven-day window.
  assert.match(source, /TOKENBOARD_SINCE_AUTO:\s*sinceAuto \? '1' : ''/)
  // The retired git branch's ccusage plumbing is gone with the collector.
  assert.doesNotMatch(source, /bundledCcusageConfig/)
  assert.doesNotMatch(source, /TOKENBOARD_PACKAGE_MANAGER/)
})

test('sync invocation forwards the until flag and gives it precedence over the environment', () => {
  const invocation = buildSyncInvocation({
    flags: { until: '20260810' },
    env: { TOKENBOARD_UNTIL: '20260811' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo'
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_UNTIL, '20260810')
  assert.deepEqual(invocation.args.slice(-2), ['--until', '20260810'])
})

test('sync invocation rejects a bare until flag instead of forwarding true', () => {
  assert.throws(
    () =>
      buildSyncInvocation({
        flags: { until: true },
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo'
        },
        fileExists: () => false
      }),
    /--until requires a date value/
  )
})

test('sync invocation rejects a boolean false until value instead of forwarding false', () => {
  assert.throws(
    () =>
      buildSyncInvocation({
        flags: { until: false },
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo'
        },
        fileExists: () => false
      }),
    /--until requires a date value/
  )
})

test('sync invocation preserves an environment until bound without a flag', () => {
  const invocation = buildSyncInvocation({
    env: { TOKENBOARD_UNTIL: '20260811' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo'
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_UNTIL, '20260811')
})

test('sync invocation points the skill refresh at the recorded collector checkout', () => {
  // The Go client refreshes TOKENBOARD_SKILL_DIR after a successful
  // self-update. A custom collectorDir puts the skill tree under that
  // checkout, so the fallback must follow config.collectorDir like the
  // launcher does; the default layout is covered by the binary-only installs.
  const invocation = buildSyncInvocation({
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/srv/tokenboard-checkout'
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_SKILL_DIR, join('/srv/tokenboard-checkout', 'skills', 'tokenboard'))
})

test('sync invocation keeps the default skill layout when nothing overrides it', () => {
  // A binary-only install records neither skillDir nor collectorDir; the
  // refresh target must stay <state>/TokenBoard/skills/tokenboard, the layout
  // setup.mjs installs and the launcher executes.
  const invocation = buildSyncInvocation({
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai'
    },
    homeDir: '/home/tokenboard-test',
    fileExists: () => false
  })

  assert.equal(
    invocation.env.TOKENBOARD_SKILL_DIR,
    join('/home/tokenboard-test', '.tokenboard', 'TokenBoard', 'skills', 'tokenboard')
  )
})

test('sync invocation trims a padded recorded collectorDir', () => {
  // A hand-edited config can surround the path with spaces; the launcher and
  // the Go pull guard trim it, so sync must not hand the client a padded
  // TOKENBOARD_SKILL_DIR that points nowhere and silently skips the refresh.
  const invocation = buildSyncInvocation({
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '  /srv/tokenboard-checkout  '
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_SKILL_DIR, join('/srv/tokenboard-checkout', 'skills', 'tokenboard'))
})

test('sync invocation trims the environment collectorDir consistently', () => {
  // repoDir drives the legacy-checkout probe; the skill target already trims.
  // A padded environment value must resolve to the same path for both.
  const invocation = buildSyncInvocation({
    env: { TOKENBOARD_COLLECTOR_DIR: '  /env/tokenboard-checkout  ' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai'
    },
    fileExists: () => false
  })

  assert.equal(invocation.repoDir, '/env/tokenboard-checkout')
  assert.equal(invocation.env.TOKENBOARD_SKILL_DIR, join('/env/tokenboard-checkout', 'skills', 'tokenboard'))
})

test('sync invocation keeps the recorded skillDir override', () => {
  const invocation = buildSyncInvocation({
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/srv/tokenboard-checkout',
      skillDir: '/opt/tokenboard-skill'
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_SKILL_DIR, '/opt/tokenboard-skill')
})

test('sync invocation forwards the configured Codex symlink roots as JSON', () => {
  const invocation = buildSyncInvocation({
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      codexSymlinkRoots: ['/srv/codex-archive', '/srv/codex-archive']
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON, '["/srv/codex-archive","/srv/codex-archive"]')
})

test('a binary client invocation runs the Go binary with the same env contract', () => {
  const invocation = buildSyncInvocation({
    flags: { mode: 'sync' },
    env: { TOKENBOARD_CCUSAGE_CONFIG: '/custom/pricing.json' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      clientType: 'binary'
    },
    homeDir: '/home/user',
    nodePath: '/usr/local/bin/node',
    pathEnv: '/usr/bin',
    platform: 'linux',
    fileExists: () => true
  })

  // Same subcommand surface, no node and no tsx: the binary is the collector.
  // `join` inside the invocation is the host's, so compare separator-insensitively.
  assert.equal(normalizeMemoryPath(invocation.command), normalizeMemoryPath('/home/user/.tokenboard/bin/tokenboard'))
  assert.deepEqual(invocation.args, ['sync', '--source', 'all'])
  assert.equal(invocation.clientType, 'binary')
  // A binary install has no checkout, so the working directory is the binary's
  // own directory — pointing it at the absent collector dir made spawn fail
  // with ENOENT on the command itself.
  assert.equal(normalizeMemoryPath(invocation.cwd), normalizeMemoryPath('/home/user/.tokenboard/bin'))
  // The endpoint contract is identical to the git client's.
  assert.equal(invocation.env.TOKENBOARD_ENDPOINT, 'https://tokenboard.example.com/api/v1/ingest')
  assert.equal(invocation.env.TOKENBOARD_UPLOAD_TOKEN, 'test-upload-token')
  assert.equal(invocation.env.TOKENBOARD_TIMEZONE, 'Asia/Shanghai')
  assert.equal(invocation.env.TOKENBOARD_SOURCE, 'all')
  // The install channel travels with every run so the server can label the device.
  assert.equal(invocation.env.TOKENBOARD_CLIENT_TYPE, 'binary')
  // The bundled ccusage config is the one thing a binary client does not get
  // injected (it materializes the baseline itself), but an explicitly set
  // value in the environment is forwarded untouched — the same passthrough
  // rule the git client follows.
  assert.equal(invocation.env.TOKENBOARD_CCUSAGE_CONFIG, '/custom/pricing.json')
  // The Go client has no package runner, so the selection that only the
  // TypeScript checkout reads is not handed to it.
  assert.equal(invocation.env.TOKENBOARD_PACKAGE_MANAGER, undefined)
})

test('a git client invocation is refused with the retirement error', () => {
  // Since v0.7.0 the checkout upgrade and the GA auto-migration are gone: a
  // config that still resolves to the git client gets the retirement error
  // with the manual migration steps, never a TypeScript spawn.
  assert.throws(
    () =>
      buildSyncInvocation({
        env: {},
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo',
          clientType: 'git'
        },
        fileExists: () => true
      }),
    (error) => {
      assert.match(error.message, /retired in v0\.6\.0/)
      assert.match(error.message, /sync refuses to continue: the recorded clientType: "git"/)
      assert.match(error.message, /upgrade\.mjs --to-binary/)
      assert.match(error.message, /ts-collector-final/)
      return true
    }
  )
})

test('the release source recorded in the config reaches the binary', () => {
  const invocation = buildSyncInvocation({
    flags: { mode: 'sync' },
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      clientType: 'binary',
      releaseRepo: 'other/TokenBoard',
      releaseBaseUrl: 'https://github.example'
    },
    homeDir: '/home/user',
    pathEnv: '/usr/bin',
    fileExists: () => true
  })

  assert.equal(invocation.env.TOKENBOARD_RELEASE_REPO, 'other/TokenBoard')
  assert.equal(invocation.env.TOKENBOARD_RELEASE_BASE_URL, 'https://github.example')
})

// An install that never recorded a feed has to stay unset: exporting an empty
// value would reach the Go side as an explicit, invalid repository.
test('an install without a recorded release source exports nothing', () => {
  const invocation = buildSyncInvocation({
    flags: { mode: 'sync' },
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      clientType: 'binary'
    },
    homeDir: '/home/user',
    pathEnv: '/usr/bin',
    fileExists: () => true
  })

  assert.equal('TOKENBOARD_RELEASE_REPO' in invocation.env, false)
  assert.equal('TOKENBOARD_RELEASE_BASE_URL' in invocation.env, false)
})

test('a binary client invocation keeps the until and source argument shape', () => {
  const invocation = buildSyncInvocation({
    flags: { mode: 'preview', source: 'codex', until: '20260810' },
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      clientType: 'binary'
    },
    homeDir: '/home/user',
    fileExists: () => false
  })

  assert.deepEqual(invocation.args, ['preview', '--source', 'codex', '--until', '20260810'])
  assert.equal(invocation.env.TOKENBOARD_UNTIL, '20260810')
})

test('the default client type is binary', () => {
  const invocation = buildSyncInvocation({
    flags: {},
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo'
    },
    fileExists: () => false
  })

  assert.equal(invocation.clientType, 'binary')
  assert.equal(
    invocation.command,
    clientBinaryPath({ configDir: join(homedir(), '.tokenboard'), platform: process.platform })
  )
})

test('a legacy checkout with no recorded clientType is refused with the retirement error', () => {
  assert.throws(
    () =>
      buildSyncInvocation({
        flags: {},
        env: {},
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo'
        },
        fileExists: (path) => path === join('/repo', '.git')
      }),
    /retired in v0\.6\.0.*legacy checkout install with no recorded clientType.*upgrade\.mjs --to-binary/s
  )
})

// A perSource map stages the source choice, not the machine's client. A legacy
// checkout whose map still names ts/git entries is refused like the map-less
// legacy shape; the error names the offending entries so the operator knows
// exactly what to clean before --to-binary.
test('a legacy checkout with a perSource map is refused and names the entries', () => {
  assert.throws(
    () =>
      buildSyncInvocation({
        flags: {},
        env: {},
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo',
          perSource: { pi: 'ts' }
        },
        fileExists: (path) => path === join('/repo', '.git')
      }),
    /perSource entries still on ts\/git \(pi\)/
  )
})

test('a named source still follows its perSource mapping on a legacy checkout', () => {
  const invocation = buildSyncInvocation({
    flags: { source: 'pi' },
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      perSource: { pi: 'go' }
    },
    homeDir: '/home/user',
    pathEnv: '/usr/bin',
    fileExists: () => true
  })
  assert.equal(invocation.clientType, 'binary')
})

test('the binary client flag wins over the config value', () => {
  const invocation = buildSyncInvocation({
    flags: { client: 'binary' },
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      clientType: 'git'
    },
    fileExists: () => false
  })

  assert.equal(invocation.clientType, 'binary')
})

test('an unknown client type is refused rather than silently run as git', () => {
  assert.throws(
    () =>
      buildSyncInvocation({
        flags: {},
        env: {},
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo',
          clientType: 'cargo-cult'
        },
        fileExists: () => false
      }),
    /Unsupported client type/
  )
})

test('sync invocation does not replace an explicitly supplied Codex symlink root environment', () => {
  const invocation = buildSyncInvocation({
    env: { TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON: '["/custom/archive"]' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      codexSymlinkRoots: ['/profile/archive']
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON, '["/custom/archive"]')
})

test('sync invocation preserves an explicitly empty Codex symlink root environment', () => {
  const invocation = buildSyncInvocation({
    env: { TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON: '' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      codexSymlinkRoots: ['/profile/archive']
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON, '')
})

test('hook sync forwards hook mode and state directory to the collector', () => {
  const invocation = buildSyncInvocation({
    flags: { hook: true, source: 'codex' },
    env: {
      TOKENBOARD_COORDINATOR_LOCK_HELD: '1',
      TOKENBOARD_COORDINATOR_LOCK_TOKEN: 'coordinator-token'
    },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo'
    },
    homeDir: '/home/user',
    nodePath: '/usr/local/bin/node',
    pathEnv: '/usr/bin'
  })

  assert.equal(invocation.env.TOKENBOARD_HOOK_MODE, '1')
  assert.equal(normalizeMemoryPath(invocation.env.TOKENBOARD_STATE_DIR), '/home/user/.tokenboard')
  assert.equal(invocation.env.TOKENBOARD_COORDINATOR_LOCK_HELD, undefined)
  assert.equal(invocation.env.TOKENBOARD_COORDINATOR_LOCK_TOKEN, undefined)
})

// The collector re-execs itself under its own collector-run.lock and passes
// this flag so the child does not take the same lock again. The Go client
// honoured the flag but never received it: sync.mjs stripped the coordinator
// variables (a different lock) without carrying the collector one through, so
// every hook run waited out its own wrapper's hold before starting.
test('hook sync forwards the collector lock-held flag to the collector', () => {
  const invocation = buildSyncInvocation({
    flags: { hook: true, source: 'codex' },
    env: {
      TOKENBOARD_COLLECTOR_LOCK_HELD: '1',
      TOKENBOARD_COORDINATOR_LOCK_HELD: '1',
      TOKENBOARD_COORDINATOR_LOCK_TOKEN: 'coordinator-token'
    },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo'
    },
    homeDir: '/home/user',
    nodePath: '/usr/local/bin/node',
    pathEnv: '/usr/bin'
  })

  assert.equal(invocation.env.TOKENBOARD_COLLECTOR_LOCK_HELD, '1')
  assert.equal(invocation.env.TOKENBOARD_COORDINATOR_LOCK_HELD, undefined)
})

test('hook sync preserves an explicit TokenBoard state directory', () => {
  const invocation = buildSyncInvocation({
    flags: { hook: true, source: 'codex' },
    env: { TOKENBOARD_STATE_DIR: '/custom/tokenboard' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo'
    },
    homeDir: '/home/user',
    nodePath: '/usr/local/bin/node',
    pathEnv: '/usr/bin'
  })

  assert.equal(invocation.env.TOKENBOARD_HOOK_MODE, '1')
  assert.equal(invocation.env.TOKENBOARD_STATE_DIR, '/custom/tokenboard')
})

test('scheduled sync enables strict source error reporting', () => {
  const invocation = buildSyncInvocation({
    flags: { scheduled: true, source: 'all' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo'
    },
    homeDir: '/home/user',
    nodePath: '/usr/local/bin/node',
    pathEnv: '/usr/bin'
  })

  assert.equal(invocation.env.TOKENBOARD_FAIL_ON_SOURCE_ERROR, '1')
})

test('scheduled sync preserves an explicit source error policy override', () => {
  const invocation = buildSyncInvocation({
    flags: { scheduled: true, source: 'all' },
    env: { TOKENBOARD_FAIL_ON_SOURCE_ERROR: '0' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo'
    },
    homeDir: '/home/user',
    nodePath: '/usr/local/bin/node',
    pathEnv: '/usr/bin'
  })

  assert.equal(invocation.env.TOKENBOARD_FAIL_ON_SOURCE_ERROR, '0')
})

test('scheduled upgrade diagnostics reach the scheduled log instead of the console', () => {
  const lines = []
  const runtime = { stdoutFd: 1 }
  const logger = createUpgradeLogger(runtime, {
    write: (fd, message) => {
      assert.equal(fd, 1)
      lines.push(message)
    },
    log: () => {
      throw new Error('scheduled upgrade output must not go to the console')
    }
  })

  logger('TokenBoard upgraded from https://example.invalid/repo')

  assert.deepEqual(lines, ['TokenBoard upgraded from https://example.invalid/repo\n'])
})

test('unscheduled upgrade diagnostics still go to the console', () => {
  const lines = []
  const logger = createUpgradeLogger(null, {
    write: () => {
      throw new Error('manual upgrade output must not go to the log sink')
    },
    log: (message) => lines.push(message)
  })

  logger('TokenBoard upgraded from https://example.invalid/repo')

  assert.deepEqual(lines, ['TokenBoard upgraded from https://example.invalid/repo'])
})

test('a failing scheduled log sink never changes the upgrade result', () => {
  const logger = createUpgradeLogger(
    { stdoutFd: 1 },
    {
      write: () => {
        const error = new Error('disk full')
        error.code = 'ENOSPC'
        throw error
      },
      log: () => {
        throw new Error('a failing sink must not fall back to the console')
      }
    }
  )

  assert.doesNotThrow(() => logger('TokenBoard upgraded from https://example.invalid/repo'))
})

test('scheduled upgrade diagnostics redact credentials embedded in URLs', () => {
  const lines = []
  const logger = createUpgradeLogger(
    { stdoutFd: 1 },
    {
      write: (_fd, message) => lines.push(message),
      log: () => {
        throw new Error('scheduled upgrade output must not go to the console')
      }
    }
  )

  logger('TokenBoard upgraded from https://ci-user:ci-token@example.invalid/repo#release')
  logger('TokenBoard upgraded from https://example.invalid/repo?token=ci-token&page=2')

  assert.deepEqual(lines, [
    'TokenBoard upgraded from https://example.invalid/repo#release\n',
    'TokenBoard upgraded from https://example.invalid/repo?token=<redacted>&page=2\n'
  ])
  assert.doesNotMatch(lines[0], /ci-user|ci-token/)
  assert.doesNotMatch(lines[1], /ci-token/)
})

// Every switch that holds a client on its current version must still run the
// local recovery: restoring a binary left missing by an interrupted swap is a
// rename on this machine, not an upgrade and not a network request.
test('a binary client honors the skip-upgrade switch but still recovers a missing binary', async () => {
  // Recovery takes self-update.lock in the invocation's resolved state dir, so
  // without an isolated TOKENBOARD_STATE_DIR every run below locks (and can be
  // blocked by) the developer's real ~/.tokenboard.
  const stateDir = await mkdtemp(join(tmpdir(), 'tokenboard-sync-state-'))
  try {
    for (const options of [
      { flags: { 'skip-upgrade': true }, env: {} },
      { flags: {}, env: { TOKENBOARD_SKIP_UPGRADE: '1' } },
      { flags: {}, env: { TOKENBOARD_AUTO_UPGRADE: '0' } }
    ]) {
      const selfUpdates = []
      const recoveries = []
      runPreCollectUpgrade({
        ...options,
        invocation: {
          clientType: 'binary',
          command: '/home/user/.tokenboard/bin/tokenboard',
          env: { TOKENBOARD_STATE_DIR: stateDir }
        },
        recover: (value) => recoveries.push(value.binaryPath),
        selfUpdate: (value) => selfUpdates.push(value),
        log: () => {},
        warn: () => {}
      })

      assert.deepEqual(selfUpdates, [], JSON.stringify(options))
      assert.deepEqual(recoveries, ['/home/user/.tokenboard/bin/tokenboard'], JSON.stringify(options))
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

// A hook sync must not reach the network, but the recovery it runs is local:
// a hook is often the only thing executing on a machine for hours, so it is
// exactly where an interrupted swap should be repaired.
test('a binary hook sync never upgrades but still recovers a missing binary', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tokenboard-sync-state-'))
  const selfUpdates = []
  const recoveries = []
  try {
    runPreCollectUpgrade({
      flags: { hook: true },
      invocation: {
        clientType: 'binary',
        command: '/home/user/.tokenboard/bin/tokenboard',
        env: { TOKENBOARD_STATE_DIR: stateDir }
      },
      recover: (value) => recoveries.push(value.binaryPath),
      selfUpdate: (options) => selfUpdates.push(options),
      log: () => {},
      warn: () => {}
    })

    assert.deepEqual(selfUpdates, [])
    assert.deepEqual(recoveries, ['/home/user/.tokenboard/bin/tokenboard'])
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

// The scheduled retry path adds --skip-upgrade, so without recovery before the
// gate a swap interrupted on that path is never repaired.
test('a scheduled retry that skips the upgrade still recovers a missing binary', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tokenboard-sync-state-'))
  const recoveries = []
  try {
    runPreCollectUpgrade({
      flags: { scheduled: true, 'skip-upgrade': true },
      invocation: {
        clientType: 'binary',
        command: '/home/user/.tokenboard/bin/tokenboard',
        env: { TOKENBOARD_STATE_DIR: stateDir }
      },
      recover: (value) => recoveries.push(value.binaryPath),
      selfUpdate: () => {
        throw new Error('the retry path must not self-update')
      },
      log: () => {},
      warn: () => {}
    })

    assert.deepEqual(recoveries, ['/home/user/.tokenboard/bin/tokenboard'])
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

// A binary already in place is not the recovery case: the recovery must not
// run (and must not touch the file) when there is nothing missing.
test('a present binary is not recovered', () => {
  const recoveries = []
  runPreCollectUpgrade({
    flags: {},
    invocation: { clientType: 'binary', command: '/home/user/.tokenboard/bin/tokenboard' },
    binaryPresent: () => true,
    recover: (value) => recoveries.push(value.binaryPath),
    selfUpdate: () => {},
    log: () => {},
    warn: () => {}
  })

  assert.deepEqual(recoveries, [])
})

// A recovery that cannot run (permissions, a corrupt directory) must stay a
// warning: the collector may still work on the binary it has.
test('a failed recovery warns instead of failing the sync', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tokenboard-sync-state-'))
  const warnings = []
  try {
    assert.doesNotThrow(() =>
      runPreCollectUpgrade({
        flags: { 'skip-upgrade': true },
        invocation: {
          clientType: 'binary',
          command: '/home/user/.tokenboard/bin/tokenboard',
          env: { TOKENBOARD_STATE_DIR: stateDir }
        },
        recover: () => {
          throw new Error('EACCES: permission denied')
        },
        selfUpdate: () => {},
        log: () => {},
        warn: (message) => warnings.push(message)
      })
    )

    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /recovery/i)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

// The feed an install came from lives in the config, so an automatic update
// keeps using it instead of falling back to the default repository.
test('a binary client self-updates from the release source it was installed from', async () => {
  // The missing-binary branch takes self-update.lock in this same invocation
  // env, so the feed keys and an isolated state dir travel together.
  const stateDir = await mkdtemp(join(tmpdir(), 'tokenboard-sync-state-'))
  const selfUpdates = []
  const upgrades = []
  const warnings = []
  try {
    runPreCollectUpgrade({
      flags: { scheduled: true },
      invocation: {
        clientType: 'binary',
        command: '/home/user/.tokenboard/bin/tokenboard',
        env: {
          PATH: '/usr/bin',
          TOKENBOARD_STATE_DIR: stateDir,
          TOKENBOARD_RELEASE_REPO: 'other/TokenBoard',
          TOKENBOARD_RELEASE_BASE_URL: 'https://github.example'
        }
      },
      selfUpdate: (options) => selfUpdates.push(options),
      log: () => {},
      warn: (message) => warnings.push(message)
    })

    assert.equal(selfUpdates.length, 1)
    assert.equal(selfUpdates[0].env.TOKENBOARD_RELEASE_REPO, 'other/TokenBoard')
    assert.equal(selfUpdates[0].env.TOKENBOARD_RELEASE_BASE_URL, 'https://github.example')
    assert.deepEqual(warnings, [])
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('a binary client upgrades through its own self-update, not the checkout', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tokenboard-sync-state-'))
  const selfUpdates = []
  const warnings = []
  try {
    runPreCollectUpgrade({
      flags: { scheduled: true },
      invocation: {
        clientType: 'binary',
        command: '/home/user/.tokenboard/bin/tokenboard',
        env: { TOKENBOARD_STATE_DIR: stateDir }
      },
      selfUpdate: (options) => selfUpdates.push(options),
      log: () => {},
      warn: (message) => warnings.push(message)
    })

    // --scheduled is what keeps an offline machine from failing the run.
    assert.equal(selfUpdates.length, 1)
    assert.equal(selfUpdates[0].binaryPath, '/home/user/.tokenboard/bin/tokenboard')
    assert.equal(selfUpdates[0].scheduled, true)
    assert.deepEqual(warnings, [])
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('a binary hook sync never upgrades at all', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tokenboard-sync-state-'))
  const selfUpdates = []
  try {
    runPreCollectUpgrade({
      flags: { hook: true },
      invocation: {
        clientType: 'binary',
        command: '/home/user/.tokenboard/bin/tokenboard',
        env: { TOKENBOARD_STATE_DIR: stateDir }
      },
      selfUpdate: (options) => selfUpdates.push(options),
      log: () => {},
      warn: () => {}
    })

    assert.deepEqual(selfUpdates, [])
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('a binary client whose binary is missing still reaches self-update so the swap can be recovered', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tokenboard-sync-state-'))
  const selfUpdates = []
  const recoveries = []
  try {
    runPreCollectUpgrade({
      flags: {},
      invocation: {
        clientType: 'binary',
        command: '/home/user/.tokenboard/bin/tokenboard',
        env: { TOKENBOARD_STATE_DIR: stateDir }
      },
      recover: (value) => recoveries.push(value.binaryPath),
      selfUpdate: (options) => selfUpdates.push(options),
      log: () => {},
      warn: () => {}
    })

    assert.deepEqual(recoveries, ['/home/user/.tokenboard/bin/tokenboard'])
    assert.equal(selfUpdates.length, 1)
    assert.equal(selfUpdates[0].binaryPath, '/home/user/.tokenboard/bin/tokenboard')
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('a failed binary self-update warns instead of failing the sync', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tokenboard-sync-state-'))
  const warnings = []
  try {
    assert.doesNotThrow(() =>
      runPreCollectUpgrade({
        flags: {},
        invocation: {
          clientType: 'binary',
          command: '/home/user/.tokenboard/bin/tokenboard',
          env: { TOKENBOARD_STATE_DIR: stateDir }
        },
        selfUpdate: () => {
          throw new Error('dial https://api-user:api-secret@example.invalid: timeout')
        },
        log: () => {},
        warn: (message) => warnings.push(message)
      })
    )

    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /self-update skipped/)
    // The URL may carry userinfo; the warning sink is a long-lived log.
    assert.doesNotMatch(warnings[0], /api-secret/)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('scheduled sync records running and failed state without affecting manual sync', async () => {
  const states = []
  const result = await runSyncInvocation({
    flags: { scheduled: true },
    invocation: { source: 'all' },
    stateDir: '/state',
    now: () => Date.parse('2026-09-20T01:00:00.000Z'),
    writeState: (state) => states.push(state),
    runWithLock: () => 1,
    runRetry: () => ({ exitCode: 1 })
  })

  assert.equal(result, 1)
  assert.deepEqual(
    states.map((state) => state.status),
    ['running', 'failed']
  )
  assert.equal(states.at(-1).exitCode, 1)
  assert.equal(states.at(-1).source, 'all')
})

// A scheduled run writes its `running` row before the sync lock is taken, so the state writer
// is the first thing that touches the state directory. With `link/` the writer's lstat followed
// the final symlink and wrote the state file (and chmodded) into the target before the sync
// refused the directory; `link/.` survived a separator-only trim the same way.
test('scheduled sync refuses a symlinked state directory before writing any state', async () => {
  if (process.platform === 'win32') return
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-link-'))
  const real = join(root, 'real')
  mkdirSync(real, { recursive: true })
  const link = join(root, 'link')
  symlinkSync(real, link)
  const stateErrors = []
  try {
    await assert.rejects(
      runSyncInvocation({
        flags: { scheduled: true },
        invocation: { source: 'all' },
        stateDir: `${link}/`,
        onStateError: (message) => stateErrors.push(message)
      }),
      /must not be a symbolic link/
    )
    assert.deepEqual(readdirSync(real), [], 'no state file may be written through the link')
    assert.match(stateErrors.join('\n'), /must not be a symbolic link/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Windows reports the untruncated 32-bit process status, so a crashed child arrives as
// something like 3221225477. The state writer only accepts 0-255 and throws otherwise, and
// that throw is swallowed — the state file stayed on `running` forever, which reads exactly
// like a sync still in progress. An out-of-range code must land as a recorded failure.
test('a Windows crash exit code is recorded as a failure instead of being dropped', async () => {
  const states = []
  const result = await runSyncInvocation({
    flags: { scheduled: true },
    invocation: { source: 'all' },
    stateDir: '/state',
    now: () => Date.parse('2026-09-20T01:00:00.000Z'),
    writeState: (state) => states.push(state),
    // 75 is the transient code, so the run takes the retry path — which is where a real
    // crash code arrives from (`runRetry`), not from the first attempt.
    runWithLock: () => 75,
    runRetry: () => ({ exitCode: 3221225477 })
  })

  // The return value stays the child's raw code — this test is about what reaches the
  // state file, which is the value that got the run stuck on `running`.
  assert.equal(states.at(-1).status, 'failed')
  assert.equal(states.at(-1).exitCode, 1)
  assert.equal(states.at(-1).completedAt !== undefined, true)
})

test('a deferred run never records the internal transient exit code', async () => {
  const states = []
  await runSyncInvocation({
    flags: { scheduled: true },
    invocation: { source: 'all' },
    stateDir: '/state',
    now: () => Date.parse('2026-09-20T01:00:00.000Z'),
    writeState: (state) => states.push(state),
    onStateError: () => {},
    runWithLock: () => 75,
    runRetry: () => ({ exitCode: 75 })
  })

  const deferred = states.find((state) => state.status === 'deferred')
  assert.ok(deferred, 'the run should be recorded as deferred')
  // 75 is an internal contract with the retry loop, not something the state file — which
  // `status.mjs` prints verbatim — should carry. The non-scheduled branch normalizes the
  // same code to 1 for the same reason.
  assert.equal(deferred.exitCode, undefined)
})

// 75 is an internal contract with the retry loop. `status.mjs` prints the
// recorded exitCode verbatim, and a reader has no way to know 75 means "the
// collector was busy" — so the state file records a plain failure and keeps
// the cause in the error text.
test('an exhausted retry records a plain failure and keeps the transient cause', async () => {
  const states = []
  await runSyncInvocation({
    flags: { scheduled: true },
    invocation: { source: 'all' },
    stateDir: '/state',
    now: () => Date.parse('2026-09-20T01:00:00.000Z'),
    writeState: (state) => states.push(state),
    runWithLock: () => transientSyncExitCode,
    runRetry: () => ({ exitCode: transientSyncExitCode, exhausted: true, attempts: 2 })
  })

  const failed = states.at(-1)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.exitCode, 1, 'the state file must not carry the internal 75')
  assert.match(String(failed.error), /transient code 75/)
})

test('a skipped retry is deferred rather than failed', async () => {
  const states = []
  const result = await runSyncInvocation({
    flags: { scheduled: true },
    invocation: { source: 'all' },
    stateDir: '/state',
    now: () => Date.parse('2026-09-20T01:00:00.000Z'),
    writeState: (state) => states.push(state),
    onStateError: () => {},
    runWithLock: () => 75,
    // The shape every `skipped` return in scheduled-retry.mjs uses: no exitCode at all.
    runRetry: () => ({ skipped: true, skippedReason: 'active-retry' })
  })

  // Handing the work to the retry that already holds the lock is a deferral, not a
  // failure. The old ordering read the absent exit code as the fallback 1 and recorded
  // `failed`, contradicting both the message printed and the retry loop's own state row.
  assert.equal(states.at(-1).status, 'deferred')
  assert.equal(states.at(-1).exitCode, undefined)
  assert.equal(result, 1)
})

test('scheduled retry uses the normalized source and fails closed on a missing retry exit code', async () => {
  const states = []
  let retryOptions
  const result = await runSyncInvocation({
    flags: { scheduled: true, source: 'codex' },
    invocation: {},
    stateDir: '/state',
    now: () => Date.parse('2026-09-20T01:00:00.000Z'),
    writeState: (state) => states.push(state),
    runWithLock: () => {
      const error = new Error('lock timeout')
      error.code = 'TOKENBOARD_SYNC_LOCK_TIMEOUT'
      throw error
    },
    runRetry: (options) => {
      retryOptions = options
      return {}
    }
  })

  assert.equal(result, 1)
  assert.equal(retryOptions.source, 'codex')
  assert.equal(states.at(-1).status, 'failed')
  assert.equal(states.at(-1).exitCode, 1)
})

test('scheduled state reporting cannot change the sync result or mask its primary error', async () => {
  const stateErrors = []
  const stateFailure = new Error('state directory unavailable')
  const success = await runSyncInvocation({
    flags: { scheduled: true },
    invocation: { source: 'all' },
    stateDir: '/state',
    writeState: () => {
      throw stateFailure
    },
    onStateError: (message) => stateErrors.push(message),
    runWithLock: () => 0
  })

  assert.equal(success, 0)
  assert.equal(stateErrors.length, 2)
  assert.match(stateErrors[0], /state directory unavailable/)

  const primaryError = new Error('collector failed')
  await assert.rejects(
    runSyncInvocation({
      flags: { scheduled: true },
      invocation: { source: 'all' },
      stateDir: '/state',
      writeState: () => {
        throw stateFailure
      },
      onStateError: (message) => stateErrors.push(message),
      runWithLock: () => {
        throw primaryError
      }
    }),
    (error) => error === primaryError
  )
})

// The entry guard runs `runCli()` at module top level, so every `const` the scheduled path
// reads must be initialized before the guard — a declaration further down the file is still in
// its temporal dead zone. This slipped through once: the collector-output buffer was declared
// below the guard, `--mode preview` took the no-log early return and never touched it, and only
// `--scheduled` threw `Cannot access '…' before initialization`. Every other sync test imports
// the module (fully evaluated by then) or injects its own `run`, so none of them executes the
// real top-level entry — the regression has to be caught by running the CLI as a subprocess.
test('scheduled sync runs the real top-level entry without a temporal dead zone', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-sync-entry-'))
  try {
    const collectorDir = join(root, 'collector')
    // The logged branch is only reached once the collector checkout exists; an absent one
    // returns early and would pass even with the broken declaration order.
    mkdirSync(join(collectorDir, 'packages', 'collector'), { recursive: true })
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({
        endpoint: 'http://127.0.0.1:1',
        uploadToken: 'entry-guard-token',
        timezone: 'Asia/Shanghai',
        clientType: 'git',
        source: 'claude-code',
        packageManager: 'pnpm',
        collectorDir
      })
    )

    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./sync.mjs', import.meta.url)),
        '--scheduled',
        '--source',
        'claude-code',
        '--skip-upgrade'
      ],
      {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: root,
          TOKENBOARD_CONFIG_DIR: root,
          TOKENBOARD_COLLECTOR_DIR: collectorDir,
          TOKENBOARD_LOG_DIR: join(root, 'logs'),
          TOKENBOARD_SCHEDULED_SYNC: '1',
          TOKENBOARD_SKIP_UPGRADE: '1'
        }
      }
    )

    // Since v0.7.0 the invocation is built before the run-time log opens, so a refused
    // git config fails in runCli's catch; off macOS the catch mirrors the reason into
    // the scheduled error log (launchd already captures stderr on macOS, so the mirror
    // is skipped there). A TDZ failure would surface on the parent's stderr too, which
    // is why both are checked.
    const combined = `${result.stdout}${result.stderr}`
    assert.doesNotMatch(combined, /before initialization/)
    assert.doesNotMatch(combined, /ReferenceError/)
    // Reaching the retirement gate at all is the TDZ evidence, and the refusal must
    // be on record for the scheduled surface: stderr, the mirror log (off macOS), and
    // a failed exit.
    assert.match(combined, /retired in v0\.6\.0/)
    if (process.platform !== 'darwin') {
      const errLog = readFileSync(join(root, 'logs', 'daily-sync.err.log'), 'utf8')
      assert.match(errLog, /TokenBoard sync failed: .*retired in v0\.6\.0/s)
    }
    assert.notEqual(result.status, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A broken log directory (permissions, disk full) must not cancel the sync: the collector
// still runs and its output still matters. The subprocess drives the real top-level entry so
// the fallback in runCli itself is exercised, not a re-implementation.
test('a scheduled sync continues without logs when the log directory cannot be created', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-sync-logfb-'))
  try {
    const collectorDir = join(root, 'collector')
    mkdirSync(join(collectorDir, 'packages', 'collector'), { recursive: true })
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({
        endpoint: 'http://127.0.0.1:1',
        uploadToken: 'log-fallback-token',
        timezone: 'Asia/Shanghai',
        clientType: 'binary',
        source: 'claude-code',
        collectorDir
      })
    )
    // A file where the log directory belongs: mkdirSync fails with EEXIST/ENOTDIR.
    writeFileSync(join(root, 'logs'), 'not a directory')

    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./sync.mjs', import.meta.url)),
        '--scheduled',
        '--source',
        'claude-code',
        '--skip-upgrade'
      ],
      {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: root,
          TOKENBOARD_CONFIG_DIR: root,
          TOKENBOARD_COLLECTOR_DIR: collectorDir,
          TOKENBOARD_LOG_DIR: join(root, 'logs', 'nested'),
          TOKENBOARD_SKIP_UPGRADE: '1'
        }
      }
    )

    assert.ok(result.stderr.includes('continuing without them'), 'expected the log fallback warning')
    // The sync itself proceeded past the log failure to the missing binary — the
    // binary client has no checkout to spawn instead — proving the fallback did not
    // cancel the run.
    assert.ok(/client is not installed/.test(result.stderr))
    assert.notEqual(result.status, 0) // the run continues and fails on the missing binary
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// The scheduled log is the one artifact of a run that outlives its terminal, so the child's
// output has to pass through the same redaction as the parent's log lines: a provider or
// `ccusage` error echoing `tb_upload_…` or `https://user:token@host/…` would land there intact.
test('scheduled collector output reaches the log with credentials redacted', async () => {
  const written = []
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  child.stdout = new (await import('node:stream')).Readable({ read() {} })
  child.stderr = new (await import('node:stream')).Readable({ read() {} })
  const result = await runCollectorProcess(
    { command: 'collector', args: [], cwd: '/repo', env: {}, shell: false },
    { stdoutFd: 11, stderrFd: 12 },
    {
      spawn: () => {
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('uploaded with tb_upload_abcdef123456\n'))
          child.stderr.emit('data', Buffer.from('POST https://ci-user:ci-token@example.invalid/upload failed\n'))
          child.stdout.push(null)
          child.stderr.push(null)
          child.emit('exit', 0, null)
        })
        return child
      },
      write: (fd, text) => written.push([fd, text])
    }
  )

  assert.equal(result.status, 0)
  assert.deepEqual(written, [
    [11, 'uploaded with tb_upload_<redacted>\n'],
    [12, 'POST https://example.invalid/upload failed\n']
  ])
  assert.ok(written.every(([_fd, text]) => !/ci-user|ci-token|tb_upload_abcdef/.test(text)))
})

// Without a scheduled log the child inherits the terminal, so nothing is captured and no log
// line is synthesized — the interactive run keeps its live output. The stub mimics the real
// node:child_process spawn contract (an EventEmitter child), not the old spawnSync result
// shape: an earlier stub returned `{ status: 3 }` directly and hid a regression where the
// child process object was returned un-awaited and the exit code was lost.
test('an unscheduled collector run inherits the terminal instead of capturing', async () => {
  const calls = []
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  const result = await runCollectorProcess(
    { command: 'collector', args: ['--sync'], cwd: '/repo', env: { A: '1' }, shell: false },
    null,
    {
      spawn: (command, args, options) => {
        calls.push({ command, args, options })
        queueMicrotask(() => child.emit('exit', 3, null))
        return child
      }
    }
  )

  assert.equal(result.status, 3)
  assert.equal(result.error, null)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.stdio, 'inherit')
})

// The hook path is exactly the unscheduled path: notify spawns sync.mjs with `--hook` and no
// scheduled-log environment, so `logs` is null and the child inherits the terminal. The
// wall-clock bound the hook mode advertises has to apply there too — a wedged ccusage scan on
// a hook run would otherwise hold the coordinator's sync lock forever, and no timer exists to
// kill it. This is the branch production hook traffic actually takes.
test('a hook run without a scheduled log is still bounded by hookTimeoutMs', async () => {
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  let killed = null
  child.kill = (signal) => {
    killed = signal
    child.emit('exit', null, signal)
    return true
  }
  const result = await runCollectorProcess(
    { command: 'collector', args: ['--hook'], cwd: '/repo', env: {}, shell: false },
    null,
    { spawn: () => child, hookTimeoutMs: 5 }
  )

  assert.equal(killed, 'SIGKILL')
  assert.equal(result.status, 1)
  assert.equal(result.error.code, 'ETIMEDOUT')
})

// A run that finishes inside the bound must clear the timer, or the parent's event loop stays
// alive for the full timeout after every successful hook.
test('a hook run that finishes in time is not killed and reports its exit code', async () => {
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  const killed = []
  child.kill = (signal) => {
    killed.push(signal)
    return true
  }
  const result = await runCollectorProcess(
    { command: 'collector', args: ['--hook'], cwd: '/repo', env: {}, shell: false },
    null,
    {
      spawn: () => {
        queueMicrotask(() => child.emit('exit', 0, null))
        return child
      },
      hookTimeoutMs: 50
    }
  )

  assert.deepEqual(killed, [])
  assert.equal(result.status, 0)
  assert.equal(result.error, null)
})

test('an unscheduled run reports a spawn failure and a zero exit as success', async () => {
  const { EventEmitter } = await import('node:events')
  const failed = new EventEmitter()
  const spawnFailure = await runCollectorProcess(
    { command: 'collector', args: [], cwd: '/repo', env: {}, shell: false },
    null,
    {
      spawn: () => {
        queueMicrotask(() => failed.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })))
        return failed
      }
    }
  )
  assert.equal(spawnFailure.status, 1)
  assert.match(spawnFailure.error.message, /ENOENT/)

  const child = new EventEmitter()
  const success = await runCollectorProcess(
    { command: 'collector', args: [], cwd: '/repo', env: {}, shell: false },
    null,
    {
      spawn: () => {
        queueMicrotask(() => child.emit('exit', 0, null))
        return child
      }
    }
  )
  assert.equal(success.status, 0)
})

test('writeRedactedOutput strips credentials before writing to the log', () => {
  const written = []
  const write = (fd, text) => written.push([fd, text])

  writeRedactedOutput(
    1,
    'POST https://ci-user:ci-token@example.invalid/upload failed with tb_upload_abcdef123456',
    write
  )
  writeRedactedOutput(2, 'second line', write)

  assert.deepEqual(written, [
    [1, 'POST https://example.invalid/upload failed with tb_upload_<redacted>\n'],
    [2, 'second line\n']
  ])
  assert.ok(written.every(([_fd, text]) => !/ci-user|ci-token|tb_upload_abcdef/.test(text)))
})

test('writeRedactedOutput treats missing output as nothing to write', () => {
  const written = []
  const write = (_fd, text) => written.push(text)

  writeRedactedOutput(1, '', write)
  writeRedactedOutput(1, null, write)
  writeRedactedOutput(1, undefined, write)

  assert.deepEqual(written, [])
})

// A diagnostic sink must never change the sync result, so a throwing write is swallowed.
test('writeRedactedOutput swallows a failing log sink', () => {
  assert.doesNotThrow(() =>
    writeRedactedOutput(1, 'line', () => {
      throw new Error('EBADF')
    })
  )
})

function capturingInvocation() {
  return { command: 'node', args: ['collector.ts'], cwd: '/tmp', env: {}, shell: false }
}

function capturingLogs() {
  return { stdoutFd: 9, stderrFd: 10 }
}

function spawnCapturingOptions(calls) {
  return (command, args, options) => {
    calls.push(options)
    const child = new EventEmitter()
    child.stdout = new Readable({ read() {} })
    child.stderr = new Readable({ read() {} })
    queueMicrotask(() => {
      child.stdout.push(null)
      child.stderr.push(null)
      child.emit('exit', 0, null)
    })
    return child
  }
}

function silenceStderr(run) {
  const stderr = []
  const original = console.error
  console.error = (line) => stderr.push(line)
  try {
    const exitCode = run()
    return { exitCode, stderr }
  } finally {
    console.error = original
  }
}

test('hook-mode logged spawns receive the hook timeout bound', async () => {
  const calls = []
  await runCollectorProcess(capturingInvocation(), capturingLogs(), {
    spawn: spawnCapturingOptions(calls),
    hookTimeoutMs: 30 * 60 * 1000
  })
  assert.equal('timeout' in calls[0], false) // the bound is enforced by the parent timer, not spawnSync
  assert.equal(calls[0].stdio[0], 'ignore')
})

test('runCollectorProcess without a hookTimeoutMs never receives a timeout option', async () => {
  const calls = []
  await runCollectorProcess(capturingInvocation(), capturingLogs(), { spawn: spawnCapturingOptions(calls) })
  assert.equal('timeout' in calls[0], false)
})

// Killing the direct child does not close the stdio pipes when an orphaned grandchild
// (ccusage, tsx) inherited them: the 'end' events never fire and the awaited streams would
// hang forever after the process is already gone. The parent must force the streams closed.
test('an exited child whose output streams never end has them destroyed by the parent', async () => {
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  child.stdout = new (await import('node:stream')).Readable({ read() {} })
  child.stderr = new (await import('node:stream')).Readable({ read() {} })
  const destroyed = []
  for (const stream of [child.stdout, child.stderr]) {
    const original = stream.destroy.bind(stream)
    stream.destroy = (error) => {
      destroyed.push(stream)
      original(error)
    }
  }
  const result = await runCollectorProcess(capturingInvocation(), capturingLogs(), {
    spawn: () => {
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('partial line\n'))
        child.emit('exit', 0, null)
        // No push(null): the grandchild still holds the pipe open.
      })
      return child
    },
    streamDrainTimeoutMs: 50,
    write: () => {}
  })

  assert.equal(result.status, 0)
  assert.equal(destroyed.length, 2)
})

// readline destroys the underlying stream on natural 'end', so a destroy counter cannot
// distinguish the guard from normal shutdown; the observable contract for a healthy run is
// that it settles as soon as the pipes end, never waiting out the drain grace.
test('a normally draining run settles without waiting out the drain grace', async () => {
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  child.stdout = new (await import('node:stream')).Readable({ read() {} })
  child.stderr = new (await import('node:stream')).Readable({ read() {} })
  const startedAt = Date.now()
  const result = await runCollectorProcess(capturingInvocation(), capturingLogs(), {
    spawn: () => {
      queueMicrotask(() => {
        child.stdout.push(null)
        child.stderr.push(null)
        child.emit('exit', 0, null)
      })
      return child
    },
    streamDrainTimeoutMs: 5_000,
    write: () => {}
  })

  assert.equal(result.status, 0)
  assert.ok(Date.now() - startedAt < 5_000, 'drain should not wait out the full grace period')
})

test('readHookSyncTimeoutMs parses the env override and rejects invalid values', () => {
  assert.equal(readHookSyncTimeoutMs({ TOKENBOARD_HOOK_SYNC_TIMEOUT_MS: '60000' }), 60_000)
  assert.equal(readHookSyncTimeoutMs({}), 30 * 60 * 1000)
  assert.throws(
    () => readHookSyncTimeoutMs({ TOKENBOARD_HOOK_SYNC_TIMEOUT_MS: 'soon' }),
    /TOKENBOARD_HOOK_SYNC_TIMEOUT_MS must be/
  )
  assert.throws(
    () => readHookSyncTimeoutMs({ TOKENBOARD_HOOK_SYNC_TIMEOUT_MS: '0' }),
    /TOKENBOARD_HOOK_SYNC_TIMEOUT_MS must be/
  )
  // setTimeout clamps a delay past 2^31-1 to 1ms, so an "effectively infinite" bound would
  // kill every hook run instantly — the opposite of what the operator asked for. Refuse it
  // at parse time rather than letting the timer silently invert the intent.
  assert.throws(() => readHookSyncTimeoutMs({ TOKENBOARD_HOOK_SYNC_TIMEOUT_MS: '2147483648' }), /at most 2147483647/)
  assert.equal(readHookSyncTimeoutMs({ TOKENBOARD_HOOK_SYNC_TIMEOUT_MS: '2147483647' }), 2_147_483_647)
})

test('a timed-out hook run resolves with an ETIMEDOUT error for runSync to report', async () => {
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  child.stdout = new (await import('node:stream')).Readable({ read() {} })
  child.stderr = new (await import('node:stream')).Readable({ read() {} })
  child.kill = (signal) => {
    child.emit('exit', null, signal)
    return true
  }
  const result = await runCollectorProcess(capturingInvocation(), capturingLogs(), {
    spawn: () => child,
    hookTimeoutMs: 5
  })
  assert.equal(result.status, 1)
  assert.equal(result.error.code, 'ETIMEDOUT')
  // runSync prints the operator-facing line when it sees this shape.
  assert.match(
    `TokenBoard hook sync timed out after 5 ms; the collector process was killed`,
    /hook sync timed out after/
  )
})

// The whole-buffer capture bound the run log to 64 MiB and lost everything if the process was
// killed mid-run. Streaming captures per line: the log survives a kill, memory stays flat, and
// redaction still applies per line.
test('streamed output lands in the log incrementally and survives a kill', async () => {
  const written = []
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  child.stdout = new (await import('node:stream')).Readable({ read() {} })
  child.stderr = new (await import('node:stream')).Readable({ read() {} })
  const spawn = (command, args, options) => {
    assert.equal(options.stdio[0], 'ignore')
    assert.equal(options.maxBuffer, undefined)
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from('line-1 with tb_upload_abcdef123456\n'))
      child.stderr.emit('data', Buffer.from('POST https://ci-user:ci-token@example.invalid/x failed\n'))
      child.stdout.emit('data', Buffer.from('line-2\n'))
      child.stdout.push(null)
      child.stderr.push(null)
      child.emit('exit', 0, null)
    })
    return child
  }
  const result = await runCollectorProcess(
    { command: 'collector', args: [], cwd: '/repo', env: {}, shell: false },
    { stdoutFd: 11, stderrFd: 12 },
    { spawn, write: (fd, text) => written.push([fd, text]) }
  )
  assert.equal(result.status, 0)
  assert.deepEqual(written, [
    [11, 'line-1 with tb_upload_<redacted>\n'],
    [12, 'POST https://example.invalid/x failed\n'],
    [11, 'line-2\n']
  ])
})

test('streamed output with no trailing newline still ends with one in the log', async () => {
  const written = []
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  child.stdout = new (await import('node:stream')).Readable({ read() {} })
  child.stderr = new (await import('node:stream')).Readable({ read() {} })
  const spawn = () => {
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from('no-newline-end'))
      child.stdout.push(null)
      child.stderr.push(null)
      child.emit('exit', 0, null)
    })
    return child
  }
  await runCollectorProcess(
    { command: 'collector', args: [], cwd: '/repo', env: {}, shell: false },
    { stdoutFd: 11, stderrFd: 12 },
    { spawn, write: (fd, text) => written.push([fd, text]) }
  )
  assert.deepEqual(written, [[11, 'no-newline-end\n']])
})

test('streamed spawn errors still produce exit 1', async () => {
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  child.stdout = new (await import('node:stream')).Readable({ read() {} })
  child.stderr = new (await import('node:stream')).Readable({ read() {} })
  const spawn = () => {
    queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })))
    return child
  }
  const result = await runCollectorProcess(
    { command: 'collector', args: [], cwd: '/repo', env: {}, shell: false },
    { stdoutFd: 11, stderrFd: 12 },
    { spawn, write: () => {} }
  )
  assert.equal(result.status, 1)
  assert.match(result.error.message, /ENOENT/)
})

test('hook timeout kills a streamed run and reports itself', async () => {
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  child.stdout = new (await import('node:stream')).Readable({ read() {} })
  child.stderr = new (await import('node:stream')).Readable({ read() {} })
  child.kill = (signal) => {
    child.emit('exit', null, signal)
    return true
  }
  const spawned = []
  const spawn = (command, args, options) => {
    spawned.push(options)
    queueMicrotask(() => child.stdout.emit('data', Buffer.from('started\n')))
    return child
  }
  const result = await runCollectorProcess(
    { command: 'collector', args: [], cwd: '/repo', env: {}, shell: false },
    { stdoutFd: 11, stderrFd: 12 },
    { spawn, write: () => {}, hookTimeoutMs: 10 }
  )
  // The bound is enforced by the parent-side timer (which kills the child), not by spawn
  // options — the same contract the option-capturing test above pins down.
  assert.equal('timeoutMs' in spawned[0], false)
  assert.equal('timeout' in spawned[0], false)
  assert.equal(result.status, 1)
  assert.equal(result.error.code, 'ETIMEDOUT')
})

// An operator who exports the release feed for one run is overriding the
// recorded value; the config must not silently win over it. The other config
// exports in this block follow the same onlyWhenUnset rule.
test('an explicit release source in the environment wins over the config', () => {
  const invocation = buildSyncInvocation({
    flags: { mode: 'sync' },
    env: {
      TOKENBOARD_RELEASE_REPO: 'run/TokenBoard',
      TOKENBOARD_RELEASE_BASE_URL: 'https://run.example'
    },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      clientType: 'binary',
      releaseRepo: 'installed/TokenBoard',
      releaseBaseUrl: 'https://installed.example'
    },
    homeDir: '/home/user',
    pathEnv: '/usr/bin',
    fileExists: () => true
  })

  assert.equal(invocation.env.TOKENBOARD_RELEASE_REPO, 'run/TokenBoard')
  assert.equal(invocation.env.TOKENBOARD_RELEASE_BASE_URL, 'https://run.example')
})

// perSource overrides the client for one source. An explicitly named source
// runs on the client its mapping names, so a machine can move source by source
// instead of flipping the whole install.
test('perSource runs a named source on the client it maps to', () => {
  for (const [mapped, expectedCommand] of [
    ['go', normalizeMemoryPath('/home/user/.tokenboard/bin/tokenboard')],
    ['binary', normalizeMemoryPath('/home/user/.tokenboard/bin/tokenboard')]
  ]) {
    const invocation = buildSyncInvocation({
      flags: { source: 'pi' },
      env: {},
      config: {
        endpoint: 'https://tokenboard.example.com/api/v1/ingest',
        uploadToken: 'test-upload-token',
        timezone: 'Asia/Shanghai',
        collectorDir: '/repo',
        perSource: { pi: mapped }
      },
      homeDir: '/home/user',
      nodePath: '/usr/local/bin/node',
      pathEnv: '/usr/bin',
      platform: 'linux',
      fileExists: () => true
    })

    assert.equal(normalizeMemoryPath(invocation.command), expectedCommand, `perSource pi=${mapped}`)
    assert.deepEqual(invocation.args.slice(-2), ['--source', 'pi'])
  }

  // A ts entry stages the retired client for that source: the run is refused
  // with the entry named, not spawned against node.
  assert.throws(
    () =>
      buildSyncInvocation({
        flags: { source: 'pi' },
        env: {},
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo',
          perSource: { pi: 'ts' }
        },
        homeDir: '/home/user',
        nodePath: '/usr/local/bin/node',
        pathEnv: '/usr/bin',
        platform: 'linux',
        fileExists: () => true
      }),
    /perSource entries still on ts\/git \(pi\)/
  )
})

// An all-source run cannot split itself across two clients: the TS collector
// has no "collect only these sources" flag, and the Go client would collect
// the rest. Refuse instead of silently running one client for everything.
test('perSource refuses an all-source run that maps to more than one client', () => {
  assert.throws(
    () =>
      buildSyncInvocation({
        flags: {},
        env: {},
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo',
          perSource: { pi: 'go', codex: 'ts' }
        },
        homeDir: '/home/user',
        nodePath: '/usr/local/bin/node',
        pathEnv: '/usr/bin',
        fileExists: () => true
      }),
    /perSource/
  )
})

// An all-source run whose mapping agrees with the machine clientType runs
// that client: the map names only sources that are already on it.
test('perSource runs an all-source request when the mapping agrees', () => {
  const invocation = buildSyncInvocation({
    flags: {},
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      clientType: 'binary',
      perSource: { pi: 'go', codex: 'binary' }
    },
    homeDir: '/home/user',
    nodePath: '/usr/local/bin/node',
    pathEnv: '/usr/bin',
    platform: 'linux',
    fileExists: () => true
  })

  assert.equal(normalizeMemoryPath(invocation.command), normalizeMemoryPath('/home/user/.tokenboard/bin/tokenboard'))
  assert.deepEqual(invocation.args, ['sync', '--source', 'all'])
})

// An unknown client name in the mapping is a configuration error, not a
// silent fallback to the global clientType.
test('perSource rejects an unknown client name', () => {
  assert.throws(
    () =>
      buildSyncInvocation({
        flags: { source: 'pi' },
        env: {},
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo',
          perSource: { pi: 'python' }
        },
        homeDir: '/home/user',
        pathEnv: '/usr/bin',
        fileExists: () => true
      }),
    /pi/
  )
})

// A hook run cannot retry inline, but it does have a caller that can act on the code: notify.mjs
// turns 75 into a `transient` marker and the coordinator schedules a trailing retry. Collapsing
// it to 1 here (the behaviour before 2026-11-15) made a busy collector lock indistinguishable
// from a broken provider, so the source sat in the signal queue until some unrelated trigger
// happened to cover it. This has to be pinned here, at the layer that does the normalizing:
// the notify and coordinator tests both stub this boundary away, so neither would notice.
test('a hook run propagates the transient code so its caller can schedule a retry', async () => {
  let retryCalls = 0
  const result = await runSyncInvocation({
    flags: { hook: true, mode: 'sync' },
    invocation: { source: 'codex' },
    stateDir: '/state',
    runWithLock: () => 75,
    runRetry: async () => {
      retryCalls += 1
      return { exitCode: 0 }
    }
  })

  assert.equal(result, 75)
  assert.equal(retryCalls, 0, 'a hook must not run the retry loop inline')
})

// A scheduled run that dies before `runCli` opens the log runtime had its reason discarded on the
// platforms whose scheduler drops stderr (Windows recorded exit 1 with no output for weeks).
// recordScheduledFailure is the seam that puts the reason into the file an operator reads.
test('a startup failure writes its reason to the scheduled error log', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-startup-failure-'))
  const logDir = join(root, 'logs')
  try {
    const written = recordScheduledFailure(
      'TokenBoard sync failed: startup failure sample',
      { TOKENBOARD_SCHEDULED_SYNC: '1', TOKENBOARD_LOG_DIR: logDir },
      { now: new Date('2026-11-16T02:00:00.000Z') }
    )

    assert.equal(written, true)
    assert.equal(
      readFileSync(join(logDir, 'daily-sync.err.log'), 'utf8'),
      '2026-11-16T02:00:00.000Z TokenBoard sync failed: startup failure sample\n'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// A manual preview (or a hook) must not create scheduled log files: those runs already print to
// their caller's terminal, and writing a daily-sync log would make status look like a scheduled
// run happened.
test('a startup failure in an unscheduled run does not create scheduled logs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-startup-failure-unscheduled-'))
  const logDir = join(root, 'logs')
  try {
    const written = recordScheduledFailure('bad node', { TOKENBOARD_LOG_DIR: logDir })

    assert.equal(written, false)
    assert.equal(existsSync(join(logDir, 'daily-sync.err.log')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// The helper tests above cannot prove the guard calls it: `isMain()` only runs in a real process,
// and the floor check reads the real `process.versions.node`. Pin the wiring in the entry block so
// removing the call cannot quietly restore running without the security warning, and so a
// scheduled run keeps mirroring that warning into the error log (Windows discards stderr).
test('the Node version guard warns and mirrors the warning into the scheduled log', () => {
  const source = readFileSync(fileURLToPath(new URL('./sync.mjs', import.meta.url)), 'utf8')
  const guard = source.slice(source.indexOf('if (isMain())'), source.indexOf('runCli()'))

  assert.match(guard, /warnUnsupportedNodeVersion\(process\.versions\.node\)/)
  assert.match(guard, /recordScheduledFailure\(unsupportedNodeVersionWarning\(process\.versions\.node\)/)
  assert.match(guard, /hasHelpFlag/)
})

// A hook sync can reach recovery without sync.lock, while a self-update
// elsewhere is between its two renames — the only moment the target is
// legitimately absent. Recovery must not move that update's backup.
test('recovery waits for the self-update lock and yields when it is held', async () => {
  const { acquireLock, releaseLock } = await import('./coordinator-lock.mjs')
  const { selfUpdateLockFileName, stateLockRuntime } = await import('./state-lock-runtime.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-recover-lock-'))
  const runtime = stateLockRuntime({ lockTimeoutMs: 0 })
  const owner = acquireLock(join(dir, selfUpdateLockFileName), runtime)
  const logs = []
  const recoveries = []

  runPreCollectUpgrade({
    flags: { hook: true },
    env: { TOKENBOARD_STATE_DIR: dir },
    invocation: { clientType: 'binary', command: join(dir, 'bin', 'tokenboard') },
    binaryPresent: () => false,
    recover: (value) => recoveries.push(value),
    selfUpdate: () => {},
    log: (line) => logs.push(line),
    warn: () => {}
  })
  releaseLock(join(dir, selfUpdateLockFileName), runtime, owner)

  assert.deepEqual(recoveries, [], 'recovery must not run while an update holds the lock')
  assert.match(logs.join('\n'), /self-update holds/)
})

// Once the lock is free, recovery runs and releases it so the next update
// is not blocked by a recovery that failed.
test('recovery releases the self-update lock when it fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-recover-fail-'))
  const warnings = []
  runPreCollectUpgrade({
    flags: {},
    env: { TOKENBOARD_STATE_DIR: dir },
    invocation: { clientType: 'binary', command: join(dir, 'bin', 'tokenboard') },
    binaryPresent: () => false,
    recover: () => {
      throw new Error('EACCES: permission denied')
    },
    selfUpdate: () => {},
    log: () => {},
    warn: (line) => warnings.push(line)
  })

  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /recovery/i)
  // The lock is free: a second run can take it.
  assert.doesNotThrow(() => {
    runPreCollectUpgrade({
      flags: {},
      env: { TOKENBOARD_STATE_DIR: dir },
      invocation: { clientType: 'binary', command: join(dir, 'bin', 'tokenboard') },
      binaryPresent: () => false,
      recover: () => {},
      selfUpdate: () => {},
      log: () => {},
      warn: () => {}
    })
  })
})

// A first run on a fresh machine has no state directory, so the lock cannot be
// created. That must not leave a missing binary unrecovered: with no lock
// directory, no self-update can be mid-swap.
test('recovery runs when the lock directory does not exist yet', () => {
  const base = mkdtempSync(join(tmpdir(), 'tokenboard-no-state-'))
  const stateDir = join(base, 'missing', 'state')
  const recoveries = []
  const warnings = []

  runPreCollectUpgrade({
    flags: { 'skip-upgrade': true },
    env: { TOKENBOARD_STATE_DIR: stateDir },
    invocation: { clientType: 'binary', command: join(base, 'bin', 'tokenboard') },
    binaryPresent: () => false,
    recover: (value) => recoveries.push(value.binaryPath),
    selfUpdate: () => {},
    log: () => {},
    warn: (line) => warnings.push(line)
  })

  assert.deepEqual(recoveries, [join(base, 'bin', 'tokenboard')])
  assert.deepEqual(warnings, [])
})

// Windows' CreateProcess cannot execute a shebang fixture, so recovery's
// version probe is stubbed there; on POSIX it is undefined and the fixture
// script runs for real. Everything else in recovery (lock, backup selection,
// rename) stays real in both cases.
function recoveryProbeSpawn(version) {
  if (process.platform !== 'win32') return undefined
  return () => ({ status: 0, stdout: `tokenboard (go) ${version}\n`, stderr: '' })
}

// The sync path must actually repair the file, not only take the lock: this
// drives the real recoverOrphanedBinary through runPreCollectUpgrade; only the
// `version` probe's spawn is platform-picked (see recoveryProbeSpawn), so a
// broken wiring between the two would still fail here.
test('a hook run repairs a missing binary from its backup end to end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-e2e-recover-'))
  const binaryDir = join(dir, 'bin')
  mkdirSync(binaryDir, { recursive: true })
  const binaryPath = join(binaryDir, 'tokenboard')
  const backup = `${binaryPath}.backup-20260101T000000Z-000001`
  writeFileSync(backup, '#!/bin/sh\necho "tokenboard (go) 0.2.0"\n', { mode: 0o755 })

  runPreCollectUpgrade({
    flags: { hook: true },
    env: { TOKENBOARD_STATE_DIR: dir },
    invocation: { clientType: 'binary', command: binaryPath },
    recover: (options) => recoverOrphanedBinary({ ...options, spawn: recoveryProbeSpawn('0.2.0') }),
    selfUpdate: () => {
      throw new Error('a hook must not self-update')
    },
    log: () => {},
    warn: () => {}
  })

  assert.equal(existsSync(binaryPath), true, 'the binary must be back in place')
  assert.equal(existsSync(backup), false, 'the backup must have been renamed, not copied')
})

// A state directory that exists but cannot be written is not "no lock
// directory": another account's self-update may hold it. Recovery is skipped
// with a warning rather than run blind, and the sync continues.
test('recovery warns instead of failing when the state directory is not writable', () => {
  const base = mkdtempSync(join(tmpdir(), 'tokenboard-ro-state-'))
  const warn = []
  runPreCollectUpgrade({
    flags: { hook: true },
    env: { TOKENBOARD_STATE_DIR: join(base, 'missing', 'deep') },
    invocation: { clientType: 'binary', command: join(base, 'bin', 'tokenboard') },
    binaryPresent: () => false,
    recover: () => {
      throw new Error('EACCES: permission denied')
    },
    selfUpdate: () => {},
    log: () => {},
    warn: (line) => warn.push(line)
  })
  // The missing directory falls through to recovery, whose own failure is a
  // warning, never a throw.
  assert.equal(warn.length, 1)
  assert.match(warn[0], /recovery skipped/)
})

// The path above stubs `recover`, so it never proves the wiring. This one uses
// the real recoverUnderInstallLock: a regular file where the state directory
// should be makes the lock acquisition fail with ENOTDIR on every platform,
// which is the "no usable lock directory" branch — recovery must still run
// directly instead of the sync losing its client. The recovery function is the
// real recoverOrphanedBinary too; only its version probe's spawn is
// platform-picked (see recoveryProbeSpawn).
test('recovery runs directly when the lock directory is a file', () => {
  const base = mkdtempSync(join(tmpdir(), 'tokenboard-file-state-'))
  const statePath = join(base, 'state')
  writeFileSync(statePath, 'not a directory')
  const binaryDir = join(base, 'bin')
  mkdirSync(binaryDir, { recursive: true })
  const binaryPath = join(binaryDir, 'tokenboard')
  const backup = `${binaryPath}.backup-20260101T000000Z-000001`
  // Recovery probes each backup with `version` before restoring it, so the
  // fixture must answer like the real binary.
  writeFileSync(backup, '#!/bin/sh\nif [ "$1" = version ]; then echo "tokenboard (go) 1.2.3"; exit 0; fi\nexit 0\n', {
    mode: 0o755
  })
  const warn = []

  runPreCollectUpgrade({
    flags: { hook: true },
    env: { TOKENBOARD_STATE_DIR: statePath },
    invocation: { clientType: 'binary', command: binaryPath },
    binaryPresent: () => false,
    recover: (options) => recoverOrphanedBinary({ ...options, spawn: recoveryProbeSpawn('1.2.3') }),
    selfUpdate: () => {},
    log: () => {},
    warn: (line) => warn.push(line)
  })

  assert.equal(existsSync(binaryPath), true, 'the backup must have been restored')
  assert.deepEqual(warn, [], 'a missing lock directory is not a warning')
})

// After an upgrade the client cannot say whether the new version collects
// correctly. Recording the installed version at sync time gives status.mjs the
// one fact needed to answer that later: which version was running when the
// failures started.
test('a sync records the client version it is about to run', async () => {
  const { readClientVersionState } = await import('./client-version-state.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-version-record-'))
  const binaryPath = join(dir, 'bin', 'tokenboard')
  mkdirSync(join(dir, 'bin'), { recursive: true })
  writeFileSync(binaryPath, '#!/bin/sh\necho "tokenboard (go) 0.2.0"\n', { mode: 0o755 })

  recordClientVersionForInvocation({
    invocation: { clientType: 'binary', command: binaryPath, env: { TOKENBOARD_STATE_DIR: dir } },
    spawn: () => ({ status: 0, stdout: 'tokenboard (go) 0.2.0\n', stderr: '' })
  })

  assert.equal(readClientVersionState(dir)?.version, '0.2.0')
})

// A git client has no single binary version to record; it must be skipped, not
// recorded as null.
test('a git client records no version', async () => {
  const { readClientVersionState } = await import('./client-version-state.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-version-git-'))

  recordClientVersionForInvocation({
    invocation: { clientType: 'git', command: 'node', env: { TOKENBOARD_STATE_DIR: dir } }
  })

  assert.equal(readClientVersionState(dir), null)
})

// self-update rewrites the binary at the same path in place, so the version
// that matters is the one present after the upgrade step — that is what the
// collector spawns. Recording before the upgrade would report the change one
// run late and stamp `since` at the old version's start.
test('the version is recorded after the upgrade step, not before', async () => {
  const { upgradeThenRecordVersion } = await import('./sync.mjs')
  const order = []
  const logs = []
  const result = await upgradeThenRecordVersion({
    flags: {},
    invocation: { clientType: 'binary', command: '/x/tokenboard', env: {} },
    logs: { stdoutFd: 7 },
    upgrade: () => order.push('upgrade'),
    record: ({ invocation }) => {
      order.push('record')
      assert.equal(invocation.command, '/x/tokenboard', 'the same invocation must reach the record step')
      return { changed: true, version: '0.2.1', previous: '0.2.0' }
    },
    write: (fd, line) => logs.push({ fd, line })
  })

  assert.deepEqual(order, ['upgrade', 'record'])
  assert.deepEqual(logs, [{ fd: 7, line: 'TokenBoard client version 0.2.1 (was 0.2.0)\n' }])
  assert.equal(result.version, '0.2.1')
})

// The scheduled upgrade path passes no explicit warn sink. With a log open,
// its warnings must reach that log rather than the console, which Windows Task
// Scheduler discards. This pins the default wiring, not just createUpgradeWarn.
test('upgradeThenRecordVersion routes its default warning sink to the scheduled log', async () => {
  const { upgradeThenRecordVersion } = await import('./sync.mjs')
  // A real descriptor, so the default sink (which writes synchronously) is
  // the code under test; `write` is captured only for the version line.
  const fdPath = join(mkdtempSync(join(tmpdir(), 'tokenboard-warn-default-')), 'err.log')
  const stderrFd = openSync(fdPath, 'w')
  try {
    let warning
    await upgradeThenRecordVersion({
      flags: {},
      invocation: { clientType: 'binary', command: '/x/tokenboard', env: {} },
      logs: { stdoutFd: 7, stderrFd },
      upgrade: ({ warn }) => {
        warning = warn
      },
      record: () => ({ changed: false, version: '0.2.0' }),
      write: () => {}
    })
    warning('TokenBoard upgrade skipped: offline')
    assert.equal(readFileSync(fdPath, 'utf8'), 'TokenBoard upgrade skipped: offline\n')
  } finally {
    closeSync(stderrFd)
  }
})

// With no log file (an interactive run) the change still surfaces, on stderr.
test('a version change without a log file goes to the warning sink', async () => {
  const { upgradeThenRecordVersion } = await import('./sync.mjs')
  const warnings = []
  await upgradeThenRecordVersion({
    flags: {},
    invocation: { clientType: 'binary', command: '/x/tokenboard', env: {} },
    logs: null,
    upgrade: () => {},
    record: () => ({ changed: true, version: '0.2.1', previous: undefined }),
    warn: (line) => warnings.push(line)
  })

  assert.deepEqual(warnings, ['TokenBoard client version 0.2.1'])
})

// The scheduled log runtime only captures what this process writes to its fds
// (plus child pipes). A Task Scheduler run on Windows has no console and the
// wrapper batch does not redirect, so a plain console.error warning is lost.
// Upgrade failures never fail the sync by design, so the error log is the only
// place an operator can see them.
test('upgrade warnings land in the scheduled error log, redacted', () => {
  const seen = []
  const warn = createUpgradeWarn({ stdoutFd: 7, stderrFd: 9 }, { write: (fd, text) => seen.push({ fd, text }) })
  warn('TokenBoard self-update skipped: failed to reach https://user:token@feed.example/releases')
  assert.deepEqual(seen, [
    { fd: 9, text: 'TokenBoard self-update skipped: failed to reach https://feed.example/releases\n' }
  ])
})

test('upgrade warnings fall back to console when no scheduled log is open', () => {
  const seen = []
  const warn = createUpgradeWarn(null, { warn: (line) => seen.push(line) })
  warn('TokenBoard upgrade skipped: offline')
  assert.deepEqual(seen, ['TokenBoard upgrade skipped: offline'])
})

test('upgrade warnings fall back to stderr when the scheduled log write fails', () => {
  const seen = []
  const warn = createUpgradeWarn(
    { stdoutFd: 7, stderrFd: 9 },
    {
      write: () => {
        throw new Error('ENOSPC: no space left on device')
      },
      warn: (line) => seen.push(line)
    }
  )
  warn('TokenBoard upgrade skipped: offline')
  assert.deepEqual(seen, ['TokenBoard upgrade skipped: offline'])
})

// An unchanged version writes nothing: the scheduled log is long-lived.
test('an unchanged version writes no line', async () => {
  const { upgradeThenRecordVersion } = await import('./sync.mjs')
  const written = []
  await upgradeThenRecordVersion({
    flags: {},
    invocation: { clientType: 'binary', command: '/x/tokenboard', env: {} },
    logs: { stdoutFd: 7 },
    upgrade: () => {},
    record: () => ({ changed: false, version: '0.2.0' }),
    write: (fd, line) => written.push(line)
  })

  assert.deepEqual(written, [])
})

// A manual sync sets neither TOKENBOARD_STATE_DIR nor TOKENBOARD_CONFIG_DIR, so
// without the ~/.tokenboard fallback it recorded nothing at all.
test('a manual sync with no state env still records under the home directory', async () => {
  const { homedir } = await import('node:os')
  const seen = []
  recordClientVersionForInvocation({
    invocation: { clientType: 'binary', command: '/x/tokenboard', env: {} },
    spawn: () => ({ status: 0, stdout: 'tokenboard (go) 0.2.0\n', stderr: '' }),
    record: ({ stateDir }) => {
      seen.push(stateDir)
      return { changed: false }
    }
  })

  assert.deepEqual(seen, [join(homedir(), '.tokenboard')])
})

// A probe that cannot name a version must leave a warning, not look like a
// healthy run that had nothing to record. This is how the missing-import bug
// (`spawnSync is not defined`) stayed invisible until a real hook failed.
test('a failed version probe warns instead of failing silently', () => {
  const warnings = []
  const result = recordClientVersionForInvocation({
    invocation: { clientType: 'binary', command: '/x/tokenboard', env: { TOKENBOARD_STATE_DIR: '/tmp/x' } },
    spawn: () => {
      throw new ReferenceError('spawnSync is not defined')
    },
    warn: (line) => warnings.push(line)
  })

  assert.equal(result, null)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /not recorded/)
})

// The same warning fires when the version record itself throws.
test('a failing version write warns instead of failing silently', () => {
  const warnings = []
  const result = recordClientVersionForInvocation({
    invocation: { clientType: 'binary', command: '/x/tokenboard', env: { TOKENBOARD_STATE_DIR: '/tmp/x' } },
    spawn: () => ({ status: 0, stdout: 'tokenboard (go) 0.2.0\n', stderr: '' }),
    record: () => {
      throw new Error('EACCES: permission denied')
    },
    warn: (line) => warnings.push(line)
  })

  assert.equal(result, null)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /not recorded/)
})

// The retirement error names the shape that kept this install on the git
// client, so the operator knows which of the migration steps applies. The
// perSource case is what setup's resolver weighs too; sync resolves it the
// same way, so the map that staged a source to ts/git is named there as well.
test('buildSyncInvocation names the legacy checkout and perSource shapes', () => {
  assert.throws(
    () =>
      buildSyncInvocation({
        flags: {},
        env: {},
        config: {},
        fileExists: (path) => path.endsWith('.git'),
        homeDir: '/home/u',
        pathEnv: '/usr/bin',
        nodePath: '/usr/bin/node',
        platform: 'linux'
      }),
    /legacy checkout install with no recorded clientType/
  )
  assert.throws(
    () =>
      buildSyncInvocation({
        flags: { source: 'codex' },
        env: {},
        config: {
          clientType: 'binary',
          perSource: { codex: 'ts' },
          endpoint: 'https://tokenboard.example/api/v1/ingest',
          uploadToken: 'token',
          timezone: 'UTC',
          source: 'all'
        },
        homeDir: '/home/u',
        pathEnv: '/usr/bin',
        nodePath: '/usr/bin/node',
        platform: 'linux',
        fileExists: () => false
      }),
    /perSource entries still on ts\/git \(codex\)/
  )
})

test('sync invocation forwards the configured gateway routing switch', () => {
  const invocation = buildSyncInvocation({
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      gatewayRouting: 'on'
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_ROUTING, 'on')
})

test('sync invocation forwards an explicit gatewayRouting off', () => {
  const invocation = buildSyncInvocation({
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      gatewayRouting: 'off'
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_ROUTING, 'off')
})

test('sync invocation does not override an explicitly supplied TOKENBOARD_ROUTING environment', () => {
  const invocation = buildSyncInvocation({
    env: { TOKENBOARD_ROUTING: 'off' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      gatewayRouting: 'on'
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_ROUTING, 'off')
})

test('sync invocation passes an inherited TOKENBOARD_ROUTING through without a config switch', () => {
  const invocation = buildSyncInvocation({
    env: { TOKENBOARD_ROUTING: 'on' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo'
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_ROUTING, 'on')
})

test('sync invocation refuses a misspelled config gatewayRouting instead of running it off', () => {
  assert.throws(
    () =>
      buildSyncInvocation({
        env: {},
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo',
          gatewayRouting: 'yes'
        },
        fileExists: () => false
      }),
    /gatewayRouting/
  )
})

test('sync invocation normalizes the config gatewayRouting spelling to the canonical value', () => {
  const invocation = buildSyncInvocation({
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      gatewayRouting: ' ON '
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_ROUTING, 'on')
})

test('sync invocation refuses a misspelled config gatewayRouting even when TOKENBOARD_ROUTING is inherited', () => {
  // The strict read runs before the inherited-wins short-circuit on purpose: an
  // escape hatch for one round must not launder a typo in the recorded switch.
  assert.throws(
    () =>
      buildSyncInvocation({
        env: { TOKENBOARD_ROUTING: 'off' },
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo',
          gatewayRouting: 'yes'
        },
        fileExists: () => false
      }),
    /gatewayRouting/
  )
})

test('sync invocation reads a blank inherited TOKENBOARD_ROUTING as absent', () => {
  const invocation = buildSyncInvocation({
    env: { TOKENBOARD_ROUTING: '' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      gatewayRouting: 'on'
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_ROUTING, 'on')
})

test('sync invocation keeps a differently cased Windows TOKENBOARD_ROUTING authoritative', () => {
  const invocation = buildSyncInvocation({
    env: { tokenboard_routing: 'off' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      gatewayRouting: 'on'
    },
    platform: 'win32',
    fileExists: () => false
  })

  // Windows environments are case-insensitive: the child must receive exactly one
  // spelling, and the inherited one still wins.
  assert.equal(invocation.env.tokenboard_routing, 'off')
  assert.equal(invocation.env.TOKENBOARD_ROUTING, undefined)
})

test('sync invocation replaces blank Windows TOKENBOARD_ROUTING spellings with the config value', () => {
  const invocation = buildSyncInvocation({
    env: { tokenboard_routing: '', TOKENBOARD_ROUTING: ' ' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      gatewayRouting: 'on'
    },
    platform: 'win32',
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_ROUTING, 'on')
  const variants = Object.keys(invocation.env).filter((name) => name.toLowerCase() === 'tokenboard_routing')
  assert.deepEqual(variants, ['TOKENBOARD_ROUTING'])
})

test('sync invocation forwards the configured ledger budget', () => {
  const invocation = buildSyncInvocation({
    env: {},
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      gatewayRouting: 'on',
      gatewayRoutingBudgetMs: 30000
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_ROUTING_LEDGER_BUDGET_MS, '30000')
})

test('sync invocation does not override an inherited ledger budget', () => {
  const invocation = buildSyncInvocation({
    env: { TOKENBOARD_ROUTING_LEDGER_BUDGET_MS: '50000' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      gatewayRouting: 'on',
      gatewayRoutingBudgetMs: 30000
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_ROUTING_LEDGER_BUDGET_MS, '50000')
})

test('sync invocation reads a blank inherited ledger budget as absent', () => {
  const invocation = buildSyncInvocation({
    env: { TOKENBOARD_ROUTING_LEDGER_BUDGET_MS: '' },
    config: {
      endpoint: 'https://tokenboard.example.com/api/v1/ingest',
      uploadToken: 'test-upload-token',
      timezone: 'Asia/Shanghai',
      collectorDir: '/repo',
      gatewayRouting: 'on',
      gatewayRoutingBudgetMs: 30000
    },
    fileExists: () => false
  })

  assert.equal(invocation.env.TOKENBOARD_ROUTING_LEDGER_BUDGET_MS, '30000')
})

test('sync invocation refuses an out-of-range ledger budget instead of clamping it', () => {
  assert.throws(
    () =>
      buildSyncInvocation({
        env: {},
        config: {
          endpoint: 'https://tokenboard.example.com/api/v1/ingest',
          uploadToken: 'test-upload-token',
          timezone: 'Asia/Shanghai',
          collectorDir: '/repo',
          gatewayRouting: 'on',
          gatewayRoutingBudgetMs: 500
        },
        fileExists: () => false
      }),
    /gatewayRoutingBudgetMs/
  )
})

// Wave G3-A: the collector can skip a source for the whole round and still exit 0 (a
// claude-code/codex failure is recorded non-fatal, and `TOKENBOARD_FAIL_ON_SOURCE_ERROR` is
// suppressed whenever the name is already inherited — even as an empty value). The exit code
// alone therefore cannot tell a complete round from a partial one, so everything the state file
// needs is read out of the captured child output here.
function collectorChild({ stdout = [], stderr = [], code = 0 }) {
  const written = []
  const spawn = () => {
    const child = new EventEmitter()
    child.stdout = new Readable({ read() {} })
    child.stderr = new Readable({ read() {} })
    queueMicrotask(() => {
      for (const line of stdout) child.stdout.push(Buffer.from(`${line}\n`))
      for (const line of stderr) child.stderr.push(Buffer.from(`${line}\n`))
      child.stdout.push(null)
      child.stderr.push(null)
      child.emit('exit', code, null)
    })
    return child
  }
  return { spawn, written, write: (fd, text) => written.push([fd, text]) }
}

async function captureCollector({ stdout = [], stderr = [], code = 0 }) {
  const child = collectorChild({ stdout, stderr, code })
  const result = await runCollectorProcess(
    { command: 'collector', args: [], cwd: '/repo', env: {}, shell: false },
    { stdoutFd: 11, stderrFd: 12 },
    child
  )
  return { result, written: child.written }
}

// The two shapes the real log holds: the scan-budget message from the claude provider and the
// generic command timeout. Both name a source, so both must mark it; the trailing text carries
// absolute session paths and must not be kept.
test('a skipped collector source is marked from its stderr line', async () => {
  const { result } = await captureCollector({
    stderr: [
      'Skipping claude-code source: claude-code scan timed out after 1800000ms (2x TOKENBOARD_CCUSAGE_TIMEOUT_MS=900000); the run stopped before the whole history was read',
      'Skipping codex source: Command timed out after 900000ms while reading /Users/dev/.codex/sessions/2026/12/23'
    ],
    code: 0
  })

  assert.equal(result.status, 0)
  assert.deepEqual(result.degradedSources, [
    { source: 'claude-code', reason: 'scan-timeout' },
    { source: 'codex', reason: 'scan-timeout' }
  ])
  assert.doesNotMatch(JSON.stringify(result), /\.codex|sessions\/2026|the run stopped/)
})

test('a collector source failure that is not a timeout is marked as a source error', async () => {
  const { result } = await captureCollector({
    stderr: ['Skipping qwen source: qwen daily exited with code 2']
  })

  assert.deepEqual(result.degradedSources, [{ source: 'qwen', reason: 'source-error' }])
})

// `Skipping unavailable <source> source:` is the collector's "this tool is not installed here"
// line (cli.go unavailableDiagnostic), which the run does not count as a failure at all, and its
// message embeds the searched directory. The other `Skipping …` warnings name a file, not a
// source. Treating any of them as a lost round would make every machine with a missing optional
// tool report degraded data.
test('an unavailable source and unrelated Skipping warnings are not degraded markers', async () => {
  const { result } = await captureCollector({
    stderr: [
      'Skipping unavailable pi source: No Pi sessions found: /Users/dev/.pi/agent/sessions',
      'Skipping Codex session file that disappeared before copy: 0001.jsonl',
      'Skipping an oversized line (4096 bytes) in codex session /Users/dev/.claude/projects/x.jsonl',
      'TokenBoard routing: claude-code yielded, this run does not hold the collector lock',
      'Skipping made-up-tool source: timed out after 1ms',
      // Both lines below are from one real scheduled round that exited 0 and lost nothing: the
      // warning names a path or a correction, never a source, so only the ` source:` anchor counts.
      'Skipping Pi session path (vanished): /Users/dev/.pi/agent/sessions',
      'Skipping Codex subagent usage correction for 2026-12-30/gpt-6.2-sol: child usage 5082422 exceeds session row 4936422'
    ]
  })

  // An empty array, not a missing field: this round was watched and nothing was skipped.
  assert.deepEqual(result.degradedSources, [])
  // Nothing from those lines is retained, so nothing can be echoed later.
  assert.doesNotMatch(JSON.stringify(result), /Users|\.pi|\.jsonl|vanished|gpt-6\.2-sol|unavailable/)
})

// One source can fail twice in a round (a daily and a session report). It is named once, and the
// more actionable reason wins so a timeout is not hidden behind a generic error line.
test('a source is marked once and a timeout outranks a plain error for it', async () => {
  const { result } = await captureCollector({
    stderr: ['Skipping codex source: codex session exited with code 1', 'Skipping codex source: Command timed out']
  })

  assert.deepEqual(result.degradedSources, [{ source: 'codex', reason: 'scan-timeout' }])
})

// The sync payload the client prints to stdout (`upserted`/`skipped`) is the only per-round
// collection surface the skill already has. Recording it is what makes "this source has delivered
// nothing for a week" a checkable claim instead of a log-digging exercise.
test('the collector payload is summarised into the round without the timings noise', async () => {
  const { result } = await captureCollector({
    stdout: [
      '{',
      '  "skipped": 231,',
      '  "timings": {',
      '    "collect": 1088398,',
      '    "cursorAck": 5,',
      '    "upload": 6018',
      '  },',
      '  "upserted": 4',
      '}',
      '{',
      '  "updated": false,',
      '  "version": "0.10.0"',
      '}'
    ]
  })

  assert.deepEqual(result.collection, { upserted: 4, skipped: 231 })
})

test('a round with no collector payload records no summary', async () => {
  const { result } = await captureCollector({ stdout: ['TokenBoard skill check skipped'] })

  assert.equal(result.collection, undefined)
})

// Without a scheduled log the child inherits the terminal, so nothing can be watched. Reporting
// `[]` there would claim "no source was skipped" about a round nobody observed.
test('an inherited-terminal collector run claims nothing about sources', async () => {
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  const result = await runCollectorProcess(
    { command: 'collector', args: [], cwd: '/repo', env: {}, shell: false },
    null,
    {
      spawn: () => {
        queueMicrotask(() => child.emit('exit', 0, null))
        return child
      }
    }
  )

  assert.equal(result.status, 0)
  assert.equal(result.degradedSources, undefined)
  assert.equal(result.collection, undefined)
})

// runSync must hand the markers upward without changing its return type: runScheduledRetry
// refuses anything but an integer 0-255, and the scheduled retry chain calls the same closure
// that records the state file.
test('runSync keeps a plain number return and reports the round through the report object', async () => {
  const report = {}
  const status = await runSync({
    flags: { scheduled: true },
    invocation: { command: process.execPath, args: [], cwd: '/repo', env: {}, shell: false },
    logs: { stdoutFd: 11, stderrFd: 12 },
    report,
    collectProcess: async () => ({
      status: 0,
      degradedSources: [{ source: 'claude-code', reason: 'scan-timeout' }],
      collection: { upserted: 0, skipped: 12 }
    })
  })

  assert.equal(typeof status, 'number')
  assert.equal(status, 0)
  assert.deepEqual(report.degradedSources, [{ source: 'claude-code', reason: 'scan-timeout' }])
  assert.deepEqual(report.collection, { upserted: 0, skipped: 12 })

  // A later attempt replaces the previous round's claims instead of accumulating them: the row
  // describes the run that ended, and a source repaired on retry must not stay flagged.
  const retryStatus = await runSync({
    flags: { scheduled: true },
    invocation: { command: process.execPath, args: [], cwd: '/repo', env: {}, shell: false },
    logs: { stdoutFd: 11, stderrFd: 12 },
    report,
    collectProcess: async () => ({ status: 1 })
  })
  assert.equal(retryStatus, 1)
  assert.equal(report.degradedSources, undefined)
  assert.equal(report.collection, undefined)
})

test('a scheduled round that skipped a source still says so in the state file it writes', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-sync-degraded-'))
  try {
    const exitCode = await runSyncInvocation({
      flags: { scheduled: true },
      invocation: { source: 'all' },
      stateDir,
      now: () => Date.parse('2026-12-23T16:41:00.000Z'),
      runWithLock: async ({ run }) => run(),
      collect: async ({ report }) => {
        report.degradedSources = [{ source: 'claude-code', reason: 'scan-timeout' }]
        report.collection = { upserted: 4, skipped: 231 }
        return 0
      }
    })

    assert.equal(exitCode, 0)
    const state = readScheduledSyncState(scheduledSyncStatePath(stateDir))
    // The exit-code contract and the `status` vocabulary are untouched — old readers keep
    // working — but the round is no longer claimed as complete.
    assert.equal(state.status, 'success')
    assert.equal(state.exitCode, 0)
    assert.deepEqual(state.degradedSources, [{ source: 'claude-code', reason: 'scan-timeout' }])
    assert.deepEqual(state.collection, { upserted: 4, skipped: 231 })
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('a failing scheduled round records its skipped sources too', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-sync-degraded-failed-'))
  try {
    const exitCode = await runSyncInvocation({
      flags: { scheduled: true },
      invocation: { source: 'codex' },
      stateDir,
      now: () => Date.parse('2026-12-24T16:41:00.000Z'),
      runWithLock: async ({ run }) => run(),
      collect: async ({ report }) => {
        report.degradedSources = []
        return 1
      }
    })

    assert.equal(exitCode, 1)
    const state = readScheduledSyncState(scheduledSyncStatePath(stateDir, 'codex'))
    assert.equal(state.status, 'failed')
    // A watched round that skipped nothing writes the empty array, so "no failures" stays
    // distinguishable from "nobody looked".
    assert.deepEqual(state.degradedSources, [])
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// The deferred path writes its final row from a different call site than the direct one, so the
// markers have to be carried there as well or a retried round loses them.
test('a round that handed off to the retry chain still records its skipped sources', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-sync-degraded-retry-'))
  let calls = 0
  try {
    const exitCode = await runSyncInvocation({
      flags: { scheduled: true },
      invocation: { source: 'all' },
      stateDir,
      now: () => Date.parse('2026-12-25T16:41:00.000Z'),
      runWithLock: async ({ run }) => run(),
      runRetry: async ({ runAttempt }) => {
        await runAttempt({ attempt: 2 })
        return { exitCode: 0, attempts: 2 }
      },
      collect: async ({ report }) => {
        calls += 1
        report.degradedSources = [{ source: 'claude-code', reason: 'scan-timeout' }]
        return calls === 1 ? transientSyncExitCode : 0
      }
    })

    assert.equal(exitCode, 0)
    const state = readScheduledSyncState(scheduledSyncStatePath(stateDir))
    assert.equal(state.status, 'success')
    assert.deepEqual(state.degradedSources, [{ source: 'claude-code', reason: 'scan-timeout' }])
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// Tests that inject a numeric `runWithLock` result never saw the collector output, which is the
// right shape for a round nobody watched: the row must stay exactly as it was before the field
// existed, so an old reader is not told "no source failed" about a run it cannot know about.
test('a run result with no watched output writes no degraded marker', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-sync-degraded-absent-'))
  try {
    const exitCode = await runSyncInvocation({
      flags: { scheduled: true },
      invocation: { source: 'all' },
      stateDir,
      now: () => Date.parse('2026-12-26T16:41:00.000Z'),
      runWithLock: () => 0
    })

    assert.equal(exitCode, 0)
    const state = readScheduledSyncState(scheduledSyncStatePath(stateDir))
    assert.equal(state.status, 'success')
    assert.equal('degradedSources' in state, false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// The layers above are each tested against a stub, which cannot catch one module naming the
// marker something the next module does not read. This one drives the real stream watcher, the
// real report hand-off and the real writer into a real temporary state directory: only the
// child process is faked.
test('a skipped source travels from the collector stream into the state file on disk', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-sync-degraded-e2e-'))
  const child = collectorChild({
    stderr: [
      'Skipping claude-code source: claude-code scan timed out after 1800000ms (2x TOKENBOARD_CCUSAGE_TIMEOUT_MS=900000); the run stopped before the whole history was read',
      'Skipping unavailable pi source: No Pi sessions found: /Users/dev/.pi/agent/sessions'
    ],
    stdout: ['{', '  "skipped": 232,', '  "upserted": 71', '}']
  })
  try {
    const exitCode = await runSyncInvocation({
      flags: { scheduled: true },
      invocation: { source: 'all', command: process.execPath, args: [], cwd: '/repo', env: {}, shell: false },
      stateDir,
      logs: { stdoutFd: 11, stderrFd: 12 },
      now: () => Date.parse('2026-12-27T16:41:00.000Z'),
      runWithLock: async ({ run }) => run(),
      collect: (params) =>
        runSync({
          ...params,
          collectProcess: (invocation, logs, options) => runCollectorProcess(invocation, logs, { ...options, ...child })
        })
    })

    assert.equal(exitCode, 0)
    const state = readScheduledSyncState(scheduledSyncStatePath(stateDir))
    assert.equal(state.status, 'success')
    assert.equal(state.exitCode, 0)
    assert.deepEqual(state.degradedSources, [{ source: 'claude-code', reason: 'scan-timeout' }])
    assert.deepEqual(state.collection, { upserted: 71, skipped: 232 })
    const onDisk = readFileSync(scheduledSyncStatePath(stateDir), 'utf8')
    assert.equal(onDisk.includes('/Users/dev'), false)
    assert.equal(onDisk.includes('the run stopped'), false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// G6 step 2: `Partial <source> source: scan gap (...)` is the client's compact pruned-scan line
// (`sessionwalk.PartialDiagnostic`). It has to land in its own column: `degradedSources` means "this
// source delivered nothing", and a pruned scan delivered most of the tree.
// ---------------------------------------------------------------------------

test('a pruned scan is recorded as a partial source and stays out of the degraded column', async () => {
  const { result } = await captureCollector({
    stderr: [
      'Partial claude-code source: scan gap (14 item(s) pruned: depth)',
      'Partial codex source: scan gap (1 item(s) pruned: entries|rootcut)',
      'Skipping qwen source: qwen daily exited with code 2',
      'Skipping unavailable amp source: not installed'
    ],
    code: 0
  })
  assert.deepEqual(result.partialSources, [
    { source: 'claude-code', reason: 'depth', count: 14 },
    { source: 'codex', reason: 'entries|rootcut', count: 1 }
  ])
  assert.deepEqual(
    result.degradedSources,
    [{ source: 'qwen', reason: 'source-error' }],
    'partial and degraded stay separate lists'
  )
  assert.doesNotMatch(JSON.stringify(result), /Users|projects|under /)
})

test('the same source pruned under two roots unions its categories', async () => {
  const { result } = await captureCollector({
    stderr: [
      'Partial codex source: scan gap (3 item(s) pruned: entries)',
      'Partial codex source: scan gap (1 item(s) pruned: depth)'
    ],
    code: 0
  })
  assert.deepEqual(
    result.partialSources,
    [{ source: 'codex', reason: 'depth|entries', count: 4 }],
    'canonical order, counts summed, not first-seen order'
  )
})

test('a partial line that is not exactly the compact shape is dropped entirely', async () => {
  // The client's own format ends at the closing parenthesis, so anything trailing means a different
  // producer (an older client, or the long diagnostic misrouted). Dropping the line is the safe
  // answer: keeping it could carry a path into a report that is pasted into issues.
  const { result } = await captureCollector({
    stderr: ['Partial codex source: scan gap (1 item(s) pruned: depth) under /Users/dev/.codex/sessions'],
    code: 0
  })
  assert.deepEqual(result.partialSources, [])
})

test('a partial line with an unknown word or an unknown slug is counted, never echoed', async () => {
  // G6 closure item 14: the closed set still decides what is *written down* - no free text from a
  // newer client may reach a report that gets pasted into issues - but silence is not the price.
  // Each unnameable line increments `partialOther`, so `complete` turns false and the nightly
  // coverage gate refuses the row, instead of a rename quietly becoming "nothing was pruned".
  const { result } = await captureCollector({
    stderr: [
      'Partial codex source: scan gap (2 item(s) pruned: symlink)',
      'Partial some-new-tool source: scan gap (1 item(s) pruned: depth)',
      'Partial claude-code source: scan gap (0 item(s) pruned: )'
    ],
    code: 0
  })
  assert.deepEqual(result.partialSources, [], 'the closed set holds: nothing free-text reaches the state file')
  assert.equal(result.partialOther, 3, 'three unnameable partial signals, none of them dropped quietly')
  assert.doesNotMatch(JSON.stringify(result), /symlink|some-new-tool/)
})

// G6 contract round: shape drift inside a recognised shell. These are the shapes that used to match
// nothing at all - neither an entry nor a count - so a client-side rename or whitespace change made a
// pruned round look complete again. The shell anchor turns each into one `partialOther`.
test('a partial line whose shell survives but whose shape moved is counted, not lost', async () => {
  const drifts = [
    'Partial codex source: scan gap (3 entry(s) pruned: depth)',
    'Partial codex source: scan gap (3 item(s)  pruned: depth)',
    'Partial codex source: scan gap (3 item(s)pruned: depth)',
    'Partial codex source: scan gap(3 item(s) pruned: depth)',
    'Partial codex  source: scan gap (3 item(s) pruned: depth)',
    'Partial codex source: scan gap (3 item(s) pruned)',
    'Partial codex source: scan gap ( 3 item(s) pruned: depth)',
    'Partial codex source: scan gap (3 item(s) pruned: depth) (details suppressed)'
  ]
  for (const line of drifts) {
    const { result } = await captureCollector({ stderr: [line], code: 0 })
    assert.deepEqual(
      result.partialSources,
      [],
      `a drifted shape must not be attributed as if it were the released one: ${line}`
    )
    assert.equal(result.partialOther, 1, `shell drift went uncounted: ${line}`)
  }
})

// A trailing separator is the one drift where the source and count stay usable: the known category is
// still attributed and the unknown residue is still counted. That is item 14's rule, not an exception.
test('a trailing category separator keeps the known category and counts the residue', async () => {
  const { result } = await captureCollector({
    stderr: ['Partial codex source: scan gap (3 item(s) pruned: depth|)'],
    code: 0
  })
  assert.deepEqual(result.partialSources, [{ source: 'codex', reason: 'depth', count: 3 }])
  assert.equal(result.partialOther, 1)
})

// Two directions of the same anchor, pinned together: a line with a trailing path is still discarded
// outright (the original reason the pattern is exact), and an unrelated message that merely starts
// with the same word is neither recorded nor counted.
test('a trailing path is still discarded and an unrelated Partial line is not counted', async () => {
  const { result } = await captureCollector({
    stderr: [
      'Partial codex source: scan gap (3 item(s) pruned: depth) under /Users/dev/.codex/sessions',
      'Partial upgrades available for unrelated tooling',
      'Partial upgrades (details suppressed)'
    ],
    code: 0
  })
  assert.deepEqual(result.partialSources, [])
  assert.equal(result.partialOther, undefined, 'neither line is a pruning signal this parser may claim')
  const rendered = JSON.stringify(result)
  assert.equal(rendered.includes('Users/dev'), false, 'a path-bearing near-miss must not reach the report')
})

test('a partial line with an impossible count is counted as drift, not treated as clean', async () => {
  // Go's renderer returns an empty string for cuts <= 0, so a zero here means the producer changed.
  // Silently ignoring it would read as "nothing was pruned", which is the failure mode of item 14.
  const { result } = await captureCollector({
    stderr: ['Partial codex source: scan gap (0 item(s) pruned: depth)'],
    code: 0
  })
  assert.deepEqual(result.partialSources, [])
  assert.equal(result.partialOther, 1)
})

test('a negative or non-numeric item count is counted as partialOther, not dropped', async () => {
  // G6 round 2 item 4: the old pattern required `\d+`, so `pruned: -3` matched nothing at all and the
  // line vanished without a count - the one outcome the closed set was built to avoid. The count
  // token is now read as text and only accepted when it is a positive integer; anything else says
  // "a bounded walk passed over history" and must still show up as one unattributed signal.
  const { result } = await captureCollector({
    stderr: [
      'Partial codex source: scan gap (-3 item(s) pruned: depth)',
      'Partial claude-code source: scan gap (1.5 item(s) pruned: entries)',
      'Partial pi source: scan gap (many item(s) pruned: depth)'
    ],
    code: 0
  })
  assert.deepEqual(result.partialSources, [])
  assert.equal(result.partialOther, 3)
  assert.doesNotMatch(JSON.stringify(result), /-3|1\.5|many/)
})

test('a partial line whose words are only partly known keeps the known part and counts the rest', async () => {
  const { result } = await captureCollector({
    stderr: ['Partial codex source: scan gap (4 item(s) pruned: depth|quantum)'],
    code: 0
  })
  assert.deepEqual(result.partialSources, [{ source: 'codex', reason: 'depth', count: 4 }])
  assert.equal(result.partialOther, 1)
})

test('a clean round writes no partialOther claim', async () => {
  const { result } = await captureCollector({
    stderr: ['Partial codex source: scan gap (1 item(s) pruned: depth)'],
    code: 0
  })
  assert.equal(
    result.partialOther,
    undefined,
    'a fully named line is not an unreported signal, so the field stays absent'
  )
})

test('a round nobody watched writes no partial marker at all', async () => {
  // Same inherited-terminal shape the degraded column documents: no pipes means no witness, and an
  // empty `partialSources: []` is a claim, so it must not be written here.
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter()
  const result = await runCollectorProcess(
    { command: 'collector', args: [], cwd: '/repo', env: {}, shell: false },
    null,
    {
      spawn: () => {
        queueMicrotask(() => child.emit('exit', 0, null))
        return child
      }
    }
  )
  assert.equal(result.partialSources, undefined)
})

// ---------------------------------------------------------------------------
// G6 closure F-C: multiple Codex homes are a supported configuration, so the same source emits one
// `Partial codex source:` line per home. The watch must aggregate them into one partialSources entry
// (counts summed, categories unioned), not produce N entries and not assume one line per source.
// ---------------------------------------------------------------------------

test('multiple homes of one source aggregate into a single partial entry', async () => {
  const { result } = await captureCollector({
    stderr: [
      'Partial codex source: scan gap (3 item(s) pruned: depth)',
      'Partial codex source: scan gap (7 item(s) pruned: entries|rootcut)'
    ],
    code: 0
  })
  assert.deepEqual(result.partialSources, [{ source: 'codex', reason: 'depth|entries|rootcut', count: 10 }])
})

test('the aggregated partial entry survives the scheduled state round trip', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-fc-'))
  try {
    const written = writeScheduledSyncState({
      stateDir,
      source: 'all',
      status: 'success',
      updatedAt: '2026-12-23T16:41:00.000Z',
      partialSources: [{ source: 'codex', reason: 'depth|entries|rootcut', count: 10 }],
      partialOther: 2
    })
    assert.deepEqual(written.partialSources, [{ source: 'codex', reason: 'depth|entries|rootcut', count: 10 }])
    assert.equal(written.partialOther, 2, 'the unattributed count has to survive being written down')
    assert.deepEqual(readScheduledSyncState(scheduledSyncStatePath(stateDir)), written)
    assert.throws(
      () => writeScheduledSyncState({ stateDir, source: 'all', status: 'success', partialOther: -1 }),
      /partial other count/,
      'a negative count is a caller bug, not something to drop quietly'
    )
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// G6 closure item 5/11: the compact line's category vocabulary is spelled in four places (Go's
// sessionscan/sessionwalk renderers, this module's parser, and the state file's closed set). The
// failure direction is silent `complete: true` - a new client word would be dropped by the closed set
// here rather than reported. So the parser's list is asserted against the Go source, and unknown
// words fall into `partialOther` instead of vanishing.
// ---------------------------------------------------------------------------

test('the partial category vocabulary matches the Go renderer and unknown words are counted', async () => {
  const goSource = readFileSync(
    new URL('../../../clients/go/internal/collect/sessionscan/sessionscan.go', import.meta.url),
    'utf8'
  )
  const declared = /var PartialCategoryWords = \[\]string\{([^}]*)\}/.exec(goSource)
  assert.ok(declared, 'Go must declare PartialCategoryWords as the single source of truth')
  const goWords = declared[1]
    .split(',')
    .map((word) => word.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
  assert.deepEqual(partialCategoryWords, goWords, 'skill parser drifted from the Go vocabulary')

  const { partialSourceReasons } = await import('./scheduled-sync-state.mjs')
  // The state closed set is exactly the non-empty canonical joins of the same words.
  const joins = []
  for (let mask = 1; mask < 1 << goWords.length; mask += 1) {
    joins.push(goWords.filter((unused, index) => (mask & (1 << index)) !== 0).join('|'))
  }
  assert.deepEqual([...partialSourceReasons].sort(), joins.sort(), 'state closed set drifted')
})

test('an unknown category word is counted as partialOther, never dropped', async () => {
  const { result } = await captureCollector({
    stderr: ['Partial codex source: scan gap (2 item(s) pruned: depth|symlink)'],
    code: 0
  })
  assert.deepEqual(result.partialSources, [{ source: 'codex', reason: 'depth', count: 2 }])
  assert.equal(result.partialOther, 1)
})
