import assert from 'node:assert/strict'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readlinkSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, normalize } from 'node:path'
import test from 'node:test'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import {
  assertAutomaticUpgradeBranch,
  buildUpgradePlan,
  resolveArchiveUrl,
  resolveArchiveUrls,
  resolveRepoUrl,
  defaultAutoMigrate,
  defaultRepoUrl,
  maybeMigrateToBinaryAfterUpgrade,
  migrateToBinaryClient,
  runUpgrade,
  upgradeSwapLockDirs,
  withSkillSwapLock
} from './upgrade.mjs'
import { installSkillFromCopy, runArchiveFallback } from './upgrade-archive.mjs'
import {
  assertReplaceableSkillDir,
  buildFetchAndCheckoutRefSteps,
  errorMessage,
  movePath,
  runStep,
  samePath
} from './upgrade-utils.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { defaultReleaseRepo } from './client-binary.mjs'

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

// Where the upgrade takes self-update.lock: a scratch directory, so the tests
// never compete with a real update on the machine running them.
const upgradeStateDir = scratchDir('tokenboard-upgrade-state-')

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

// The archive fallback error carries the repo URL and reaches `console.error` on both the manual
// and scheduled paths, which never go through `log()`. It must redact the userinfo itself.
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

test('the archive fallback error redacts a credentialed repo URL', () => {
  assert.throws(
    () => resolveArchiveUrls({ repoUrl: 'https://ci-user:ci-token@gitlab.com/org/repo.git' }),
    (error) => {
      assert.match(error.message, /Archive fallback requires a GitHub repo URL/)
      assert.ok(!error.message.includes('ci-token'), 'the credential must not appear in the message')
      assert.match(error.message, /https:\/\/gitlab\.com\/org\/repo\.git/)
      return true
    }
  )
})

test('archive fallback downloads carry a wall-clock timeout', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-archive-timeout-'))
  const seen = []
  try {
    assert.throws(
      () =>
        runArchiveFallback({
          archiveUrls: ['https://example.test/tokenboard.zip'],
          collectorDir: join(root, 'TokenBoard'),
          configDir: join(root, 'config'),
          skillDir: join(root, 'skill'),
          workDir: join(root, 'config', 'upgrade-work'),
          platform: 'linux',
          spawn: (command, args, options) => {
            seen.push({ command, timeout: options?.timeout })
            return { status: 17 }
          },
          copy: cpSync,
          mkdir: mkdirSync,
          readDir: readdirSync,
          remove: rmSync,
          rename: renameSync
        }),
      /curl failed with exit code 17/
    )
    // A wedged curl must not hold sync.lock indefinitely.
    assert.equal(seen[0].command, 'curl')
    assert.equal(seen[0].timeout, 10 * 60 * 1000)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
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

test('refuses a case-variant macOS config directory as a non-git collector', () => {
  assert.throws(
    () =>
      buildUpgradePlan({
        collectorDir: '/Users/user/.TOKENBOARD',
        skillDir: '/Users/user/.codex/skills/tokenboard',
        configDir: '/Users/user/.tokenboard',
        repoUrl: 'https://github.com/example/TokenBoard.git',
        repoRef: 'master',
        collectorExists: true,
        collectorIsGitRepo: false,
        workDir: '/Users/user/.tokenboard/upgrade-work',
        platform: 'darwin'
      }),
    /Refusing to replace TokenBoard config directory as collector checkout/
  )
})

test('updates collector and installed skill from the collector checkout', () => {
  assert.deepEqual(
    buildUpgradePlan({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      skillDir: '/home/user/.codex/skills/tokenboard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'pnpm',
      collectorExists: true,
      collectorIsGitRepo: true,
      skillExists: true,
      platform: 'linux'
    }),
    [
      {
        command: 'git',
        args: ['remote', 'set-url', 'origin', 'https://github.com/example/TokenBoard.git'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git-ensure-default-branch',
        args: [],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git',
        args: ['pull', '--ff-only'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'corepack',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'remove',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid],
        options: { recursive: true, force: true }
      },
      {
        command: 'copy',
        args: [
          '/home/user/.tokenboard/TokenBoard/skills/tokenboard',
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid
        ],
        options: { recursive: true, force: true }
      },
      {
        command: 'mark-skill-complete',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid],
        options: {}
      },
      {
        // PID-reused leftover at the backup name, cleared before the swap.
        command: 'remove',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-backup-' + process.pid],
        options: { recursive: true, force: true, bestEffort: true }
      },
      {
        command: 'replace',
        args: [
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid,
          '/home/user/.codex/skills/tokenboard',
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-backup-' + process.pid
        ],
        options: { swapLock: true }
      }
    ]
  )
})

test('does not copy the installed skill onto itself', () => {
  assert.deepEqual(
    buildUpgradePlan({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      skillDir: '/home/user/.tokenboard/TokenBoard/skills/tokenboard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'pnpm',
      collectorExists: true,
      collectorIsGitRepo: true,
      platform: 'linux'
    }),
    [
      {
        command: 'git',
        args: ['remote', 'set-url', 'origin', 'https://github.com/example/TokenBoard.git'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git-ensure-default-branch',
        args: [],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git',
        args: ['pull', '--ff-only'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'corepack',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      }
    ]
  )
})

test('refreshes installed notifier handlers from the upgraded collector checkout', async () => {
  const calls = []
  const collectorDir = '/home/user/.tokenboard/TokenBoard'
  const configDirectory = '/home/user/.tokenboard'

  await runUpgrade({
    flags: {
      'repo-ref': 'feature/reliability',
      'skill-dir': `${collectorDir}/skills/tokenboard`
    },
    env: {
      TOKENBOARD_STATE_DIR: upgradeStateDir,
      TOKENBOARD_CONFIG_DIR: configDirectory,
      PATH: '/usr/bin:/bin',
      TOKENBOARD_UPLOAD_TOKEN: 'tb_upload_secret',
      TOKENBOARD_PAIRING_CODE: 'tb_pair_secret'
    },
    readConfigFile: () => ({
      collectorDir,
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'feature/reliability',
      packageManager: 'pnpm'
    }),
    mergeConfigFile: () => {},
    configDirectory,
    exists: (path) =>
      path === collectorDir ||
      path === `${collectorDir}/.git` ||
      path === `${collectorDir}/skills/tokenboard/scripts/refresh-notify-handler.mjs`,
    spawn: (command, args, options) => {
      calls.push({ command, args, options })
      if (command === 'git' && args[0] === 'status') return { status: 0, stdout: '' }
      return { status: 0, stdout: '' }
    },
    log: () => {}
  })

  const refreshIndex = calls.findIndex(
    (call) =>
      call.command === process.execPath &&
      call.args[0] === `${collectorDir}/skills/tokenboard/scripts/refresh-notify-handler.mjs`
  )
  const installIndex = calls.findIndex((call) => call.command === 'corepack' && call.args[0] === 'pnpm')

  assert.ok(refreshIndex > installIndex)
  assert.deepEqual(calls[refreshIndex].args, [`${collectorDir}/skills/tokenboard/scripts/refresh-notify-handler.mjs`])
  assert.equal(calls[refreshIndex].options.env.TOKENBOARD_CONFIG_DIR, configDirectory)
  // The refresh runs code from the freshly fetched checkout; it must not carry
  // this device's credentials either.
  assert.equal(calls[refreshIndex].options.env.TOKENBOARD_UPLOAD_TOKEN, undefined)
  assert.equal(calls[refreshIndex].options.env.TOKENBOARD_PAIRING_CODE, undefined)
  assert.equal(calls[refreshIndex].options.env.PATH, '/usr/bin:/bin')
})

test('fails visibly when the upgraded notifier handler refresh fails', async () => {
  const collectorDir = '/home/user/.tokenboard/TokenBoard'

  await assert.rejects(
    () =>
      runUpgrade({
        flags: {
          'repo-ref': 'feature/reliability',
          'skill-dir': `${collectorDir}/skills/tokenboard`
        },
        env: { TOKENBOARD_STATE_DIR: upgradeStateDir, TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard' },
        readConfigFile: () => ({
          collectorDir,
          repoUrl: 'https://github.com/example/TokenBoard.git',
          repoRef: 'feature/reliability',
          packageManager: 'pnpm'
        }),
        mergeConfigFile: () => {},
        configDirectory: '/home/user/.tokenboard',
        exists: (path) =>
          path === collectorDir ||
          path === `${collectorDir}/.git` ||
          path === `${collectorDir}/skills/tokenboard/scripts/refresh-notify-handler.mjs`,
        spawn: (command, args) => {
          if (command === 'git' && args[0] === 'status') return { status: 0, stdout: '' }
          if (command === process.execPath && args[0].endsWith('/refresh-notify-handler.mjs')) {
            return { status: 17 }
          }
          return { status: 0, stdout: '' }
        },
        log: () => {}
      }),
    /TokenBoard notify handler refresh failed with exit code 17/
  )
})

test('skips notifier refresh when the upgraded ref predates the refresh script', async () => {
  const calls = []
  let merged = false
  const collectorDir = '/home/user/.tokenboard/TokenBoard'
  const refreshScriptPath = `${collectorDir}/skills/tokenboard/scripts/refresh-notify-handler.mjs`

  const result = await runUpgrade({
    flags: {
      'repo-ref': 'legacy/v1',
      'skill-dir': `${collectorDir}/skills/tokenboard`
    },
    env: { TOKENBOARD_STATE_DIR: upgradeStateDir, TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard' },
    readConfigFile: () => ({
      collectorDir,
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'legacy/v1',
      packageManager: 'pnpm'
    }),
    mergeConfigFile: () => {
      merged = true
    },
    configDirectory: '/home/user/.tokenboard',
    exists: (path) => path === collectorDir || path === `${collectorDir}/.git`,
    spawn: (command, args, options) => {
      calls.push({ command, args, options })
      if (command === 'git' && args[0] === 'status') return { status: 0, stdout: '' }
      return { status: 0, stdout: '' }
    },
    log: () => {}
  })

  assert.equal(result.repoRef, 'legacy/v1')
  assert.equal(merged, true)
  assert.equal(
    calls.some((call) => call.command === process.execPath && call.args[0] === refreshScriptPath),
    false
  )
})

test('automatic upgrade refuses to switch a clean development branch', async () => {
  const collectorDir = '/home/user/.tokenboard/TokenBoard'
  const calls = []

  await assert.rejects(
    () =>
      runUpgrade({
        automatic: true,
        flags: {
          'repo-ref': 'master',
          'skill-dir': `${collectorDir}/skills/tokenboard`
        },
        env: { TOKENBOARD_STATE_DIR: upgradeStateDir, TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard' },
        readConfigFile: () => ({
          collectorDir,
          repoUrl: 'https://github.com/example/TokenBoard.git',
          repoRef: 'master',
          packageManager: 'pnpm'
        }),
        mergeConfigFile: () => {},
        configDirectory: '/home/user/.tokenboard',
        exists: (path) => path === collectorDir || path === `${collectorDir}/.git`,
        spawn: (command, args, options) => {
          calls.push({ command, args, options })
          if (command === 'git' && args[0] === 'status') return { status: 0, stdout: '' }
          if (command === 'git' && args[0] === 'branch') return { status: 0, stdout: 'fix/reliability\n' }
          return { status: 0, stdout: '' }
        },
        log: () => {}
      }),
    /Refusing automatic TokenBoard upgrade from branch fix\/reliability to master/
  )

  assert.equal(
    calls.some((call) => call.command === 'git' && call.args[0] === 'remote' && call.args[1] === 'set-url'),
    false
  )
})

test('automatic upgrade continues when the checked out branch matches the configured branch', async () => {
  const collectorDir = '/home/user/.tokenboard/TokenBoard'
  const calls = []

  const result = await runUpgrade({
    automatic: true,
    flags: {
      'repo-ref': 'master',
      'skill-dir': `${collectorDir}/skills/tokenboard`
    },
    env: { TOKENBOARD_STATE_DIR: upgradeStateDir, TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard' },
    readConfigFile: () => ({
      collectorDir,
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'master',
      packageManager: 'pnpm'
    }),
    mergeConfigFile: () => {},
    configDirectory: '/home/user/.tokenboard',
    exists: (path) => path === collectorDir || path === `${collectorDir}/.git`,
    spawn: (command, args, options) => {
      calls.push({ command, args, options })
      if (command === 'git' && args[0] === 'status') return { status: 0, stdout: '' }
      if (command === 'git' && args[0] === 'branch') return { status: 0, stdout: 'master\n' }
      return { status: 0, stdout: '' }
    },
    log: () => {}
  })

  assert.equal(result.repoRef, 'master')
  assert.equal(
    calls.some((call) => call.command === 'git' && call.args[0] === 'remote' && call.args[1] === 'set-url'),
    true
  )
})

test('automatic upgrade refuses a detached checkout before mutating it', async () => {
  const collectorDir = '/home/user/.tokenboard/TokenBoard'
  const calls = []

  await assert.rejects(
    () =>
      runUpgrade({
        automatic: true,
        flags: {
          'repo-ref': 'master',
          'skill-dir': `${collectorDir}/skills/tokenboard`
        },
        env: { TOKENBOARD_STATE_DIR: upgradeStateDir, TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard' },
        readConfigFile: () => ({
          collectorDir,
          repoUrl: 'https://github.com/example/TokenBoard.git',
          repoRef: 'master',
          packageManager: 'pnpm'
        }),
        mergeConfigFile: () => {},
        configDirectory: '/home/user/.tokenboard',
        exists: (path) => path === collectorDir || path === `${collectorDir}/.git`,
        spawn: (command, args, options) => {
          calls.push({ command, args, options })
          if (command === 'git' && args[0] === 'status') return { status: 0, stdout: '' }
          if (command === 'git' && args[0] === 'branch') return { status: 0, stdout: '' }
          return { status: 0, stdout: '' }
        },
        log: () => {}
      }),
    /Refusing automatic TokenBoard upgrade from a detached HEAD/
  )

  assert.equal(
    calls.some((call) => call.command === 'git' && call.args[0] === 'remote' && call.args[1] === 'set-url'),
    false
  )
})

test('automatic upgrade refuses a configured tag before mutating the checkout', async () => {
  const collectorDir = '/home/user/.tokenboard/TokenBoard'
  const calls = []

  await assert.rejects(
    () =>
      runUpgrade({
        automatic: true,
        flags: {
          'repo-ref': 'refs/tags/v1.2.3',
          'skill-dir': `${collectorDir}/skills/tokenboard`
        },
        env: { TOKENBOARD_STATE_DIR: upgradeStateDir, TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard' },
        readConfigFile: () => ({
          collectorDir,
          repoUrl: 'https://github.com/example/TokenBoard.git',
          repoRef: 'refs/tags/v1.2.3',
          packageManager: 'pnpm'
        }),
        mergeConfigFile: () => {},
        configDirectory: '/home/user/.tokenboard',
        exists: (path) => path === collectorDir || path === `${collectorDir}/.git`,
        spawn: (command, args, options) => {
          calls.push({ command, args, options })
          if (command === 'git' && args[0] === 'status') return { status: 0, stdout: '' }
          if (command === 'git' && args[0] === 'branch') return { status: 0, stdout: 'master\n' }
          return { status: 0, stdout: '' }
        },
        log: () => {}
      }),
    /configured ref is not a branch/
  )

  assert.equal(
    calls.some((call) => call.command === 'git' && call.args[0] === 'remote' && call.args[1] === 'set-url'),
    false
  )
})

test('automatic upgrade refuses to guess when the remote default branch cannot be resolved', () => {
  const collectorDir = process.cwd()

  assert.throws(
    () =>
      assertAutomaticUpgradeBranch({
        collectorDir,
        repoRef: null,
        spawn: (command, args) => {
          if (command !== 'git') throw new Error(`unexpected command: ${command}`)
          if (args.join('\u0000') === ['branch', '--show-current'].join('\u0000')) {
            return { status: 0, stdout: 'master\n' }
          }
          if (args.join('\u0000') === ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'].join('\u0000')) {
            return { status: 1, stdout: '' }
          }
          throw new Error(`unexpected git arguments: ${args.join(' ')}`)
        }
      }),
    /unable to resolve the remote default branch/
  )
})

test('pins an existing collector checkout to a configured ref during upgrade', () => {
  assert.deepEqual(
    buildUpgradePlan({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      skillDir: '/home/user/.tokenboard/TokenBoard/skills/tokenboard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'research/agy-token-support-plan',
      packageManager: 'pnpm',
      collectorExists: true,
      collectorIsGitRepo: true,
      platform: 'linux'
    }),
    [
      {
        command: 'git',
        args: ['remote', 'set-url', 'origin', 'https://github.com/example/TokenBoard.git'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git-fetch-branch-or-ref',
        args: ['research/agy-token-support-plan'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'corepack',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      }
    ]
  )
})

test('pins an existing collector checkout to a configured full ref detached during upgrade', () => {
  assert.deepEqual(
    buildUpgradePlan({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      skillDir: '/home/user/.tokenboard/TokenBoard/skills/tokenboard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'refs/tags/v1.2.3',
      packageManager: 'pnpm',
      collectorExists: true,
      collectorIsGitRepo: true,
      platform: 'linux'
    }),
    [
      {
        command: 'git',
        args: ['remote', 'set-url', 'origin', 'https://github.com/example/TokenBoard.git'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git',
        args: ['fetch', '--depth', '1', 'origin', 'refs/tags/v1.2.3'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git',
        args: ['checkout', 'FETCH_HEAD'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'corepack',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      }
    ]
  )
})

test('treats all-hex collector refs as branch candidates during upgrade', () => {
  assert.deepEqual(
    buildUpgradePlan({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      skillDir: '/home/user/.tokenboard/TokenBoard/skills/tokenboard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'deadbeef',
      packageManager: 'pnpm',
      collectorExists: true,
      collectorIsGitRepo: true,
      platform: 'linux'
    }),
    [
      {
        command: 'git',
        args: ['remote', 'set-url', 'origin', 'https://github.com/example/TokenBoard.git'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git-fetch-branch-or-ref',
        args: ['deadbeef'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'corepack',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      }
    ]
  )
})

test('clones collector before installing skill when collector is missing', () => {
  assert.deepEqual(
    buildUpgradePlan({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      skillDir: '/home/user/.codex/skills/tokenboard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'npm',
      collectorExists: false,
      collectorIsGitRepo: false,
      skillExists: false,
      platform: 'win32'
    }),
    [
      {
        command: 'git',
        args: [
          'clone',
          '--depth',
          '1',
          'https://github.com/example/TokenBoard.git',
          '/home/user/.tokenboard/TokenBoard'
        ],
        options: {}
      },
      {
        command: 'corepack.cmd',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'remove',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid],
        options: { recursive: true, force: true }
      },
      {
        command: 'copy',
        args: [
          '/home/user/.tokenboard/TokenBoard/skills/tokenboard',
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid
        ],
        options: { recursive: true, force: true }
      },
      {
        command: 'mark-skill-complete',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid],
        options: {}
      },
      {
        // PID-reused leftover at the backup name, cleared before the swap.
        command: 'remove',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-backup-' + process.pid],
        options: { recursive: true, force: true, bestEffort: true }
      },
      {
        command: 'replace',
        args: [
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid,
          '/home/user/.codex/skills/tokenboard',
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-backup-' + process.pid
        ],
        options: { swapLock: true }
      }
    ]
  )
})

test('clones a configured collector ref before installing skill when collector is missing', () => {
  assert.deepEqual(
    buildUpgradePlan({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      skillDir: '/home/user/.codex/skills/tokenboard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'research/agy-token-support-plan',
      packageManager: 'npm',
      collectorExists: false,
      collectorIsGitRepo: false,
      skillExists: false,
      platform: 'win32'
    }),
    [
      {
        command: 'git',
        args: [
          'clone',
          '--depth',
          '1',
          '--no-checkout',
          'https://github.com/example/TokenBoard.git',
          '/home/user/.tokenboard/TokenBoard'
        ],
        options: {}
      },
      {
        command: 'git-fetch-branch-or-ref',
        args: ['research/agy-token-support-plan'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'corepack.cmd',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'remove',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid],
        options: { recursive: true, force: true }
      },
      {
        command: 'copy',
        args: [
          '/home/user/.tokenboard/TokenBoard/skills/tokenboard',
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid
        ],
        options: { recursive: true, force: true }
      },
      {
        command: 'mark-skill-complete',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid],
        options: {}
      },
      {
        // PID-reused leftover at the backup name, cleared before the swap.
        command: 'remove',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-backup-' + process.pid],
        options: { recursive: true, force: true, bestEffort: true }
      },
      {
        command: 'replace',
        args: [
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid,
          '/home/user/.codex/skills/tokenboard',
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-backup-' + process.pid
        ],
        options: { swapLock: true }
      }
    ]
  )
})

test('does not archive-replace an existing git checkout after git upgrade fails', async () => {
  const calls = []
  await assert.rejects(
    () =>
      runUpgrade({
        flags: {},
        platform: 'linux',
        env: {
          TOKENBOARD_STATE_DIR: upgradeStateDir,
          TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard',
          TOKENBOARD_COLLECTOR_DIR: '/home/user/.tokenboard/TokenBoard'
        },
        readConfigFile: () => ({
          collectorDir: '/home/user/.tokenboard/TokenBoard',
          repoUrl: 'https://github.com/example/TokenBoard.git',
          packageManager: 'pnpm'
        }),
        mergeConfigFile: (...args) => calls.push({ command: 'mergeConfig', args }),
        configDirectory: '/home/user/.tokenboard',
        exists: (path) =>
          path === '/home/user/.tokenboard/TokenBoard' || path === '/home/user/.tokenboard/TokenBoard/.git',
        spawn: (command, args) => {
          calls.push({ command, args })
          if (command === 'git' && args[0] === 'ls-remote') {
            return { status: 0, stdout: 'ref: refs/heads/master\tHEAD\nabc123\tHEAD\n' }
          }
          if (command === 'git' && args[0] === 'symbolic-ref') {
            return { status: 0, stdout: 'refs/remotes/origin/master\n' }
          }
          if (command === 'git' && args[0] === 'branch') {
            return { status: 0, stdout: 'master\n' }
          }
          return { status: command === 'git' && args[0] === 'pull' ? 1 : 0 }
        },
        copy: (...args) => calls.push({ command: 'copy', args }),
        mkdir: (...args) => calls.push({ command: 'mkdir', args }),
        writeFile: (...args) => calls.push({ command: 'writeFile', args }),
        readDir: () => [],
        remove: (...args) => calls.push({ command: 'remove', args }),
        log: () => {}
      }),
    /git failed with exit code 1/
  )

  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['status', '--porcelain', '--untracked-files=all'],
      ['remote', 'set-url', 'origin', 'https://github.com/example/TokenBoard.git'],
      ['ls-remote', '--symref', 'origin', 'HEAD'],
      ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
      ['fetch', 'origin', '+refs/heads/master:refs/remotes/origin/master'],
      ['remote', 'set-head', 'origin', '--auto'],
      ['symbolic-ref', 'refs/remotes/origin/HEAD'],
      ['branch', '--show-current'],
      ['config', 'branch.master.remote', 'origin'],
      ['config', 'branch.master.merge', 'refs/heads/master'],
      ['pull', '--ff-only']
    ]
  )
})

test('refuses to upgrade a dirty collector checkout before changing repository state', async () => {
  const calls = []
  // The upgrade takes self-update.lock in the resolved state directory; point
  // it at a scratch directory so the test never competes with a real update.
  const stateDir = scratchDir('tokenboard-upgrade-state-')

  await assert.rejects(
    () =>
      runUpgrade({
        flags: {},
        env: { TOKENBOARD_STATE_DIR: stateDir },
        readConfigFile: () => ({
          collectorDir: '/home/user/.tokenboard/TokenBoard',
          repoUrl: 'https://github.com/example/TokenBoard.git',
          packageManager: 'pnpm'
        }),
        mergeConfigFile: (...args) => calls.push({ command: 'mergeConfig', args }),
        configDirectory: '/home/user/.tokenboard',
        exists: (path) =>
          path === '/home/user/.tokenboard/TokenBoard' || path === '/home/user/.tokenboard/TokenBoard/.git',
        spawn: (command, args) => {
          calls.push({ command, args })
          if (command === 'git' && args[0] === 'status') {
            return { status: 0, stdout: ' M packages/collector/src/cli.ts\n' }
          }
          return { status: 0 }
        },
        log: () => {}
      }),
    /Refusing to upgrade a collector checkout with uncommitted changes/
  )

  assert.deepEqual(
    calls.map((call) => call.args),
    [['status', '--porcelain', '--untracked-files=all']]
  )
})

test('refuses to upgrade when the collector worktree cannot be inspected', async () => {
  const calls = []
  const stateDir = scratchDir('tokenboard-upgrade-state-')

  await assert.rejects(
    () =>
      runUpgrade({
        flags: {},
        env: { TOKENBOARD_STATE_DIR: stateDir },
        readConfigFile: () => ({
          collectorDir: '/home/user/.tokenboard/TokenBoard',
          repoUrl: 'https://github.com/example/TokenBoard.git',
          packageManager: 'pnpm'
        }),
        mergeConfigFile: (...args) => calls.push({ command: 'mergeConfig', args }),
        configDirectory: '/home/user/.tokenboard',
        exists: (path) =>
          path === '/home/user/.tokenboard/TokenBoard' || path === '/home/user/.tokenboard/TokenBoard/.git',
        spawn: (command, args) => {
          calls.push({ command, args })
          return { status: 1 }
        },
        log: () => {}
      }),
    /Unable to inspect the TokenBoard collector worktree before upgrade/
  )

  assert.deepEqual(
    calls.map((call) => call.args),
    [['status', '--porcelain', '--untracked-files=all']]
  )
})

test('default branch guard checks out origin default branch from detached head', () => {
  const calls = []
  runStep(
    {
      command: 'git-ensure-default-branch',
      args: [],
      options: { cwd: '/home/user/.tokenboard/TokenBoard' }
    },
    {
      platform: 'linux',
      spawn: (command, args, options) => {
        calls.push({ command, args, options })
        if (args[0] === 'ls-remote') return { status: 0, stdout: 'ref: refs/heads/main\tHEAD\nabc123\tHEAD\n' }
        if (args[0] === 'branch') return { status: 0, stdout: '' }
        if (args[0] === 'symbolic-ref') return { status: 0, stdout: 'refs/remotes/origin/main\n' }
        if (args[0] === 'show-ref') return { status: 1 }
        return { status: 0 }
      }
    }
  )

  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['ls-remote', '--symref', 'origin', 'HEAD'],
      ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
      ['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main'],
      ['remote', 'set-head', 'origin', '--auto'],
      ['symbolic-ref', 'refs/remotes/origin/HEAD'],
      ['branch', '--show-current'],
      ['show-ref', '--verify', '--quiet', 'refs/heads/main'],
      ['checkout', '-B', 'main', 'origin/main'],
      ['config', 'branch.main.remote', 'origin'],
      ['config', 'branch.main.merge', 'refs/heads/main']
    ]
  )
})

test('default branch guard switches off a pinned branch when repoRef is unset', () => {
  const calls = []
  runStep(
    {
      command: 'git-ensure-default-branch',
      args: [],
      options: { cwd: '/home/user/.tokenboard/TokenBoard' }
    },
    {
      platform: 'linux',
      spawn: (command, args, options) => {
        calls.push({ command, args, options })
        if (args[0] === 'ls-remote') return { status: 0, stdout: 'ref: refs/heads/main\tHEAD\nabc123\tHEAD\n' }
        if (args[0] === 'symbolic-ref') return { status: 0, stdout: 'refs/remotes/origin/main\n' }
        if (args[0] === 'branch') return { status: 0, stdout: 'feature/ref\n' }
        if (args[0] === 'show-ref') return { status: 0 }
        return { status: 0 }
      }
    }
  )

  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['ls-remote', '--symref', 'origin', 'HEAD'],
      ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
      ['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main'],
      ['remote', 'set-head', 'origin', '--auto'],
      ['symbolic-ref', 'refs/remotes/origin/HEAD'],
      ['branch', '--show-current'],
      ['show-ref', '--verify', '--quiet', 'refs/heads/main'],
      ['checkout', 'main'],
      ['config', 'branch.main.remote', 'origin'],
      ['config', 'branch.main.merge', 'refs/heads/main']
    ]
  )
})

test('default branch guard does not use stale single-branch fetch refspec before recovery', () => {
  const calls = []
  runStep(
    {
      command: 'git-ensure-default-branch',
      args: [],
      options: { cwd: '/home/user/.tokenboard/TokenBoard' }
    },
    {
      platform: 'linux',
      spawn: (command, args, options) => {
        calls.push({ command, args, options })
        if (args[0] === 'fetch' && args.length === 2) {
          return { status: 1 }
        }
        if (args[0] === 'ls-remote') return { status: 0, stdout: 'ref: refs/heads/main\tHEAD\nabc123\tHEAD\n' }
        if (args[0] === 'symbolic-ref') return { status: 0, stdout: 'refs/remotes/origin/main\n' }
        if (args[0] === 'branch') return { status: 0, stdout: 'feature/deleted\n' }
        if (args[0] === 'show-ref') return { status: 1 }
        return { status: 0 }
      }
    }
  )

  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['ls-remote', '--symref', 'origin', 'HEAD'],
      ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
      ['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main'],
      ['remote', 'set-head', 'origin', '--auto'],
      ['symbolic-ref', 'refs/remotes/origin/HEAD'],
      ['branch', '--show-current'],
      ['show-ref', '--verify', '--quiet', 'refs/heads/main'],
      ['checkout', '-B', 'main', 'origin/main'],
      ['config', 'branch.main.remote', 'origin'],
      ['config', 'branch.main.merge', 'refs/heads/main']
    ]
  )
})

test('short repo ref uses a tracking branch when the branch exists', () => {
  const calls = []
  runStep(
    {
      command: 'git-fetch-branch-or-ref',
      args: ['research/agy-token-support-plan'],
      options: { cwd: '/home/user/.tokenboard/TokenBoard' }
    },
    {
      platform: 'linux',
      now: () => new Date('2026-12-01T05:00:00Z'),
      spawn: (command, args, options) => {
        calls.push({ command, args, options })
        return { status: 0 }
      }
    }
  )

  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['fetch', '--depth', '1', 'origin', 'refs/heads/research/agy-token-support-plan'],
      // Before checkout -B moves the branch, the current tip is anchored.
      ['rev-parse', '--verify', '--quiet', 'HEAD'],
      ['update-ref', 'refs/tokenboard/pre-upgrade/20261201T050000Z', 'HEAD'],
      // After writing the anchor, the retention sweep lists the existing ones.
      ['for-each-ref', '--format=%(refname)', 'refs/tokenboard/pre-upgrade/'],
      ['checkout', '-B', 'research/agy-token-support-plan', 'FETCH_HEAD'],
      ['config', 'branch.research/agy-token-support-plan.remote', 'origin'],
      ['config', 'branch.research/agy-token-support-plan.merge', 'refs/heads/research/agy-token-support-plan']
    ]
  )
})

test('all-hex repo ref uses a tracking branch when the branch exists', () => {
  const calls = []
  runStep(
    {
      command: 'git-fetch-branch-or-ref',
      args: ['deadbeef'],
      options: { cwd: '/home/user/.tokenboard/TokenBoard' }
    },
    {
      platform: 'linux',
      now: () => new Date('2026-12-01T05:00:00Z'),
      spawn: (command, args, options) => {
        calls.push({ command, args, options })
        return { status: 0 }
      }
    }
  )

  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['fetch', '--depth', '1', 'origin', 'refs/heads/deadbeef'],
      ['rev-parse', '--verify', '--quiet', 'HEAD'],
      ['update-ref', 'refs/tokenboard/pre-upgrade/20261201T050000Z', 'HEAD'],
      // After writing the anchor, the retention sweep lists the existing ones.
      ['for-each-ref', '--format=%(refname)', 'refs/tokenboard/pre-upgrade/'],
      ['checkout', '-B', 'deadbeef', 'FETCH_HEAD'],
      ['config', 'branch.deadbeef.remote', 'origin'],
      ['config', 'branch.deadbeef.merge', 'refs/heads/deadbeef']
    ]
  )
})

// A manual upgrade used to run unlocked and could rewrite the checkout while
// a scheduled sync or the Go self-update was mid-flight. It now takes the same
// self-update.lock; an automatic run yields with a message instead of failing.
test('upgrade refuses to start while another update holds the lock', async () => {
  const { acquireLock, releaseLock } = await import('./coordinator-lock.mjs')
  const { selfUpdateLockFileName, stateLockRuntime } = await import('./state-lock-runtime.mjs')
  const dir = scratchDir('tokenboard-upgrade-lock-')
  const runtime = stateLockRuntime({ lockTimeoutMs: 0 })
  const owner = acquireLock(join(dir, selfUpdateLockFileName), runtime)
  try {
    // Fakes for everything past the lock: if the lock ever lets a run through,
    // the test fails on these instead of touching the real config or spawning
    // a real upgrade on the machine running the suite.
    const neverReached = () => {
      throw new Error('the lock must stop the upgrade before it reads the config')
    }
    await assert.rejects(
      () =>
        runUpgrade({
          flags: {},
          env: { TOKENBOARD_STATE_DIR: dir },
          readConfigFile: neverReached,
          spawn: neverReached
        }),
      /another TokenBoard update is running/
    )

    const logs = []
    const skipped = await runUpgrade({
      flags: {},
      automatic: true,
      env: { TOKENBOARD_STATE_DIR: dir },
      readConfigFile: neverReached,
      spawn: neverReached,
      log: (line) => logs.push(line)
    })
    assert.deepEqual(skipped, { skipped: true })
    assert.match(logs.join('\n'), /upgrade skipped: another update holds/)
  } finally {
    releaseLock(join(dir, selfUpdateLockFileName), runtime, owner)
  }
})

test('anchors the current tip before checkout -B', () => {
  const calls = []
  runStep(
    { command: 'git-anchor-head', args: ['main'], options: { cwd: '/repo' } },
    {
      platform: 'linux',
      now: () => new Date('2026-12-01T05:00:00Z'),
      spawn: (command, args) => {
        calls.push(args)
        return { status: 0 }
      }
    }
  )

  assert.deepEqual(calls, [
    ['rev-parse', '--verify', '--quiet', 'HEAD'],
    ['update-ref', 'refs/tokenboard/pre-upgrade/20261201T050000Z', 'HEAD'],
    // After writing the anchor, the retention sweep lists the existing ones.
    ['for-each-ref', '--format=%(refname)', 'refs/tokenboard/pre-upgrade/']
  ])
})

test('prunes anchors beyond the retention limit after writing the new one', () => {
  const calls = []
  const existing = Array.from({ length: 22 }, (_, index) => {
    const day = String(index + 1).padStart(2, '0')
    return `refs/tokenboard/pre-upgrade/202612${day}T050000Z`
  })
  runStep(
    { command: 'git-anchor-head', args: ['main'], options: { cwd: '/repo' } },
    {
      platform: 'linux',
      now: () => new Date('2026-12-31T05:00:00Z'),
      spawn: (command, args) => {
        calls.push(args)
        if (args[0] === 'for-each-ref') {
          return { status: 0, stdout: [...existing, 'refs/tokenboard/pre-upgrade/20261231T050000Z'].join('\n') + '\n' }
        }
        return { status: 0 }
      }
    }
  )
  // 22 old anchors plus the new one is 23; the newest 20 stay.
  const deleted = calls.filter((args) => args[0] === 'update-ref' && args[1] === '-d').map((args) => args[2])
  assert.deepEqual(deleted, existing.slice(0, 3))
})

test('leaves an unborn HEAD alone when anchoring', () => {
  const calls = []
  runStep(
    { command: 'git-anchor-head', args: ['main'], options: { cwd: '/repo' } },
    {
      platform: 'linux',
      spawn: (command, args) => {
        calls.push(args)
        return { status: args[0] === 'rev-parse' ? 1 : 0 }
      }
    }
  )

  // A fresh `clone --no-checkout` has no commit yet; update-ref would fail.
  assert.deepEqual(calls, [['rev-parse', '--verify', '--quiet', 'HEAD']])
})

test('a failed anchor stops the upgrade instead of moving the branch', () => {
  // checkout -B discards the local-only tip; if the anchor ref cannot be
  // written, proceeding would lose exactly the commits the anchor preserves.
  assert.throws(
    () =>
      runStep(
        { command: 'git-anchor-head', args: ['main'], options: { cwd: '/repo' } },
        {
          platform: 'linux',
          now: () => new Date('2026-12-01T05:00:00Z'),
          spawn: (command, args) => ({ status: args[0] === 'update-ref' ? 128 : 0 })
        }
      ),
    /update-ref refs\/tokenboard\/pre-upgrade\/20261201T050000Z failed/
  )
})

test('anchors only an existing checkout, and only for a branch ref', () => {
  const branch = buildFetchAndCheckoutRefSteps({
    dir: '/repo',
    repoRef: 'refs/heads/main',
    pinLocalHead: true
  })
  assert.equal(branch[0].command, 'git')
  assert.equal(branch[1].command, 'git-anchor-head')

  const fresh = buildFetchAndCheckoutRefSteps({ dir: '/repo', repoRef: 'refs/heads/main' })
  assert.ok(!fresh.some((step) => step.command === 'git-anchor-head'))

  const tag = buildFetchAndCheckoutRefSteps({ dir: '/repo', repoRef: 'refs/tags/v1.0.0', pinLocalHead: true })
  assert.ok(!tag.some((step) => step.command === 'git-anchor-head'))
})

test('short repo ref falls back to detached checkout when only a tag exists', () => {
  const calls = []
  runStep(
    {
      command: 'git-fetch-branch-or-ref',
      args: ['v1.2.3'],
      options: { cwd: '/home/user/.tokenboard/TokenBoard' }
    },
    {
      platform: 'linux',
      spawn: (command, args, options) => {
        calls.push({ command, args, options })
        if (args[0] === 'fetch' && args[4] === 'refs/heads/v1.2.3') return { status: 1 }
        return { status: 0 }
      }
    }
  )

  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['fetch', '--depth', '1', 'origin', 'refs/heads/v1.2.3'],
      ['fetch', '--depth', '1', 'origin', 'v1.2.3'],
      ['checkout', 'FETCH_HEAD']
    ]
  )
})

test('prepares a replacement checkout before touching an existing non-git collector', () => {
  assert.deepEqual(
    buildUpgradePlan({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      skillDir: '/home/user/.codex/skills/tokenboard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'pnpm',
      collectorExists: true,
      collectorIsGitRepo: false,
      workDir: '/home/user/.tokenboard/upgrade-work',
      platform: 'linux'
    }),
    [
      {
        command: 'remove',
        args: ['/home/user/.tokenboard/upgrade-work'],
        options: { recursive: true, force: true }
      },
      {
        command: 'git',
        args: [
          'clone',
          '--depth',
          '1',
          'https://github.com/example/TokenBoard.git',
          '/home/user/.tokenboard/upgrade-work/TokenBoard'
        ],
        options: {}
      },
      {
        command: 'corepack',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: '/home/user/.tokenboard/upgrade-work/TokenBoard' }
      },
      {
        // A PID-reused leftover at the backup name would fail the swap's
        // rename; it is cleared (best-effort) right before the replace.
        command: 'remove',
        args: [`/home/user/.tokenboard/TokenBoard.tokenboard-upgrade-backup-${process.pid}`],
        options: { recursive: true, force: true, bestEffort: true }
      },
      {
        command: 'replace',
        args: [
          '/home/user/.tokenboard/upgrade-work/TokenBoard',
          '/home/user/.tokenboard/TokenBoard',
          `/home/user/.tokenboard/TokenBoard.tokenboard-upgrade-backup-${process.pid}`
        ],
        options: {}
      },
      {
        command: 'remove',
        args: ['/home/user/.tokenboard/upgrade-work'],
        // Best-effort: the replacement is already committed; a held staging
        // tree must not drag the finished upgrade into the archive fallback.
        options: { recursive: true, force: true, bestEffort: true }
      },
      {
        command: 'remove',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid],
        options: { recursive: true, force: true }
      },
      {
        command: 'copy',
        args: [
          '/home/user/.tokenboard/TokenBoard/skills/tokenboard',
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid
        ],
        options: { recursive: true, force: true }
      },
      {
        command: 'mark-skill-complete',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid],
        options: {}
      },
      {
        // PID-reused leftover at the backup name, cleared before the swap.
        command: 'remove',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-backup-' + process.pid],
        options: { recursive: true, force: true, bestEffort: true }
      },
      {
        command: 'replace',
        args: [
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid,
          '/home/user/.codex/skills/tokenboard',
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-backup-' + process.pid
        ],
        options: { swapLock: true }
      }
    ]
  )
})

// Same repair as the installer plan: after the swap the staging-tree junctions
// point at a path that no longer exists, so a win32 plan needs one more install
// in the final location between the replace and the work-dir cleanup.
test('re-links dependencies after the staged replacement on Windows', () => {
  const collectorDir = 'C:\\Users\\example\\.tokenboard\\TokenBoard'
  const workDir = 'C:\\Users\\example\\.tokenboard\\upgrade-work'
  const steps = buildUpgradePlan({
    collectorDir,
    skillDir: 'C:\\Users\\example\\.codex\\skills\\tokenboard',
    repoUrl: 'https://github.com/example/TokenBoard.git',
    packageManager: 'pnpm',
    collectorExists: true,
    collectorIsGitRepo: false,
    workDir,
    platform: 'win32'
  })
  const replaceIndex = steps.findIndex((step) => step.command === 'replace')
  assert.notEqual(replaceIndex, -1)
  // The swap keeps the old tree until the repair has relinked the new one.
  assert.deepEqual(steps[replaceIndex].options, { keepBackup: true })
  const repair = steps[replaceIndex + 1]
  assert.deepEqual(repair, {
    command: 'corepack.cmd',
    args: ['pnpm', 'install', '--frozen-lockfile'],
    options: { cwd: collectorDir }
  })
  assert.deepEqual(steps[replaceIndex + 2], {
    command: 'remove',
    args: [`${collectorDir}.tokenboard-upgrade-backup-${process.pid}`],
    // Best-effort: a moment of AV/indexer custody over the old tree must not
    // turn a completed upgrade into a failure (or a whole fallback retry).
    options: { recursive: true, force: true, bestEffort: true }
  })
  assert.deepEqual(steps[replaceIndex + 3], {
    command: 'remove',
    args: [workDir],
    // Best-effort here too: the repair above already landed the new tree.
    options: { recursive: true, force: true, bestEffort: true }
  })
  const linuxSteps = buildUpgradePlan({
    collectorDir: '/home/user/.tokenboard/TokenBoard',
    skillDir: '/home/user/.codex/skills/tokenboard',
    repoUrl: 'https://github.com/example/TokenBoard.git',
    packageManager: 'pnpm',
    collectorExists: true,
    collectorIsGitRepo: false,
    workDir: '/home/user/.tokenboard/upgrade-work',
    platform: 'linux'
  })
  const linuxReplace = linuxSteps.findIndex((step) => step.command === 'replace')
  assert.equal(linuxSteps[linuxReplace + 1].command, 'remove', 'POSIX goes straight from swap to cleanup')
  assert.deepEqual(linuxSteps[linuxReplace].options, {}, 'POSIX drops the backup inside the swap as before')
})

test('prepares a replacement checkout at the configured ref before touching an existing non-git collector', () => {
  assert.deepEqual(
    buildUpgradePlan({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      skillDir: '/home/user/.codex/skills/tokenboard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'research/agy-token-support-plan',
      packageManager: 'pnpm',
      collectorExists: true,
      collectorIsGitRepo: false,
      workDir: '/home/user/.tokenboard/upgrade-work',
      platform: 'linux'
    }),
    [
      {
        command: 'remove',
        args: ['/home/user/.tokenboard/upgrade-work'],
        options: { recursive: true, force: true }
      },
      {
        command: 'git',
        args: [
          'clone',
          '--depth',
          '1',
          '--no-checkout',
          'https://github.com/example/TokenBoard.git',
          '/home/user/.tokenboard/upgrade-work/TokenBoard'
        ],
        options: {}
      },
      {
        command: 'git-fetch-branch-or-ref',
        args: ['research/agy-token-support-plan'],
        options: { cwd: '/home/user/.tokenboard/upgrade-work/TokenBoard' }
      },
      {
        command: 'corepack',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: '/home/user/.tokenboard/upgrade-work/TokenBoard' }
      },
      {
        // A PID-reused leftover at the backup name would fail the swap's
        // rename; it is cleared (best-effort) right before the replace.
        command: 'remove',
        args: [`/home/user/.tokenboard/TokenBoard.tokenboard-upgrade-backup-${process.pid}`],
        options: { recursive: true, force: true, bestEffort: true }
      },
      {
        command: 'replace',
        args: [
          '/home/user/.tokenboard/upgrade-work/TokenBoard',
          '/home/user/.tokenboard/TokenBoard',
          `/home/user/.tokenboard/TokenBoard.tokenboard-upgrade-backup-${process.pid}`
        ],
        options: {}
      },
      {
        command: 'remove',
        args: ['/home/user/.tokenboard/upgrade-work'],
        // Best-effort: the replacement is already committed; a held staging
        // tree must not drag the finished upgrade into the archive fallback.
        options: { recursive: true, force: true, bestEffort: true }
      },
      {
        command: 'remove',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid],
        options: { recursive: true, force: true }
      },
      {
        command: 'copy',
        args: [
          '/home/user/.tokenboard/TokenBoard/skills/tokenboard',
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid
        ],
        options: { recursive: true, force: true }
      },
      {
        command: 'mark-skill-complete',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid],
        options: {}
      },
      {
        // PID-reused leftover at the backup name, cleared before the swap.
        command: 'remove',
        args: ['/home/user/.codex/skills/tokenboard.tokenboard-upgrade-backup-' + process.pid],
        options: { recursive: true, force: true, bestEffort: true }
      },
      {
        command: 'replace',
        args: [
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-staging-' + process.pid,
          '/home/user/.codex/skills/tokenboard',
          '/home/user/.codex/skills/tokenboard.tokenboard-upgrade-backup-' + process.pid
        ],
        options: { swapLock: true }
      }
    ]
  )
})

test('restores a non-git collector when replacement installation fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-replace-rollback-'))
  const collectorDir = join(root, 'TokenBoard')
  const replacementDir = join(root, 'upgrade-work', 'TokenBoard')
  const backupDir = `${collectorDir}.tokenboard-upgrade-backup-${process.pid}`

  try {
    mkdirSync(collectorDir, { recursive: true })
    writeFileSync(join(collectorDir, 'sentinel.txt'), 'old collector')
    mkdirSync(replacementDir, { recursive: true })
    writeFileSync(join(replacementDir, 'sentinel.txt'), 'new collector')

    assert.throws(
      () =>
        runStep(
          {
            command: 'replace',
            args: [replacementDir, collectorDir, backupDir],
            options: {}
          },
          {
            platform: 'linux',
            rename: (source, destination) => {
              if (source === replacementDir) {
                const error = new Error('cross-device rename')
                error.code = 'EXDEV'
                throw error
              }
              return renameSync(source, destination)
            },
            copy: (source, destination, options) => {
              if (destination === collectorDir) throw new Error('replacement copy failed')
              return cpSync(source, destination, options)
            },
            remove: rmSync,
            log: () => {}
          }
        ),
      /replacement copy failed/
    )

    assert.equal(readFileSync(join(collectorDir, 'sentinel.txt'), 'utf8'), 'old collector')
    assert.equal(existsSync(backupDir), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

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

test('refuses to copy into the TokenBoard config directory', () => {
  assert.throws(
    () =>
      buildUpgradePlan({
        collectorDir: '/home/user/.tokenboard/TokenBoard',
        skillDir: '/home/user/.tokenboard',
        configDir: '/home/user/.tokenboard',
        repoUrl: 'https://github.com/example/TokenBoard.git',
        packageManager: 'pnpm',
        collectorExists: true,
        collectorIsGitRepo: true
      }),
    /Refusing to replace TokenBoard config directory/
  )
})

test('refuses to replace the config directory as a non-git collector during upgrade', () => {
  assert.throws(
    () =>
      buildUpgradePlan({
        collectorDir: '/home/user/.tokenboard',
        skillDir: '/home/user/.codex/skills/tokenboard',
        configDir: '/home/user/.tokenboard',
        repoUrl: 'https://github.com/example/TokenBoard.git',
        packageManager: 'pnpm',
        collectorExists: true,
        collectorIsGitRepo: false,
        workDir: '/home/user/.tokenboard/upgrade-work'
      }),
    /Refusing to replace TokenBoard config directory as collector checkout/
  )
})

test('refuses a case-variant Windows config directory as a non-git collector', () => {
  assert.throws(
    () =>
      buildUpgradePlan({
        collectorDir: 'C:\\Users\\example\\.tokenboard',
        skillDir: 'C:\\Users\\example\\.codex\\skills\\tokenboard',
        configDir: 'c:\\users\\example\\.TOKENBOARD',
        repoUrl: 'https://github.com/example/TokenBoard.git',
        packageManager: 'pnpm',
        collectorExists: true,
        collectorIsGitRepo: false,
        workDir: 'C:\\Users\\example\\.tokenboard\\upgrade-work',
        platform: 'win32'
      }),
    /Refusing to replace TokenBoard config directory as collector checkout/
  )
})

test('archive fallback also refuses to install the skill into the config directory', async () => {
  const calls = []
  await assert.rejects(
    () =>
      runUpgrade({
        flags: { 'skill-dir': '/home/user/.tokenboard' },
        env: {
          TOKENBOARD_STATE_DIR: upgradeStateDir,
          TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard',
          TOKENBOARD_COLLECTOR_DIR: '/home/user/.tokenboard/TokenBoard'
        },
        readConfigFile: () => ({
          collectorDir: '/home/user/.tokenboard/TokenBoard',
          repoUrl: 'https://github.com/example/TokenBoard.git',
          packageManager: 'pnpm'
        }),
        mergeConfigFile: (...args) => calls.push({ command: 'mergeConfig', args }),
        configDirectory: '/home/user/.tokenboard',
        exists: () => false,
        spawn: (command, args) => {
          calls.push({ command, args })
          if (command === 'git') return { status: 1 }
          return { status: 0 }
        },
        copy: (...args) => calls.push({ command: 'copy', args }),
        mkdir: (...args) => calls.push({ command: 'mkdir', args }),
        writeFile: (...args) => calls.push({ command: 'writeFile', args }),
        readDir: () => [{ name: 'TokenBoard-main', isDirectory: () => true }],
        remove: (...args) => calls.push({ command: 'remove', args }),
        log: () => {}
      }),
    /Refusing to replace TokenBoard config directory/
  )
  assert.equal(
    calls.some((call) => call.command === 'copy'),
    false
  )
  assert.equal(
    calls.some((call) => call.command === 'mergeConfig'),
    false
  )
})

test('archive fallback restores the existing collector when install fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-rollback-'))
  const collectorDir = join(root, 'TokenBoard')
  const configDir = join(root, 'config')
  const skillDir = join(root, 'skill')
  const workDir = join(configDir, 'upgrade-work')

  try {
    mkdirSync(join(collectorDir, 'skills', 'tokenboard'), { recursive: true })
    writeFileSync(join(collectorDir, 'sentinel.txt'), 'old collector')

    assert.throws(
      () =>
        runArchiveFallback({
          archiveUrls: ['https://example.test/tokenboard.zip'],
          collectorDir,
          configDir,
          skillDir,
          workDir,
          platform: 'linux',
          spawn: (command, args) => {
            if (command === 'curl') {
              writeFileSync(args[args.indexOf('-o') + 1], 'archive')
              return { status: 0 }
            }
            if (command === 'unzip') {
              const extractDir = args[args.indexOf('-d') + 1]
              const extractedRoot = join(extractDir, 'TokenBoard-main')
              mkdirSync(join(extractedRoot, 'skills', 'tokenboard'), { recursive: true })
              writeFileSync(join(extractedRoot, 'sentinel.txt'), 'new collector')
              return { status: 0 }
            }
            if (command === 'corepack') return { status: 17 }
            return { status: 0 }
          },
          copy: cpSync,
          mkdir: mkdirSync,
          readDir: readdirSync,
          remove: rmSync,
          rename: renameSync
        }),
      /corepack failed with exit code 17/
    )

    assert.equal(readFileSync(join(collectorDir, 'sentinel.txt'), 'utf8'), 'old collector')
    assert.equal(existsSync(join(collectorDir, 'skills', 'tokenboard')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Windows junctions carry absolute targets, so the archive fallback must
// relink dependencies once the staged tree has been moved into place — the
// same repair the git plans carry. The second install runs against the final
// location, after the move.
test('archive fallback relinks dependencies after the move on Windows', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-archive-relink-'))
  const collectorDir = join(root, 'TokenBoard')
  const configDir = join(root, 'config')
  const skillDir = join(root, 'skill')
  const workDir = join(configDir, 'upgrade-work')

  try {
    mkdirSync(join(collectorDir, 'skills', 'tokenboard'), { recursive: true })
    writeFileSync(join(collectorDir, 'sentinel.txt'), 'old collector')

    const corepackCalls = []
    runArchiveFallback({
      archiveUrls: ['https://example.test/tokenboard.zip'],
      collectorDir,
      configDir,
      skillDir,
      workDir,
      platform: 'win32',
      spawn: (command, args, options = {}) => {
        if (command === 'curl') {
          writeFileSync(args[args.indexOf('-o') + 1], 'archive')
          return { status: 0 }
        }
        if (command === 'powershell.exe') {
          const script = String(args.at(-1))
          if (script.includes('Invoke-WebRequest')) {
            // win32 downloads through powershell too: satisfy the -OutFile.
            const match = /-OutFile '([^']+)'/.exec(script)
            writeFileSync(match[1], 'archive')
            return { status: 0 }
          }
          // win32 extracts through Expand-Archive.
          const match = /-DestinationPath '([^']+)'/.exec(script)
          const extractedRoot = join(match[1], 'TokenBoard-main')
          mkdirSync(join(extractedRoot, 'skills', 'tokenboard'), { recursive: true })
          writeFileSync(join(extractedRoot, 'sentinel.txt'), 'new collector')
          return { status: 0 }
        }
        if (command === 'corepack.cmd' || command === 'corepack') {
          corepackCalls.push({ command, options })
          return { status: 0 }
        }
        return { status: 0 }
      },
      copy: cpSync,
      mkdir: mkdirSync,
      readDir: readdirSync,
      remove: rmSync,
      rename: renameSync,
      log: () => {}
    })

    assert.equal(readFileSync(join(collectorDir, 'sentinel.txt'), 'utf8'), 'new collector')
    assert.equal(corepackCalls.length, 2, 'the fallback must install before and after the move')
    assert.notEqual(corepackCalls[0].options.cwd, collectorDir, 'the first install runs in the staging tree')
    assert.equal(corepackCalls[1].options.cwd, collectorDir, 'the repair install runs in the final location')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive fallback removes a partially installed skill after a first install fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-skill-first-install-'))
  const collectorDir = join(root, 'TokenBoard')
  const configDir = join(root, 'config')
  const skillDir = join(root, 'skill')
  const workDir = join(configDir, 'upgrade-work')

  try {
    mkdirSync(join(collectorDir, 'skills', 'tokenboard'), { recursive: true })
    writeFileSync(join(collectorDir, 'sentinel.txt'), 'old collector')

    assert.throws(
      () =>
        runArchiveFallback({
          archiveUrls: ['https://example.test/tokenboard.zip'],
          collectorDir,
          configDir,
          skillDir,
          workDir,
          platform: 'linux',
          spawn: (command, args) => {
            if (command === 'curl') {
              writeFileSync(args[args.indexOf('-o') + 1], 'archive')
              return { status: 0 }
            }
            if (command === 'unzip') {
              const extractDir = args[args.indexOf('-d') + 1]
              const extractedRoot = join(extractDir, 'TokenBoard-main')
              mkdirSync(join(extractedRoot, 'skills', 'tokenboard'), { recursive: true })
              writeFileSync(join(extractedRoot, 'sentinel.txt'), 'new collector')
              return { status: 0 }
            }
            return { status: 0 }
          },
          copy: (source, destination, options) => {
            // The archive path now stages the skill beside the target; the copy
            // that can fail midway is the staging copy, not a copy into the live
            // directory.
            if (destination.startsWith(`${skillDir}.tokenboard-upgrade-staging-`)) {
              mkdirSync(destination, { recursive: true })
              writeFileSync(join(destination, 'partial.txt'), 'partial skill')
              throw new Error('skill copy failed')
            }
            return cpSync(source, destination, options)
          },
          mkdir: mkdirSync,
          readDir: readdirSync,
          remove: rmSync,
          rename: renameSync
        }),
      /skill copy failed/
    )

    assert.equal(existsSync(skillDir), false)
    assert.equal(readFileSync(join(collectorDir, 'sentinel.txt'), 'utf8'), 'old collector')
    // A leftover staging without the completion marker is exactly what the
    // launcher refuses to promote, so failing here cannot install a partial skill.
    const leftovers = readdirSync(root).filter((name) => name.includes('.tokenboard-upgrade-staging-'))
    for (const name of leftovers) {
      assert.equal(
        existsSync(join(root, name, '.tokenboard-skill-complete')),
        false,
        'a failed staging copy must not be marked complete'
      )
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive fallback restores an existing skill after a partial replacement fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-skill-rollback-'))
  const collectorDir = join(root, 'TokenBoard')
  const configDir = join(root, 'config')
  const skillDir = join(root, 'skill')
  const workDir = join(configDir, 'upgrade-work')

  try {
    mkdirSync(join(collectorDir, 'skills', 'tokenboard'), { recursive: true })
    writeFileSync(join(collectorDir, 'sentinel.txt'), 'old collector')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '# old skill')
    writeFileSync(join(skillDir, 'sentinel.txt'), 'old skill')

    assert.throws(
      () =>
        runArchiveFallback({
          archiveUrls: ['https://example.test/tokenboard.zip'],
          collectorDir,
          configDir,
          skillDir,
          workDir,
          platform: 'linux',
          spawn: (command, args) => {
            if (command === 'curl') {
              writeFileSync(args[args.indexOf('-o') + 1], 'archive')
              return { status: 0 }
            }
            if (command === 'unzip') {
              const extractDir = args[args.indexOf('-d') + 1]
              const extractedRoot = join(extractDir, 'TokenBoard-main')
              mkdirSync(join(extractedRoot, 'skills', 'tokenboard'), { recursive: true })
              writeFileSync(join(extractedRoot, 'sentinel.txt'), 'new collector')
              return { status: 0 }
            }
            return { status: 0 }
          },
          copy: cpSync,
          mkdir: mkdirSync,
          readDir: readdirSync,
          remove: rmSync,
          // Fail the second hop of the skill swap: the live tree has already been
          // renamed to the backup, so this exercises replaceDirectory's rollback.
          rename: (from, to) => {
            if (from.includes('.tokenboard-upgrade-staging-') && to === skillDir) {
              throw new Error('skill swap failed')
            }
            return renameSync(from, to)
          }
        }),
      /skill swap failed/
    )

    assert.equal(readFileSync(join(skillDir, 'sentinel.txt'), 'utf8'), 'old skill')
    assert.equal(existsSync(join(skillDir, 'partial.txt')), false)
    assert.equal(readFileSync(join(collectorDir, 'sentinel.txt'), 'utf8'), 'old collector')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive fallback preserves the original failure when workspace cleanup also fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-cleanup-error-'))
  const collectorDir = join(root, 'TokenBoard')
  const configDir = join(root, 'config')
  const skillDir = join(root, 'skill')
  const workDir = join(configDir, 'upgrade-work')
  let workDirRemovals = 0

  try {
    mkdirSync(collectorDir, { recursive: true })
    assert.throws(
      () =>
        runArchiveFallback({
          archiveUrls: ['https://example.test/tokenboard.zip'],
          collectorDir,
          configDir,
          skillDir,
          workDir,
          platform: 'linux',
          spawn: (command, args) => {
            if (command === 'curl') {
              mkdirSync(workDir, { recursive: true })
              writeFileSync(args[args.indexOf('-o') + 1], 'archive')
              return { status: 0 }
            }
            if (command === 'unzip') {
              const extractDir = args[args.indexOf('-d') + 1]
              const extractedRoot = join(extractDir, 'TokenBoard-main')
              mkdirSync(join(extractedRoot, 'skills', 'tokenboard'), { recursive: true })
              return { status: 0 }
            }
            if (command === 'corepack') return { status: 17 }
            return { status: 0 }
          },
          copy: cpSync,
          mkdir: mkdirSync,
          readDir: readdirSync,
          remove: (path, options) => {
            if (path === workDir) {
              workDirRemovals += 1
              if (workDirRemovals > 1) throw new Error('cleanup denied')
            }
            rmSync(path, options)
          },
          rename: renameSync
        }),
      /corepack failed with exit code 17; upgrade workspace cleanup failed: cleanup denied/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive fallback copies replacement directories across filesystems', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-cross-device-'))
  const collectorDir = join(root, 'TokenBoard')
  const configDir = join(root, 'config')
  const skillDir = join(root, 'skill')
  const workDir = join(configDir, 'upgrade-work')
  const backupDir = `${collectorDir}.tokenboard-upgrade-backup-${process.pid}`

  try {
    mkdirSync(join(collectorDir, 'skills', 'tokenboard'), { recursive: true })
    writeFileSync(join(collectorDir, 'sentinel.txt'), 'old collector')

    runArchiveFallback({
      archiveUrls: ['https://example.test/tokenboard.zip'],
      collectorDir,
      configDir,
      skillDir,
      workDir,
      platform: 'linux',
      spawn: (command, args) => {
        if (command === 'curl') {
          writeFileSync(args[args.indexOf('-o') + 1], 'archive')
          return { status: 0 }
        }
        if (command === 'unzip') {
          const extractDir = args[args.indexOf('-d') + 1]
          const extractedRoot = join(extractDir, 'TokenBoard-main')
          mkdirSync(join(extractedRoot, 'skills', 'tokenboard'), { recursive: true })
          writeFileSync(join(extractedRoot, 'sentinel.txt'), 'new collector')
          return { status: 0 }
        }
        return { status: 0 }
      },
      copy: cpSync,
      mkdir: mkdirSync,
      readDir: readdirSync,
      remove: rmSync,
      rename: (source, destination) => {
        if (source === collectorDir || source === join(workDir, 'TokenBoard')) {
          const error = new Error('cross-device rename')
          error.code = 'EXDEV'
          throw error
        }
        return renameSync(source, destination)
      }
    })

    assert.equal(readFileSync(join(collectorDir, 'sentinel.txt'), 'utf8'), 'new collector')
    assert.equal(existsSync(backupDir), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive fallback recovers an orphaned backup before a failed retry', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-orphan-'))
  const collectorDir = join(root, 'TokenBoard')
  const configDir = join(root, 'config')
  const skillDir = join(root, 'skill')
  const workDir = join(configDir, 'upgrade-work')
  const orphanBackupDir = `${collectorDir}.tokenboard-upgrade-backup-previous`

  try {
    mkdirSync(orphanBackupDir, { recursive: true })
    writeFileSync(join(orphanBackupDir, 'sentinel.txt'), 'old collector')

    assert.throws(
      () =>
        runArchiveFallback({
          archiveUrls: ['https://example.test/tokenboard.zip'],
          collectorDir,
          configDir,
          skillDir,
          workDir,
          platform: 'linux',
          spawn: (command) => (command === 'curl' ? { status: 17 } : { status: 0 }),
          copy: cpSync,
          mkdir: mkdirSync,
          readDir: readdirSync,
          remove: rmSync,
          rename: renameSync
        }),
      /curl failed with exit code 17/
    )

    assert.equal(readFileSync(join(collectorDir, 'sentinel.txt'), 'utf8'), 'old collector')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive fallback recovers the newest orphaned backup and retains older copies', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-multiple-orphans-'))
  const collectorDir = join(root, 'TokenBoard')
  const configDir = join(root, 'config')
  const skillDir = join(root, 'skill')
  const workDir = join(configDir, 'upgrade-work')
  const olderBackupDir = `${collectorDir}.tokenboard-upgrade-backup-older`
  const newerBackupDir = `${collectorDir}.tokenboard-upgrade-backup-newer`

  try {
    mkdirSync(olderBackupDir, { recursive: true })
    mkdirSync(newerBackupDir, { recursive: true })
    writeFileSync(join(olderBackupDir, 'sentinel.txt'), 'older collector')
    writeFileSync(join(newerBackupDir, 'sentinel.txt'), 'newer collector')
    // Name order and mtime order disagree on purpose: the backup whose name sorts
    // first must still lose to the one that is actually newer. The mtimes are set
    // explicitly because two directories created back to back share a timestamp on
    // filesystems with coarse mtime granularity (Windows), which would leave the
    // tie-break — the name — deciding and silently inverting the assertion.
    utimesSync(olderBackupDir, new Date('2026-10-01T00:00:00Z'), new Date('2026-10-01T00:00:00Z'))
    utimesSync(newerBackupDir, new Date('2026-10-02T00:00:00Z'), new Date('2026-10-02T00:00:00Z'))

    assert.throws(
      () =>
        runArchiveFallback({
          archiveUrls: ['https://example.test/tokenboard.zip'],
          collectorDir,
          configDir,
          skillDir,
          workDir,
          platform: 'linux',
          spawn: (command) => (command === 'curl' ? { status: 17 } : { status: 0 }),
          copy: cpSync,
          mkdir: mkdirSync,
          readDir: readdirSync,
          remove: rmSync,
          rename: renameSync
        }),
      /curl failed with exit code 17/
    )

    assert.equal(readFileSync(join(collectorDir, 'sentinel.txt'), 'utf8'), 'newer collector')
    assert.equal(existsSync(olderBackupDir), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive fallback keeps the upgraded collector when temporary workspace cleanup fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-workspace-cleanup-'))
  const collectorDir = join(root, 'TokenBoard')
  const configDir = join(root, 'config')
  const skillDir = join(root, 'skill')
  const workDir = join(configDir, 'upgrade-work')
  const logs = []
  let workDirRemovals = 0

  try {
    mkdirSync(join(collectorDir, 'skills', 'tokenboard'), { recursive: true })
    writeFileSync(join(collectorDir, 'sentinel.txt'), 'old collector')

    runArchiveFallback({
      archiveUrls: ['https://example.test/tokenboard.zip'],
      collectorDir,
      configDir,
      skillDir,
      workDir,
      platform: 'linux',
      spawn: (command, args) => {
        if (command === 'curl') {
          writeFileSync(args[args.indexOf('-o') + 1], 'archive')
          return { status: 0 }
        }
        if (command === 'unzip') {
          const extractDir = args[args.indexOf('-d') + 1]
          const extractedRoot = join(extractDir, 'TokenBoard-main')
          mkdirSync(join(extractedRoot, 'skills', 'tokenboard'), { recursive: true })
          writeFileSync(join(extractedRoot, 'sentinel.txt'), 'new collector')
          return { status: 0 }
        }
        return { status: 0 }
      },
      copy: cpSync,
      mkdir: mkdirSync,
      readDir: readdirSync,
      remove: (path, options) => {
        if (path === workDir) {
          workDirRemovals += 1
          if (workDirRemovals > 1) throw new Error('workspace cleanup denied')
        }
        return rmSync(path, options)
      },
      rename: renameSync,
      log: (message) => logs.push(message)
    })

    assert.equal(readFileSync(join(collectorDir, 'sentinel.txt'), 'utf8'), 'new collector')
    assert.equal(
      logs.some((message) => message.includes('temporary workspace cleanup failed: workspace cleanup denied')),
      true
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive fallback preserves an existing backup path by selecting a unique sibling', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-backup-collision-'))
  const collectorDir = join(root, 'TokenBoard')
  const configDir = join(root, 'config')
  const skillDir = join(root, 'skill')
  const workDir = join(configDir, 'upgrade-work')
  const existingBackupDir = `${collectorDir}.tokenboard-upgrade-backup-${process.pid}`

  try {
    mkdirSync(join(collectorDir, 'skills', 'tokenboard'), { recursive: true })
    writeFileSync(join(collectorDir, 'sentinel.txt'), 'old collector')
    mkdirSync(existingBackupDir, { recursive: true })
    writeFileSync(join(existingBackupDir, 'sentinel.txt'), 'recovery copy')

    runArchiveFallback({
      archiveUrls: ['https://example.test/tokenboard.zip'],
      collectorDir,
      configDir,
      skillDir,
      workDir,
      platform: 'linux',
      spawn: (command, args) => {
        if (command === 'curl') {
          writeFileSync(args[args.indexOf('-o') + 1], 'archive')
          return { status: 0 }
        }
        if (command === 'unzip') {
          const extractDir = args[args.indexOf('-d') + 1]
          const extractedRoot = join(extractDir, 'TokenBoard-main')
          mkdirSync(join(extractedRoot, 'skills', 'tokenboard'), { recursive: true })
          writeFileSync(join(extractedRoot, 'sentinel.txt'), 'new collector')
          return { status: 0 }
        }
        return { status: 0 }
      },
      copy: cpSync,
      mkdir: mkdirSync,
      readDir: readdirSync,
      remove: rmSync,
      rename: renameSync
    })

    assert.equal(readFileSync(join(collectorDir, 'sentinel.txt'), 'utf8'), 'new collector')
    assert.equal(readFileSync(join(existingBackupDir, 'sentinel.txt'), 'utf8'), 'recovery copy')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive fallback reports backup cleanup failure without failing the completed upgrade', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-backup-cleanup-'))
  const collectorDir = join(root, 'TokenBoard')
  const configDir = join(root, 'config')
  const skillDir = join(root, 'skill')
  const workDir = join(configDir, 'upgrade-work')
  const backupDir = `${collectorDir}.tokenboard-upgrade-backup-${process.pid}`
  const logs = []
  let backupRemovals = 0

  try {
    mkdirSync(collectorDir, { recursive: true })
    writeFileSync(join(collectorDir, 'sentinel.txt'), 'old collector')

    runArchiveFallback({
      archiveUrls: ['https://example.test/tokenboard.zip'],
      collectorDir,
      configDir,
      skillDir,
      workDir,
      platform: 'linux',
      spawn: (command, args) => {
        if (command === 'curl') {
          writeFileSync(args[args.indexOf('-o') + 1], 'archive')
          return { status: 0 }
        }
        if (command === 'unzip') {
          const extractDir = args[args.indexOf('-d') + 1]
          const extractedRoot = join(extractDir, 'TokenBoard-main')
          mkdirSync(join(extractedRoot, 'skills', 'tokenboard'), { recursive: true })
          writeFileSync(join(extractedRoot, 'sentinel.txt'), 'new collector')
          return { status: 0 }
        }
        return { status: 0 }
      },
      copy: cpSync,
      mkdir: mkdirSync,
      readDir: readdirSync,
      remove: (path, options) => {
        if (path === backupDir) {
          backupRemovals += 1
          if (backupRemovals > 0) throw new Error('backup cleanup denied')
        }
        return rmSync(path, options)
      },
      rename: renameSync,
      log: (message) => logs.push(message)
    })

    assert.equal(readFileSync(join(collectorDir, 'sentinel.txt'), 'utf8'), 'new collector')
    assert.equal(
      logs.some((message) => message.includes('old checkout cleanup failed: backup cleanup denied')),
      true
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive fallback also refuses to replace the config directory as collector checkout', async () => {
  const calls = []
  await assert.rejects(
    () =>
      runUpgrade({
        env: {
          TOKENBOARD_STATE_DIR: upgradeStateDir,
          TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard',
          TOKENBOARD_COLLECTOR_DIR: '/home/user/.tokenboard'
        },
        readConfigFile: () => ({
          collectorDir: '/home/user/.tokenboard',
          repoUrl: 'https://github.com/example/TokenBoard.git',
          packageManager: 'pnpm'
        }),
        mergeConfigFile: (...args) => calls.push({ command: 'mergeConfig', args }),
        configDirectory: '/home/user/.tokenboard',
        exists: (path) => path === '/home/user/.tokenboard',
        spawn: (command, args) => {
          calls.push({ command, args })
          if (command === 'git') return { status: 1 }
          return { status: 0 }
        },
        copy: (...args) => calls.push({ command: 'copy', args }),
        mkdir: (...args) => calls.push({ command: 'mkdir', args }),
        writeFile: (...args) => calls.push({ command: 'writeFile', args }),
        readDir: () => [{ name: 'TokenBoard-main', isDirectory: () => true }],
        remove: (...args) => calls.push({ command: 'remove', args }),
        log: () => {}
      }),
    /Refusing to replace TokenBoard config directory as collector checkout/
  )
  assert.equal(
    calls.some((call) => call.command === 'remove' && call.args[0] === '/home/user/.tokenboard'),
    false
  )
  assert.equal(
    calls.some((call) => call.command === 'mergeConfig'),
    false
  )
})

test('uses configured git repo URLs but ignores legacy zip download URLs', () => {
  assert.equal(
    resolveRepoUrl({
      flags: {},
      env: {},
      config: { repoUrl: 'https://github.com/example/TokenBoard.git' }
    }),
    'https://github.com/example/TokenBoard.git'
  )

  assert.equal(
    resolveRepoUrl({
      flags: {},
      env: {},
      config: { repoUrl: 'https://github.com/example/TokenBoard/archive/refs/heads/master.zip' }
    }),
    'https://github.com/evepupil/TokenBoard.git'
  )

  assert.equal(
    resolveRepoUrl({
      flags: { 'repo-url': 'https://github.com/example/fork.git' },
      env: { TOKENBOARD_REPO_URL: 'https://github.com/example/env.git' },
      config: { repoUrl: 'https://github.com/example/config.git' }
    }),
    'https://github.com/example/fork.git'
  )

  assert.equal(
    resolveRepoUrl({
      flags: {},
      env: {},
      config: { repoUrl: 'https://gitlab.example.com/example/TokenBoard' }
    }),
    'https://gitlab.example.com/example/TokenBoard'
  )
})

test('resolves archive fallback URLs from explicit, legacy, and github repo values', () => {
  assert.equal(
    resolveArchiveUrl({
      flags: { 'archive-url': '  https://example.test/tokenboard.zip  ' },
      env: {},
      config: {},
      repoUrl: 'https://github.com/example/TokenBoard.git'
    }),
    'https://example.test/tokenboard.zip'
  )

  assert.equal(
    resolveArchiveUrl({
      flags: {},
      env: {},
      config: { repoUrl: '  https://github.com/example/TokenBoard/archive/refs/heads/master.zip  ' },
      repoUrl: 'https://github.com/example/TokenBoard.git'
    }),
    'https://github.com/example/TokenBoard/archive/refs/heads/master.zip'
  )

  assert.equal(
    resolveArchiveUrl({
      flags: {},
      env: {},
      config: {},
      repoUrl: 'https://github.com/example/TokenBoard.git'
    }),
    'https://github.com/example/TokenBoard/archive/refs/heads/master.zip'
  )

  assert.equal(
    resolveArchiveUrl({
      flags: {},
      env: {},
      config: {},
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'research/agy-token-support-plan'
    }),
    'https://github.com/example/TokenBoard/archive/refs/heads/research%2Fagy-token-support-plan.zip'
  )

  assert.equal(
    resolveArchiveUrl({
      flags: {},
      env: {},
      config: {},
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'refs/tags/v1.2.3'
    }),
    'https://github.com/example/TokenBoard/archive/refs/tags/v1.2.3.zip'
  )

  assert.equal(
    resolveArchiveUrl({
      flags: {},
      env: {},
      config: {},
      repoUrl: 'https://github.com/example/token.board/'
    }),
    'https://github.com/example/token.board/archive/refs/heads/master.zip'
  )

  assert.equal(
    resolveArchiveUrl({
      flags: {},
      env: {},
      config: {},
      repoUrl: 'git@github.com:example/TokenBoard.git',
      repoRef: 'v1.2.3'
    }),
    'https://github.com/example/TokenBoard/archive/refs/heads/v1.2.3.zip'
  )

  assert.equal(
    resolveArchiveUrl({
      flags: {},
      env: {},
      config: {},
      repoUrl: 'ssh://git@github.com/example/TokenBoard.git',
      repoRef: 'refs/tags/v1.2.3'
    }),
    'https://github.com/example/TokenBoard/archive/refs/tags/v1.2.3.zip'
  )
})

test('archive fallback rejects non-GitHub git repos without an explicit archive URL', () => {
  assert.throws(
    () =>
      resolveArchiveUrl({
        flags: {},
        env: {},
        config: {},
        repoUrl: 'git@gitlab.example.com:example/TokenBoard.git'
      }),
    /Archive fallback requires a GitHub repo URL or explicit archive URL/
  )
})

test('resolves short repo refs to branch and raw archive fallback candidates', () => {
  assert.deepEqual(
    resolveArchiveUrls({
      flags: {},
      env: {},
      config: {},
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'v1.2.3'
    }),
    [
      'https://github.com/example/TokenBoard/archive/refs/heads/v1.2.3.zip',
      'https://github.com/example/TokenBoard/archive/v1.2.3.zip'
    ]
  )

  assert.deepEqual(
    resolveArchiveUrls({
      flags: {},
      env: {},
      config: {},
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: '0123456789abcdef0123456789abcdef01234567'
    }),
    [
      'https://github.com/example/TokenBoard/archive/refs/heads/0123456789abcdef0123456789abcdef01234567.zip',
      'https://github.com/example/TokenBoard/archive/0123456789abcdef0123456789abcdef01234567.zip'
    ]
  )
})

test('resolves qualified archive refs without raw fallback candidates', () => {
  assert.deepEqual(
    resolveArchiveUrls({
      flags: {},
      env: {},
      config: {},
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'refs/heads/feature/archive-fallback'
    }),
    ['https://github.com/example/TokenBoard/archive/refs/heads/feature%2Farchive-fallback.zip']
  )

  assert.deepEqual(
    resolveArchiveUrls({
      flags: {},
      env: {},
      config: {},
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'refs/tags/v1.2.3'
    }),
    ['https://github.com/example/TokenBoard/archive/refs/tags/v1.2.3.zip']
  )

  assert.deepEqual(
    resolveArchiveUrls({
      flags: { 'archive-url': 'https://example.test/tokenboard.zip' },
      env: {},
      config: {},
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'v1.2.3'
    }),
    ['https://example.test/tokenboard.zip']
  )
})

test('archive fallback retries a short tag ref after branch archive download fails', async () => {
  const calls = []
  await runUpgrade({
    flags: { 'repo-ref': 'v1.2.3' },
    platform: 'linux',
    env: {
      TOKENBOARD_STATE_DIR: upgradeStateDir,
      TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard',
      TOKENBOARD_COLLECTOR_DIR: '/home/user/.tokenboard/TokenBoard'
    },
    readConfigFile: () => ({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'pnpm'
    }),
    mergeConfigFile: (...args) => calls.push({ command: 'mergeConfig', args }),
    configDirectory: '/home/user/.tokenboard',
    exists: () => false,
    spawn: (command, args) => {
      calls.push({ command, args })
      if (command === 'git') return { status: 1 }
      if (command === 'curl' && args[1].endsWith('/archive/refs/heads/v1.2.3.zip')) return { status: 22 }
      return { status: 0 }
    },
    copy: (...args) => calls.push({ command: 'copy', args }),
    mkdir: (...args) => calls.push({ command: 'mkdir', args }),
    writeFile: (...args) => calls.push({ command: 'writeFile', args }),
    readDir: () => [{ name: 'TokenBoard-v1.2.3', isDirectory: () => true }],
    remove: (...args) => calls.push({ command: 'remove', args }),
    rename: (...args) => calls.push({ command: 'rename', args }),
    log: () => {}
  })

  assert.deepEqual(
    calls.filter((call) => call.command === 'curl').map((call) => call.args.slice(0, 2)),
    [
      ['-fL', 'https://github.com/example/TokenBoard/archive/refs/heads/v1.2.3.zip'],
      ['-fL', 'https://github.com/example/TokenBoard/archive/v1.2.3.zip']
    ]
  )
  assert(calls.some((call) => call.command === 'mergeConfig'))
})

test('archive fallback skips copying the installed skill onto itself', async () => {
  const calls = []
  await runUpgrade({
    flags: { 'skill-dir': '/home/user/.tokenboard/TokenBoard/skills/tokenboard' },
    env: {
      TOKENBOARD_STATE_DIR: upgradeStateDir,
      TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard',
      TOKENBOARD_COLLECTOR_DIR: '/home/user/.tokenboard/TokenBoard'
    },
    readConfigFile: () => ({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'pnpm'
    }),
    mergeConfigFile: (...args) => calls.push({ command: 'mergeConfig', args }),
    configDirectory: '/home/user/.tokenboard',
    exists: () => false,
    spawn: (command, args) => {
      calls.push({ command, args })
      if (command === 'git') return { status: 1 }
      return { status: 0 }
    },
    copy: (...args) => calls.push({ command: 'copy', args }),
    mkdir: (...args) => calls.push({ command: 'mkdir', args }),
    writeFile: (...args) => calls.push({ command: 'writeFile', args }),
    readDir: () => [{ name: 'TokenBoard-main', isDirectory: () => true }],
    remove: (...args) => calls.push({ command: 'remove', args }),
    rename: (...args) => calls.push({ command: 'rename', args }),
    log: () => {}
  })

  assert.equal(
    calls.some(
      (call) =>
        call.command === 'copy' &&
        call.args[0] === '/home/user/.tokenboard/TokenBoard/skills/tokenboard' &&
        call.args[1] === '/home/user/.tokenboard/TokenBoard/skills/tokenboard'
    ),
    false
  )
  assert(calls.some((call) => call.command === 'mergeConfig'))
})

test('windows archive fallback retries a short tag ref after branch archive download fails', async () => {
  const calls = []
  await runUpgrade({
    flags: { 'repo-ref': 'v1.2.3' },
    env: {
      TOKENBOARD_STATE_DIR: upgradeStateDir,
      TOKENBOARD_CONFIG_DIR: 'C:\\Users\\example\\.tokenboard',
      TOKENBOARD_COLLECTOR_DIR: 'C:\\Users\\example\\.tokenboard\\TokenBoard'
    },
    readConfigFile: () => ({
      collectorDir: 'C:\\Users\\example\\.tokenboard\\TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'pnpm'
    }),
    mergeConfigFile: (...args) => calls.push({ command: 'mergeConfig', args }),
    configDirectory: 'C:\\Users\\example\\.tokenboard',
    exists: () => false,
    platform: 'win32',
    spawn: (command, args) => {
      calls.push({ command, args })
      const script = args[4] ?? ''
      if (command === 'git') return { status: 1 }
      if (
        command === 'powershell.exe' &&
        script.includes('Invoke-WebRequest') &&
        script.includes('/archive/refs/heads/v1.2.3.zip')
      ) {
        return { status: 1 }
      }
      return { status: 0 }
    },
    copy: (...args) => calls.push({ command: 'copy', args }),
    mkdir: (...args) => calls.push({ command: 'mkdir', args }),
    writeFile: (...args) => calls.push({ command: 'writeFile', args }),
    readDir: () => [{ name: 'TokenBoard-v1.2.3', isDirectory: () => true }],
    remove: (...args) => calls.push({ command: 'remove', args }),
    rename: (...args) => calls.push({ command: 'rename', args }),
    log: () => {}
  })

  assert.deepEqual(
    calls
      .filter((call) => call.command === 'powershell.exe' && String(call.args[4]).includes('Invoke-WebRequest'))
      .map((call) => String(call.args[4]).match(/https:\/\/[^']+/)?.[0]),
    [
      'https://github.com/example/TokenBoard/archive/refs/heads/v1.2.3.zip',
      'https://github.com/example/TokenBoard/archive/v1.2.3.zip'
    ]
  )
  assert(calls.some((call) => call.command === 'mergeConfig'))
})

test('upgrade records the resolved commit and shows the from/to pair in the log', async () => {
  const collectorDir = '/home/user/.tokenboard/TokenBoard'
  const merged = []
  const lines = []

  await runUpgrade({
    flags: { 'repo-ref': 'master', 'skill-dir': `${collectorDir}/skills/tokenboard` },
    env: { TOKENBOARD_STATE_DIR: upgradeStateDir, TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard' },
    readConfigFile: () => ({
      collectorDir,
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'master',
      packageManager: 'pnpm',
      upgradedCommit: 'old0000000000000000000000000000000000000'
    }),
    mergeConfigFile: (patch) => merged.push(patch),
    configDirectory: '/home/user/.tokenboard',
    exists: (path) =>
      path === collectorDir ||
      path === `${collectorDir}/.git` ||
      path === `${collectorDir}/skills/tokenboard/scripts/refresh-notify-handler.mjs`,
    spawn: (command, args) => {
      if (command === 'git' && args[0] === 'status') return { status: 0, stdout: '' }
      if (command === 'git' && args[0] === 'rev-parse')
        return { status: 0, stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabeef00\n' }
      return { status: 0, stdout: '' }
    },
    log: (line) => lines.push(line)
  })

  const patch = merged[merged.length - 1]
  assert.equal(patch.upgradedCommit, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabeef00')
  const upgradeLine = lines.find((line) => line.includes('upgraded'))
  assert.match(upgradeLine, /old0000000000000000000000000000000000000/)
  assert.match(upgradeLine, /beef00/)
})

test('archive-style upgrades leave upgradedCommit null when rev-parse fails', async () => {
  const collectorDir = '/home/user/.tokenboard/TokenBoard'
  const merged = []

  await runUpgrade({
    flags: { 'repo-ref': 'master', 'skill-dir': `${collectorDir}/skills/tokenboard` },
    env: { TOKENBOARD_STATE_DIR: upgradeStateDir, TOKENBOARD_CONFIG_DIR: '/home/user/.tokenboard' },
    readConfigFile: () => ({
      collectorDir,
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'master',
      packageManager: 'pnpm'
    }),
    mergeConfigFile: (patch) => merged.push(patch),
    configDirectory: '/home/user/.tokenboard',
    exists: (path) =>
      path === collectorDir || path === `${collectorDir}/skills/tokenboard/scripts/refresh-notify-handler.mjs`,
    mkdir: () => {},
    copy: () => {},
    remove: () => {},
    rename: () => {},
    readDir: () => [],
    spawn: (command, args) => {
      // The collector checkout is not a git repo (archive-style install), so the git plan
      // runs the archive fallback; its extracted checkout also cannot resolve a commit.
      if (command === 'git' && args[0] === 'rev-parse')
        return { status: 128, stdout: '', stderr: 'fatal: not a git repository' }
      return { status: 0, stdout: '' }
    },
    log: () => {}
  })

  assert.equal(merged[merged.length - 1].upgradedCommit, null)
})

test('migrateToBinaryClient installs the release and flips clientType without touching the checkout', async () => {
  const merged = []
  const installed = []
  const result = await migrateToBinaryClient({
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

test('runUpgrade migrates only after releasing the self-update lock', async () => {
  const stateDir = scratchDir('tokenboard-migrate-lock-')
  let lockHeldDuringMigration = null
  let migrated = false
  await runUpgrade({
    flags: { 'repo-ref': 'master', 'skill-dir': '/home/user/.tokenboard/TokenBoard/skills/tokenboard' },
    env: { TOKENBOARD_STATE_DIR: stateDir, TOKENBOARD_CONFIG_DIR: stateDir },
    readConfigFile: () => ({
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'pnpm'
    }),
    mergeConfigFile: () => {},
    exists: (path) => path === '/home/user/.tokenboard/TokenBoard' || path === '/home/user/.tokenboard/TokenBoard/.git',
    spawn: (command, args) => {
      if (command === 'git' && args[0] === 'status') return { status: 0, stdout: '' }
      return { status: 0, stdout: '' }
    },
    log: () => {},
    autoMigrate: async () => {
      // The bootstrap installer retakes this exact lock; acquiring it here
      // is the real proof that runUpgrade let go of it before migrating.
      const { acquireLock, releaseLock } = await import('./coordinator-lock.mjs')
      const { selfUpdateLockFileName, stateLockRuntime } = await import('./state-lock-runtime.mjs')
      const runtime = stateLockRuntime({ lockTimeoutMs: 0 })
      const probe = acquireLock(join(stateDir, selfUpdateLockFileName), runtime)
      lockHeldDuringMigration = probe === null
      if (probe) releaseLock(join(stateDir, selfUpdateLockFileName), runtime, probe)
      migrated = true
      return { clientType: 'binary' }
    }
  })
  assert.equal(migrated, true)
  assert.equal(lockHeldDuringMigration, false, 'the bootstrap install retakes this lock and would deadlock')
})

test('runUpgrade runs the default migration callback when none is injected', async () => {
  const stateDir = scratchDir('tokenboard-migrate-default-')
  const checkout = scratchDir('tokenboard-migrate-default-checkout-')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  mkdirSync(join(checkout, 'skills', 'tokenboard'), { recursive: true })
  writeFileSync(join(checkout, 'skills', 'tokenboard', 'SKILL.md'), 'x')
  writeFileSync(
    join(stateDir, 'config.json'),
    JSON.stringify({
      collectorDir: checkout,
      repoUrl: 'https://github.com/evepupil/TokenBoard.git',
      packageManager: 'pnpm'
    })
  )
  const server = createServer((request, response) => {
    response.statusCode = 404
    response.end('no releases here')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const logs = []
  let result
  try {
    // No autoMigrate: the production default must fire. The custom base URL
    // in the environment makes the guard refuse the migration (returns null
    // and lands in result.migration); an absent callback would leave the
    // key undefined instead.
    result = await runUpgrade({
      flags: { 'repo-ref': 'master', 'skill-dir': join(checkout, 'skills', 'tokenboard') },
      env: {
        TOKENBOARD_STATE_DIR: stateDir,
        TOKENBOARD_CONFIG_DIR: stateDir,
        TOKENBOARD_RELEASE_BASE_URL: `http://127.0.0.1:${server.address().port}`
      },
      readConfigFile: () => ({
        collectorDir: checkout,
        repoUrl: 'https://github.com/evepupil/TokenBoard.git',
        packageManager: 'pnpm'
      }),
      mergeConfigFile: () => {},
      exists: (path) => path === checkout || path === join(checkout, '.git'),
      spawn: () => ({ status: 0, stdout: '' }),
      log: (line) => logs.push(line)
    })
  } finally {
    server.close()
  }
  assert.ok('migration' in result, 'the default migration callback never ran')
  assert.equal(result.migration, null)
})

// runUpgrade must pass its run bindings into the migration callback: a
// closure that captured them before destructuring never saw `flags`, so an
// explicit --client git reached maybeMigrate as {} and the checkout was
// migrated anyway. A spy callback pins the wiring; the default callback's own
// guard behavior is pinned by the defaultAutoMigrate tests below.
test('runUpgrade hands the run flags to the migration callback', async () => {
  const checkout = scratchDir('tokenboard-migrate-wiring-')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  const calls = []
  const result = await runUpgrade({
    flags: { client: 'git', 'repo-ref': 'master', 'skill-dir': join(checkout, 'skills', 'tokenboard') },
    env: { TOKENBOARD_STATE_DIR: checkout, TOKENBOARD_CONFIG_DIR: checkout },
    readConfigFile: () => ({
      collectorDir: checkout,
      repoUrl: defaultRepoUrl,
      packageManager: 'pnpm'
    }),
    mergeConfigFile: (patch) => ({ ...patch }),
    autoMigrate: async (input) => {
      calls.push(input)
      return null
    },
    exists: (path) => path === checkout || path === join(checkout, '.git'),
    spawn: () => ({ status: 0, stdout: '' }),
    log: () => {},
    warn: () => {}
  })
  assert.ok('migration' in result, 'the migration callback never ran')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].flags.client, 'git')
  assert.equal(calls[0].env.TOKENBOARD_CONFIG_DIR, checkout)
})

test('maybeMigrateToBinaryAfterUpgrade migrates a default-feed git install', async () => {
  const calls = []
  const merged = []
  const checkout = scratchDir('tokenboard-migrate-')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  const result = await maybeMigrateToBinaryAfterUpgrade({
    flags: {},
    env: {},
    config: { collectorDir: checkout },
    collectDir: checkout,
    configDirectory: '/home/user/.tokenboard',
    readSavedConfig: () => ({}),
    install: async (options) => {
      calls.push(options)
      return { version: '9.9.9', path: '/home/user/.tokenboard/bin/tokenboard' }
    },
    mergeConfigFile: (patch) => {
      merged.push(patch)
      return { ...patch }
    },
    log: () => {}
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].repo, defaultReleaseRepo)
  assert.deepEqual(merged, [{ clientType: 'binary' }])
  assert.equal(result.clientType, 'binary')
})

test('maybeMigrateToBinaryAfterUpgrade never re-migrates a recorded git rollback', async () => {
  let installed = 0
  const checkout = scratchDir('tokenboard-migrate-rollback-')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  const result = await maybeMigrateToBinaryAfterUpgrade({
    flags: {},
    env: {},
    config: { clientType: 'git', collectorDir: checkout },
    collectDir: checkout,
    configDirectory: '/home/user/.tokenboard',
    install: async () => {
      installed++
      return { version: '9.9.9' }
    },
    mergeConfigFile: () => ({}),
    log: () => {}
  })
  assert.equal(result, null)
  assert.equal(installed, 0)
})

test('maybeMigrateToBinaryAfterUpgrade keeps custom feeds and perSource installs untouched', async () => {
  let installed = 0
  const config = { collectorDir: '/home/user/.tokenboard/TokenBoard', releaseRepo: 'someone/mirror' }
  const result = await maybeMigrateToBinaryAfterUpgrade({
    flags: {},
    env: {},
    config,
    collectDir: '/home/user/.tokenboard/TokenBoard',
    configDirectory: '/home/user/.tokenboard',
    // Inject the saved config: without it this reads the machine's real
    // config.json, and whichever guard fires first there (a recorded
    // clientType on a live install, the missing checkout in CI) decides the
    // result before the recorded-feed guard is ever reached.
    readSavedConfig: () => config,
    install: async () => {
      installed++
      return { version: '9.9.9' }
    },
    mergeConfigFile: () => ({}),
    log: () => {}
  })
  assert.equal(result, null)
  assert.equal(installed, 0)

  let mixedInstalled = 0
  const mixedConfig = { collectorDir: '/home/user/.tokenboard/TokenBoard', perSource: { pi: 'ts' } }
  const mixed = await maybeMigrateToBinaryAfterUpgrade({
    flags: {},
    env: {},
    config: mixedConfig,
    collectDir: '/home/user/.tokenboard/TokenBoard',
    configDirectory: '/home/user/.tokenboard',
    readSavedConfig: () => mixedConfig,
    install: async () => {
      mixedInstalled++
      return { version: '9.9.9' }
    },
    mergeConfigFile: () => ({}),
    log: () => {}
  })
  assert.equal(mixed, null)
  assert.equal(mixedInstalled, 0)
})

// A recorded checkout source is an explicit choice: a fork's client code is
// not on the default feed, and a pinned ref is not tracked by it. Migrating
// either silently moves the collecting code away from what the operator chose.
test('maybeMigrateToBinaryAfterUpgrade keeps fork checkouts and pinned refs untouched', async () => {
  const checkout = scratchDir('tokenboard-migrate-source-')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  let installed = 0
  const install = async () => {
    installed++
    return { version: '9.9.9' }
  }

  const fork = await maybeMigrateToBinaryAfterUpgrade({
    flags: {},
    env: {},
    config: { collectorDir: checkout, repoUrl: 'https://github.com/someone/fork.git' },
    collectDir: checkout,
    configDirectory: '/home/user/.tokenboard',
    readSavedConfig: () => ({}),
    install,
    mergeConfigFile: () => ({}),
    log: () => {}
  })
  assert.equal(fork, null)

  const pinned = await maybeMigrateToBinaryAfterUpgrade({
    flags: {},
    env: {},
    config: { collectorDir: checkout, repoRef: 'feat/some-branch' },
    collectDir: checkout,
    configDirectory: '/home/user/.tokenboard',
    readSavedConfig: () => ({}),
    install,
    mergeConfigFile: () => ({}),
    log: () => {}
  })
  assert.equal(pinned, null)
  assert.equal(installed, 0)

  // The default URL recorded explicitly is not a choice: the guard must not
  // over-block the installs the migration exists for.
  const explicitDefault = await maybeMigrateToBinaryAfterUpgrade({
    flags: {},
    env: {},
    config: { collectorDir: checkout, repoUrl: defaultRepoUrl },
    collectDir: checkout,
    configDirectory: '/home/user/.tokenboard',
    readSavedConfig: () => ({}),
    install,
    mergeConfigFile: (patch) => ({ ...patch }),
    log: () => {}
  })
  assert.equal(installed, 1)
  assert.equal(explicitDefault.clientType, 'binary')
})

test('maybeMigrateToBinaryAfterUpgrade treats a default-branch repoRef as the default feed', async () => {
  // Pre-GA installs made from the official install page recorded repoRef
  // 'master' (the page pins TOKENBOARD_COLLECTOR_REF) without ever choosing a
  // source; blocking on that ref would keep exactly the legacy installs this
  // migration targets on the checkout forever.
  const checkout = scratchDir('tokenboard-migrate-default-ref-')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  let installed = 0
  const install = async () => {
    installed++
    return { version: '9.9.9' }
  }
  for (const repoRef of ['master', 'main']) {
    const result = await maybeMigrateToBinaryAfterUpgrade({
      flags: {},
      env: {},
      config: { collectorDir: checkout, repoRef },
      collectDir: checkout,
      configDirectory: '/home/user/.tokenboard',
      readSavedConfig: () => ({}),
      install,
      mergeConfigFile: (patch) => ({ ...patch }),
      log: () => {}
    })
    assert.equal(result?.clientType, 'binary', `repoRef ${repoRef} must migrate`)
  }
  assert.equal(installed, 2)
})

test('defaultAutoMigrate forwards the run flags so an explicit --client git blocks the migration', async () => {
  const checkout = scratchDir('tokenboard-migrate-flags-')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  let installed = 0
  const result = await defaultAutoMigrate({
    flags: { client: 'git' },
    env: {},
    collectDir: checkout,
    readConfigFile: () => ({ collectorDir: checkout }),
    install: async () => {
      installed++
      throw new Error('the migration must not run for an explicit --client git')
    }
  })
  assert.equal(result, null)
  assert.equal(installed, 0)
})

test('defaultAutoMigrate installs into the config directory, never the state directory', async () => {
  const checkout = scratchDir('tokenboard-migrate-dirs-')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  const installs = []
  await assert.rejects(
    defaultAutoMigrate({
      env: {
        TOKENBOARD_STATE_DIR: '/home/user/.state',
        TOKENBOARD_CONFIG_DIR: '/home/user/.config-root'
      },
      collectDir: checkout,
      readConfigFile: () => ({ collectorDir: checkout }),
      install: async (options) => {
        installs.push(options)
        // Stop before mergeConfigFile would write anything real.
        throw new Error('sentinel stop')
      }
    }),
    /sentinel stop/
  )
  assert.equal(installs.length, 1)
  assert.equal(installs[0].configDir, normalize('/home/user/.config-root'))
})

test('defaultAutoMigrate reads through the injected config reader', async () => {
  // readConfig() resolves through process.env; a caller that injected its own
  // reader must be obeyed. A regression to the process-wide reader would
  // swallow this sentinel and migrate against the wrong config.
  await assert.rejects(
    defaultAutoMigrate({
      readConfigFile: () => {
        throw Object.assign(new Error('config reader sentinel'), { code: 'EACCES' })
      }
    }),
    /config reader sentinel/
  )
})

test('maybeMigrateToBinaryAfterUpgrade leaves already-binary installs alone', async () => {
  let installed = 0
  const result = await maybeMigrateToBinaryAfterUpgrade({
    flags: {},
    env: {},
    config: { clientType: 'binary', collectorDir: '/home/user/.tokenboard/TokenBoard' },
    collectDir: '/home/user/.tokenboard/TokenBoard',
    configDirectory: '/home/user/.tokenboard',
    install: async () => {
      installed++
      return { version: '9.9.9' }
    },
    mergeConfigFile: () => ({}),
    log: () => {}
  })
  assert.equal(result, null)
  assert.equal(installed, 0)
})

test('migrateToBinaryClient honors an explicit release repo, tag and base URL', async () => {
  const installed = []
  await migrateToBinaryClient({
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

// runUpgrade takes self-update.lock before any sync guard runs, so it has to refuse a
// symlinked state directory itself: `link/` used to be followed here, writing the lock (and,
// in a real run, cursors and tokens) into the link's target.
test('runUpgrade refuses a symlinked state directory before writing its lock', async () => {
  if (process.platform === 'win32') return
  const root = scratchDir('tokenboard-upgrade-link-')
  const real = join(root, 'real')
  mkdirSync(real, { recursive: true })
  const link = join(root, 'link')
  symlinkSync(real, link)
  await assert.rejects(
    () =>
      runUpgrade({
        env: { TOKENBOARD_STATE_DIR: `${link}/.` },
        readConfigFile: () => {
          throw new Error('the guard must run before the config is read')
        },
        spawn: () => {
          throw new Error('the guard must run before any child process')
        },
        log: () => {}
      }),
    /must not be a symbolic link/
  )
  assert.deepEqual(readdirSync(real), [], 'no lock file may be written through the link')
})

test('migrateToBinaryClient rejects a bare --release-tag', async () => {
  await assert.rejects(
    () =>
      migrateToBinaryClient({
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

test('installs the archive skill through a marked staging swap', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-skill-staging-'))
  const collectorDir = join(root, 'TokenBoard')
  const skillDir = join(root, 'skill')
  try {
    mkdirSync(join(collectorDir, 'skills', 'tokenboard'), { recursive: true })
    writeFileSync(join(collectorDir, 'skills', 'tokenboard', 'sentinel.txt'), 'new skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '# old skill')
    writeFileSync(join(skillDir, 'sentinel.txt'), 'old skill')

    const renames = []
    installSkillFromCopy({
      collectorSkillDir: join(collectorDir, 'skills', 'tokenboard'),
      skillDir,
      copy: cpSync,
      remove: rmSync,
      rename: (from, to) => {
        renames.push([from, to])
        renameSync(from, to)
      }
    })

    assert.equal(readFileSync(join(skillDir, 'sentinel.txt'), 'utf8'), 'new skill')
    assert.ok(existsSync(join(skillDir, '.tokenboard-skill-complete')), 'the installed tree is marked complete')
    // Two hops, in this order: the live tree moves to the backup, then the
    // staging tree becomes the live tree. Never a direct copy into the target.
    const hops = renames.map(([from, to]) => [from.replace(/-\d+$/, ''), to.replace(/-\d+$/, '')])
    assert.equal(hops.length, 2)
    assert.equal(hops[0][0], skillDir.replace(/-\d+$/, ''))
    assert.match(hops[0][1], /\.tokenboard-upgrade-backup$/)
    assert.match(hops[1][0], /\.tokenboard-upgrade-staging$/)
    assert.equal(hops[1][1], skillDir.replace(/-\d+$/, ''))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the skill swap holds the launcher lock and releases it afterwards', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-swaplock-'))
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  const lockPath = join(stateDir, 'skill-swap.lock')
  let lockHeldDuringSwap = null
  withSkillSwapLock({
    stateDir,
    fn: () => {
      lockHeldDuringSwap = existsSync(lockPath)
    }
  })
  assert.equal(lockHeldDuringSwap, true, 'the swap must run under the launcher lock')
  assert.equal(existsSync(lockPath), false, 'the lock is released after the swap')
  rmSync(root, { recursive: true, force: true })
})

test('the skill swap refuses to run while another holder owns the lock', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-swaplock-busy-'))
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(
    join(stateDir, 'skill-swap.lock'),
    JSON.stringify({ pid: process.pid, token: 'other', startedAt: new Date().toISOString() })
  )
  let ran = false
  assert.throws(
    () =>
      withSkillSwapLock({
        stateDir,
        fn: () => {
          ran = true
        },
        runtime: { budgetMs: 0 }
      }),
    /Another TokenBoard skill-directory swap/
  )
  assert.equal(ran, false)
  rmSync(root, { recursive: true, force: true })
})

// A stub that records calls but forgets one fs primitive lets a step write into
// the real source tree (the staging directories this test was added after). Run
// the full upgrade suite's sibling helpers and assert nothing appears beside the
// repository's own skill directory.
test('running the upgrade plan never writes beside the repository skill directory', () => {
  const repoSkills = fileURLToPath(new URL('../..', import.meta.url))
  const before = new Set(readdirSync(repoSkills))
  const steps = buildUpgradePlan({
    collectorDir: '/home/user/.tokenboard/TokenBoard',
    skillDir: join(repoSkills, 'tokenboard'),
    repoUrl: 'https://github.com/example/TokenBoard.git',
    packageManager: 'pnpm',
    collectorExists: true,
    collectorIsGitRepo: true,
    skillExists: true,
    platform: 'linux'
  })
  const calls = []
  const runtime = {
    spawn: (...args) => (calls.push(['spawn', ...args]), { status: 0 }),
    copy: (...args) => calls.push(['copy', ...args]),
    remove: (...args) => calls.push(['remove', ...args]),
    rename: (...args) => calls.push(['rename', ...args]),
    mkdir: (...args) => calls.push(['mkdir', ...args]),
    writeFile: (...args) => calls.push(['writeFile', ...args]),
    log: () => {},
    platform: 'linux',
    withSwapLock: (fn) => fn()
  }
  // Steps may fail (the stubs do not model git); what matters is that a failure
  // still leaves nothing beside the real skill directory.
  for (const step of steps) {
    try {
      runStep(step, runtime)
    } catch {
      // expected: the spawn stub returns no git stdout
    }
  }
  const after = new Set(readdirSync(repoSkills))
  assert.deepEqual(
    [...after].filter((name) => !before.has(name)),
    [],
    'no step may write beside the skill directory'
  )
  // And the marker step really did go through the injected writeFile.
  assert.ok(
    calls.some(([op]) => op === 'writeFile'),
    'the completion marker was written through the injected fs'
  )
})

test('the skill swap refuses to start when the record was stolen before the swap began', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-swaplock-lost-'))
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  let ran = false
  assert.throws(
    () =>
      withSkillSwapLock({
        stateDir,
        runtime: {
          // The record this run writes is immediately replaced by a racing
          // takeover before the ownership re-check reads it back.
          writeFile: (path, data, options) => {
            writeFileSync(
              path,
              JSON.stringify({ pid: 9999, token: 'stolen', startedAt: new Date().toISOString() }),
              options
            )
          }
        },
        fn: () => {
          ran = true
        }
      }),
    /Lost the TokenBoard skill-directory swap lock/
  )
  assert.equal(ran, false, 'the swap must not run on a lock the path no longer shows us holding')
  rmSync(root, { recursive: true, force: true })
})

// The swap-lock directory list dedupes by string. configDirFromEnv used to
// keep CONFIG_DIR exactly as spelled while resolveStateDir cleaned it, so a
// trailing separator or `.` segment named one directory twice and the nested
// acquisition timed out against the upgrade's own record, failing the whole
// upgrade with a bogus "another swap holds the lock" error.
test('swap-lock directories collapse different spellings of one directory', () => {
  const expected = normalize('/home/user/.tokenboard')
  for (const variant of ['/home/user/.tokenboard/', '/home/user/.tokenboard/.', '/home/user/.tokenboard']) {
    assert.deepEqual(upgradeSwapLockDirs({ TOKENBOARD_CONFIG_DIR: variant }), [expected])
    assert.deepEqual(
      upgradeSwapLockDirs({ TOKENBOARD_STATE_DIR: '/home/user/.tokenboard', TOKENBOARD_CONFIG_DIR: variant }),
      [expected]
    )
  }
  // Distinct directories keep their two locks.
  assert.deepEqual(upgradeSwapLockDirs({ TOKENBOARD_STATE_DIR: '/state', TOKENBOARD_CONFIG_DIR: '/config' }), [
    normalize('/state'),
    normalize('/config')
  ])
})

test('the skill swap holds the launcher lock in every directory a launcher could resolve', async () => {
  // The launcher's recovery resolves its lock through STATE_DIR first, then
  // CONFIG_DIR; a scheduled launcher's environment exports CONFIG_DIR only.
  // When the two differ, the upgrade must lock both: whichever directory the
  // racing launcher resolves, the swap is still serialized against it.
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-upgrade-swaplock-wiring-'))
  const stateDir = join(root, 'state')
  const configDir = join(root, 'config')
  const collectorDir = join(root, 'collector')
  const skillDir = join(root, 'skill')
  try {
    for (const dir of [stateDir, configDir, skillDir]) mkdirSync(dir, { recursive: true })
    mkdirSync(join(collectorDir, '.git'), { recursive: true })
    mkdirSync(join(collectorDir, 'skills', 'tokenboard', 'scripts'), { recursive: true })
    writeFileSync(join(collectorDir, 'skills', 'tokenboard', 'scripts', 'sync.mjs'), 'new skill tree')
    writeFileSync(join(skillDir, 'SKILL.md'), '# old skill')
    writeFileSync(join(skillDir, 'sync.mjs'), 'old skill tree')

    const lockSeen = { state: null, config: null }
    await runUpgrade({
      // Explicitly pin the skill directory: the default is this script's own
      // install location, which a test must never swap.
      flags: { 'skill-dir': skillDir },
      env: { TOKENBOARD_STATE_DIR: stateDir, TOKENBOARD_CONFIG_DIR: configDir },
      configDirectory: configDir,
      readConfigFile: () => ({
        collectorDir,
        repoUrl: defaultRepoUrl,
        // A pinned ref keeps the plan on fetch/checkout steps; the default
        // branch path would probe origin/HEAD, which this stub does not model.
        repoRef: 'main',
        packageManager: 'pnpm'
      }),
      mergeConfigFile: () => ({}),
      spawn: () => ({ status: 0, stdout: '' }),
      rename: (from, to) => {
        // Capture at the first hop of the skill swap, while the swap lock
        // (whatever directory it lives in) is held.
        if (from === skillDir || to === skillDir) {
          if (lockSeen.state === null) lockSeen.state = existsSync(join(stateDir, 'skill-swap.lock'))
          if (lockSeen.config === null) lockSeen.config = existsSync(join(configDir, 'skill-swap.lock'))
        }
        renameSync(from, to)
      },
      autoMigrate: () => null,
      log: () => {},
      warn: () => {}
    })

    assert.equal(lockSeen.state, true, 'the swap must hold the STATE_DIR lock (launcher prefers it)')
    assert.equal(
      lockSeen.config,
      true,
      'the swap must also hold the CONFIG_DIR lock: a scheduled launcher only exports CONFIG_DIR'
    )
    // The swap itself must have landed.
    assert.equal(readFileSync(join(skillDir, 'scripts', 'sync.mjs'), 'utf8'), 'new skill tree')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('refuses to replace a non-empty directory that is not a TokenBoard skill tree', () => {
  // The skill swap replaces its target wholesale and deletes the backup once it
  // succeeds; a misconfigured --skill-dir / TOKENBOARD_SKILL_DIR must not be
  // able to point that at an unrelated directory.
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-skill-dir-guard-'))
  try {
    const skillDir = join(root, 'skill')
    mkdirSync(skillDir)
    // First install (absent) and an empty directory are both replaceable.
    assertReplaceableSkillDir(join(root, 'missing'))
    assertReplaceableSkillDir(skillDir)
    // A real skill tree carries SKILL.md at its root.
    writeFileSync(join(skillDir, 'SKILL.md'), '# tree')
    assertReplaceableSkillDir(skillDir)
    const other = join(root, 'other')
    mkdirSync(other)
    writeFileSync(join(other, 'config.toml'), 'x')
    assert.throws(() => assertReplaceableSkillDir(other), /has no SKILL\.md/)
    // A regular file where the tree should be is refused as not a directory.
    const plainFile = join(root, 'plain-file')
    writeFileSync(plainFile, 'x')
    assert.throws(() => assertReplaceableSkillDir(plainFile), /not a directory/)
    assert.throws(
      () =>
        buildUpgradePlan({
          collectorDir: '/home/user/.tokenboard/TokenBoard',
          skillDir: other,
          repoUrl: 'https://github.com/example/TokenBoard.git',
          packageManager: 'pnpm',
          collectorExists: true,
          collectorIsGitRepo: true,
          platform: 'linux'
        }),
      /has no SKILL\.md/,
      'the plan must refuse before any step can move the directory aside'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive skill install clears a PID-stale backup before the swap', () => {
  // The pre-clean is best-effort, so without a direct assertion removing it
  // would keep every test green while a PID-reused leftover could fail the
  // swap's first rename in the field.
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-skill-copy-clean-'))
  try {
    const skillDir = join(root, 'skill')
    mkdirSync(skillDir)
    writeFileSync(join(skillDir, 'SKILL.md'), '# tree')
    const stagingDir = `${skillDir}.tokenboard-upgrade-staging-${process.pid}`
    const backupDir = `${skillDir}.tokenboard-upgrade-backup-${process.pid}`
    const removals = []
    installSkillFromCopy({
      collectorSkillDir: join(root, 'checkout-skill'),
      skillDir,
      copy: () => {},
      remove: (path) => removals.push(path),
      rename: () => {}
    })
    // staging pre-clean, backup pre-clean, then the post-success backup drop
    // replaceDirectory performs itself.
    assert.deepEqual(
      removals,
      [stagingDir, backupDir, backupDir],
      'staging and the stale backup are cleared before the copy'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive skill install refuses a non-skill directory before copying', () => {
  // The archive fallback replaces the skill tree through the same guard as the
  // git plan; deleting the guard wiring in installSkillFromCopy would leave a
  // misconfigured target replaceable by this path only.
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-skill-copy-guard-'))
  try {
    const skillDir = join(root, 'not-a-skill')
    mkdirSync(skillDir)
    writeFileSync(join(skillDir, 'README.txt'), 'x')
    let copied = false
    assert.throws(
      () =>
        installSkillFromCopy({
          collectorSkillDir: join(root, 'checkout-skill'),
          skillDir,
          copy: () => {
            copied = true
          },
          remove: () => {},
          rename: () => {}
        }),
      /has no SKILL\.md/
    )
    assert.equal(copied, false, 'nothing may be copied before the guard passes')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('automatic upgrade refuses a local branch posed as origin/HEAD', () => {
  // `symbolic-ref --short` abbreviates a local branch named origin/<x> to
  // "origin/<x>", which a prefix check would mistake for a remote-tracking
  // branch. The full ref must name refs/remotes/origin/ or the upgrade refuses.
  const collectorDir = process.cwd()
  assert.throws(
    () =>
      assertAutomaticUpgradeBranch({
        collectorDir,
        repoRef: null,
        spawn: (command, args) => {
          if (command !== 'git') throw new Error(`unexpected command: ${command}`)
          if (args.join('\u0000') === ['branch', '--show-current'].join('\u0000')) {
            return { status: 0, stdout: 'master\n' }
          }
          if (args.join('\u0000') === ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'].join('\u0000')) {
            return { status: 0, stdout: 'refs/heads/origin/main\n' }
          }
          throw new Error(`unexpected git arguments: ${args.join(' ')}`)
        }
      }),
    /unable to resolve the remote default branch/
  )
})

test('ensureDefaultBranch refuses a symbolic-ref that names no origin branch', () => {
  const responses = [
    'ref: refs/heads/main\tHEAD\n', // ls-remote --symref origin HEAD
    '', // config --replace-all remote.origin.fetch
    '', // fetch origin +refs/heads/main:refs/remotes/origin/main
    '', // remote set-head origin --auto
    'refs/remotes/origin/\n' // symbolic-ref refs/remotes/origin/HEAD — empty suffix
  ]
  let index = 0
  const runtime = {
    platform: 'linux',
    log: () => {},
    spawn: () => ({ status: 0, stdout: responses[index++] ?? '', stderr: '' })
  }
  assert.throws(
    () => runStep({ command: 'git-ensure-default-branch', args: [], options: {} }, runtime),
    /Unable to resolve origin default branch/
  )
})
