import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { defaultRepoUrl, migrateToBinaryClient } from './upgrade.mjs'
import { errorMessage, movePath, runStep, samePath } from './upgrade-utils.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { defaultReleaseRepo } from './client-binary.mjs'

// What remains of upgrade.mjs is `--to-binary`: the checkout upgrade and the
// GA auto-migration retired with the TypeScript collector (issue #59, v0.7.0).
// The unit tests kept here cover the runStep/redaction plumbing the migration
// still uses, the path-identity helpers, and migrateToBinaryClient itself.

// Scratch directories for this file, removed when the test process exits so a
// full-suite run does not accumulate them in the system tmp directory.
const scratchDirs = []
function scratchDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of scratchDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A leftover temp directory must not fail the run.
    }
  }
})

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

test('upgrade child output is captured and scrubbed of credentials', () => {
  const out = []
  const err = []
  const originalOut = process.stdout.write
  const originalErr = process.stderr.write
  process.stdout.write = (chunk) => (out.push(String(chunk)), true)
  process.stderr.write = (chunk) => (err.push(String(chunk)), true)
  try {
    const runtime = {
      platform: 'linux',
      log: () => {},
      spawn: (command, args, options) => {
        assert.equal(options.stdio[0], 'inherit')
        assert.equal(options.stdio[1], 'pipe')
        assert.equal(options.stdio[2], 'pipe')
        return {
          status: 0,
          stdout: 'Cloning into …\n',
          stderr: "fatal: unable to access 'https://ci-user:ci-token@example.invalid/repo/'\n"
        }
      }
    }

    runStep({ command: 'git', args: ['clone', 'https://ci-user:ci-token@example.invalid/repo'], options: {} }, runtime)
  } finally {
    process.stdout.write = originalOut
    process.stderr.write = originalErr
  }

  assert.deepEqual(out, ['Cloning into …\n'])
  assert.deepEqual(err, ["fatal: unable to access 'https://example.invalid/repo/'\n"])
})

// runStep's 'replace' step is the wholesale swap (old -> backup, new -> old,
// backup removed). Pruning replaceDirectory/movePath in the v0.7.0 retirement
// while runStep kept calling them made every replace step crash with a
// ReferenceError; no supported entry builds one any more (install-collector's
// git plan is refused before it is produced), but the step remains part of
// runStep's exported contract and ships in the skill archive.
test('runStep replace swaps through the injected filesystem', () => {
  const renames = []
  const removed = []
  runStep(
    { command: 'replace', args: ['/stage/new', '/live/tree', '/live/backup'], options: {} },
    {
      spawn: () => ({ status: 0 }),
      rename: (from, to) => renames.push([from, to]),
      remove: (path) => removed.push(path),
      copy: () => {},
      log: () => {},
      platform: 'linux'
    }
  )
  assert.deepEqual(renames, [
    ['/live/tree', '/live/backup'],
    ['/stage/new', '/live/tree']
  ])
  assert.deepEqual(removed, ['/live/backup'])
})

// A capture-only git step reads the child's stdout as data, so its stdin must be closed: a
// credential helper that prompts would otherwise read the operator's terminal and hang.
test('captures git output with stdin closed rather than inherited', () => {
  const responses = [
    'ref: refs/heads/main\tHEAD\n', // ls-remote --symref origin HEAD
    '', // config --replace-all remote.origin.fetch
    '', // fetch origin +refs/heads/main:refs/remotes/origin/main
    '', // remote set-head origin --auto
    'refs/remotes/origin/main\n', // symbolic-ref refs/remotes/origin/HEAD
    'main\n', // branch --show-current
    '', // config branch.main.remote
    '' // config branch.main.merge
  ]
  const calls = []
  let index = 0
  const runtime = {
    platform: 'linux',
    log: () => {},
    spawn: (command, args, options) => {
      calls.push({ args: args.join(' '), stdin: options.stdio[0], stdoutPipe: options.stdio[1] })
      return { status: 0, stdout: responses[index++] ?? '', stderr: '' }
    }
  }

  runStep({ command: 'git-ensure-default-branch', args: [], options: {} }, runtime)

  const capture = calls.filter((call) => /^(ls-remote|symbolic-ref|branch --show-current)/.test(call.args))
  assert.equal(capture.length, 3)
  for (const call of capture) {
    assert.equal(call.stdin, 'ignore', `${call.args} must not inherit stdin`)
    assert.equal(call.stdoutPipe, 'pipe')
  }
})

test('reports a spawn that failed or was stopped instead of a bare exit code', () => {
  const runtimeFor = (extra) => ({
    platform: 'linux',
    log: () => {},
    spawn: () => ({ status: null, stdout: '', stderr: '', ...extra })
  })
  const step = { command: 'git', args: ['clone', 'https://example.invalid/repo'], options: {} }

  assert.throws(
    () => runStep(step, runtimeFor({ error: Object.assign(new Error('spawn ENOBUFS'), { code: 'ENOBUFS' }) })),
    /produced more than \d+ bytes of output and was stopped/
  )
  assert.throws(() => runStep(step, runtimeFor({ signal: 'SIGTERM' })), /was terminated by SIGTERM/)
  assert.throws(
    () => runStep(step, runtimeFor({ error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }) })),
    /failed to start/
  )
})

test('upgrade children carry a wall-clock timeout and report ETIMEDOUT clearly', () => {
  let seen
  const step = { command: 'git', args: ['fetch', 'origin'], options: { cwd: '/repo' } }
  runStep(step, {
    platform: 'linux',
    log: () => {},
    spawn: (command, args, options) => {
      seen = options
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  assert.equal(seen.timeout, 10 * 60 * 1000)

  assert.throws(
    () =>
      runStep(step, {
        platform: 'linux',
        log: () => {},
        spawn: () => ({
          status: null,
          stdout: '',
          stderr: '',
          error: Object.assign(new Error('spawn git ETIMEDOUT'), { code: 'ETIMEDOUT' })
        })
      }),
    /did not finish within 600000ms and was stopped/
  )
})

test('redaction covers signed-token query parameters as well as URL userinfo', () => {
  assert.equal(
    redactUrlCredentials('https://example.invalid/repo?token=ci-token&page=2'),
    'https://example.invalid/repo?token=<redacted>&page=2'
  )
  assert.equal(redactUrlCredentials('https://ci-user:ci-token@example.invalid/repo'), 'https://example.invalid/repo')
  assert.equal(redactUrlCredentials('https://example.invalid/repo'), 'https://example.invalid/repo')
})

test('redaction covers the parameter names signed and artifact URLs actually use', () => {
  for (const name of ['private_token', 'job_token', 'api_key', 'X-Amz-Signature', 'X-Amz-Credential', 'password']) {
    assert.equal(
      redactUrlCredentials(`https://example.invalid/dl?${name}=s3cret&next=1`),
      `https://example.invalid/dl?${name}=<redacted>&next=1`
    )
  }
  // An `@` inside the query is not the userinfo delimiter — it must not swallow the host.
  assert.equal(redactUrlCredentials('https://example.invalid/a?b=c@d'), 'https://example.invalid/a?b=c@d')
  // Params that merely end in these letters without a segment boundary are left alone.
  assert.equal(redactUrlCredentials('https://example.invalid/a?monkey=1'), 'https://example.invalid/a?monkey=1')
  assert.equal(redactUrlCredentials('https://example.invalid/a?keyboard=1'), 'https://example.invalid/a?keyboard=1')
})

test('redaction covers bearer headers, bare upload tokens, webhook URLs and fragments', () => {
  assert.equal(
    redactUrlCredentials('Authorization: Bearer tb_upload_sample-token_zzz'),
    'Authorization: Bearer <redacted>'
  )
  assert.equal(redactUrlCredentials('token=tb_upload_sample-token_zzz'), 'token=tb_upload_<redacted>')
  assert.equal(redactUrlCredentials('tb_install_sample-token_zzz'), 'tb_install_<redacted>')
  assert.equal(redactUrlCredentials('?webhook_url=https://hooks.invalid/sample-token_zzz'), '?webhook_url=<redacted>')
  assert.equal(redactUrlCredentials('#access_token=sample-token_zzz'), '#access_token=<redacted>')
  // A fragment lead-in must not swallow the host the way the userinfo rule would.
  assert.equal(
    redactUrlCredentials('https://example.invalid/a#token=sample-token_zzz'),
    'https://example.invalid/a#token=<redacted>'
  )
})

test('redaction covers the base64url upload-token charset and case-insensitive auth schemes', () => {
  // Real tokens are base64url, so `-` and `_` appear in the body. The old charset stopped at
  // both: a `_` blocked the trailing `\b`, and a `-` ended the match early, leaving the suffix
  // in the log. Both must now redact the whole token.
  assert.equal(redactUrlCredentials('tb_upload_sample_token_zzz'), 'tb_upload_<redacted>')
  assert.equal(redactUrlCredentials('tb_upload_sample-token_zzz'), 'tb_upload_<redacted>')
  assert.equal(redactUrlCredentials('tb_install_sample-token_zzz'), 'tb_install_<redacted>')
  // Pairing codes share the `tb_` prefix family and are single-use secrets; a sink that echoes
  // one (a failed pair request, a diagnostic) must redact it too.
  assert.equal(
    redactUrlCredentials('pairing failed for tb_pair_sample-token_zzz'),
    'pairing failed for tb_pair_<redacted>'
  )
  // A leading word boundary is still required, so a substring is not mistaken for a token.
  assert.equal(redactUrlCredentials('notb_upload_SECRET'), 'notb_upload_SECRET')
  // HTTP auth schemes are case-insensitive and `Basic` carries the same secret.
  assert.equal(redactUrlCredentials('authorization: bearer ci-token'), 'authorization: bearer <redacted>')
  assert.equal(redactUrlCredentials('Authorization: BASIC ci-token'), 'Authorization: BASIC <redacted>')
  assert.equal(redactUrlCredentials('AUTHORIZATION: BEARER ci-token'), 'AUTHORIZATION: BEARER <redacted>')
  // `monkey`/`keyboard`-style false positives stay clear of the auth rule too.
  assert.equal(redactUrlCredentials('bearerish'), 'bearerish')
})

test('redaction covers a webhook secret carried as a URL path segment', () => {
  // Discord-style webhooks put the secret in the path, which none of the query/userinfo rules
  // reach. The host and the `/webhooks/` prefix stay; the id and secret go.
  assert.equal(
    redactUrlCredentials('https://discord.com/api/webhooks/123456789/AbCd-Ef_ghIjKl'),
    'https://discord.com/api/webhooks/<redacted>'
  )
  assert.equal(
    redactUrlCredentials('https://hooks.slack.com/api/webhooks/T00/B00/sample-token_zzz'),
    'https://hooks.slack.com/api/webhooks/<redacted>'
  )
  // A bare `/api/webhooks/` with nothing after it is not a secret and stays readable.
  assert.equal(redactUrlCredentials('see /api/webhooks/ for details'), 'see /api/webhooks/ for details')
  // Inside a structured line the value must stop at the delimiter, or redaction eats the closing
  // quote and the next key. The secret itself is still covered.
  assert.equal(
    redactUrlCredentials('{"url":"https://discord.com/api/webhooks/1/2","name":"x"}'),
    '{"url":"https://discord.com/api/webhooks/<redacted>","name":"x"}'
  )
})

// Cleanup after a completed swap must not fail the operation: with bestEffort
// a held file logs and continues, without it the error still fails the step.
test('a best-effort remove step logs instead of failing', () => {
  const logged = []
  runStep(
    { command: 'remove', args: ['/old/tree'], options: { recursive: true, force: true, bestEffort: true } },
    {
      remove: () => {
        throw new Error('EPERM: resource busy')
      },
      log: (line) => logged.push(line)
    }
  )
  assert.equal(logged.length, 1)
  assert.match(logged[0], /cleanup of \/old\/tree failed: EPERM/)
  assert.throws(() =>
    runStep(
      { command: 'remove', args: ['/old/tree'], options: { recursive: true, force: true } },
      {
        remove: () => {
          throw new Error('EPERM: resource busy')
        },
        log: () => {}
      }
    )
  )
})

test('normalizes empty error diagnostics', () => {
  assert.equal(errorMessage(new Error('')), 'Error')
  assert.equal(errorMessage(new Error('   ')), 'Error')
  assert.equal(errorMessage(''), 'Unknown error')
})

test('treats Windows paths that differ only by case as the same filesystem path', () => {
  assert.equal(samePath('C:\\Users\\example\\.tokenboard', 'c:\\users\\example\\.TOKENBOARD', 'win32'), true)
})

test('treats pre-existing macOS aliases as the same filesystem path by identity', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-same-path-'))
  const first = join(root, 'first')
  const second = join(root, 'second')
  try {
    mkdirSync(first)
    assert.equal(samePath(first, first, 'darwin'), true)
    assert.equal(samePath(first, second, 'darwin'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('uses a conservative case-insensitive fallback for not-yet-created macOS paths', () => {
  assert.equal(samePath('/Users/user/.tokenboard', '/users/USER/.TOKENBOARD', 'darwin'), true)
})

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
test('cleans a cross-device destination when removing the source fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-move-rollback-'))
  const source = join(root, 'source')
  const destination = join(root, 'destination')
  let sourceRemoveAttempts = 0

  try {
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'sentinel.txt'), 'source')

    assert.throws(
      () =>
        movePath(source, destination, {
          rename: () => {
            const error = new Error('cross-device rename')
            error.code = 'EXDEV'
            throw error
          },
          copy: cpSync,
          remove: (path, options) => {
            if (path === source && sourceRemoveAttempts++ === 0) {
              throw new Error('source removal denied')
            }
            rmSync(path, options)
          }
        }),
      /source removal denied/
    )

    assert.equal(existsSync(source), true)
    assert.equal(existsSync(destination), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('preserves relative dependency symlinks when moving across filesystems', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-relative-symlink-'))
  const source = join(root, 'source')
  const destination = join(root, 'destination')
  const symlinkPath = join(source, 'node_modules', '.bin', 'tsx')
  const target = '../tsx/dist/cli.mjs'

  try {
    mkdirSync(join(source, 'node_modules', '.bin'), { recursive: true })
    mkdirSync(join(source, 'node_modules', 'tsx', 'dist'), { recursive: true })
    writeFileSync(join(source, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'export {}\n')
    symlinkSync(target, symlinkPath)

    movePath(source, destination, {
      rename: () => {
        const error = new Error('cross-device rename')
        error.code = 'EXDEV'
        throw error
      }
    })

    const copiedSymlinkPath = join(destination, 'node_modules', '.bin', 'tsx')
    assert.equal(existsSync(source), false)
    assert.equal(lstatSync(copiedSymlinkPath).isSymbolicLink(), true)
    // What matters is that the link stayed relative and still resolves; the separator
    // style is the host's (Windows stores a relative link with backslashes).
    assert.equal(readlinkSync(copiedSymlinkPath).replaceAll('\\', '/'), target)
    assert.equal(existsSync(copiedSymlinkPath), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
