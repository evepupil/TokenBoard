import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildBinaryInstallConfig,
  buildInstallCollectorPlan,
  resolveGitInstallOptions,
  resolveInstallClientType
} from './install-collector.mjs'
import { defaultReleaseRepo } from './client-binary.mjs'

const collectorScript = fileURLToPath(new URL('./install-collector.mjs', import.meta.url))

function runCollector(args, configDir = '/nonexistent-tokenboard-collector-test') {
  const result = spawnSync(process.execPath, [collectorScript, ...args], {
    encoding: 'utf8',
    env: { ...process.env, TOKENBOARD_CONFIG_DIR: configDir }
  })
  return { status: result.status, stderr: result.stderr, stdout: result.stdout }
}

// A staged perSource install must not be flipped to the GA binary default by
// a bare re-run: its all-source runs would start failing the
// mapping-consistency check, and no automatic migration repairs it. The guard
// follows the map's consensus — a uniform go map keeps the binary default,
// since forcing git would break its all runs the other way around.
test('a bare re-run keeps a staged checkout perSource install on the checkout', () => {
  const saved = { perSource: { pi: 'ts' } }
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved }), 'git')
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { perSource: { pi: 'ts', codex: 'git' } } }),
    'git'
  )
  assert.equal(resolveInstallClientType({ flags: { client: 'binary' }, env: {}, saved }), 'binary')
  assert.equal(resolveInstallClientType({ flags: {}, env: { TOKENBOARD_CLIENT: 'binary' }, saved }), 'binary')
  // A uniform go map agrees with the binary default; a mixed map cannot run
  // `all` under either client, so it gives no signal and the default stands.
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved: { perSource: { pi: 'go' } } }), 'binary')
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { perSource: { pi: 'go', codex: 'ts' } } }),
    'binary'
  )
  // A recorded machine-wide client outranks the staging heuristic; the GA
  // default for everything else stays binary.
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { clientType: 'binary', perSource: { pi: 'ts' } } }),
    'binary'
  )
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved: {} }), 'binary')
})

test('a bare re-run keeps a checkout when the config pins a fork or ref', () => {
  // A recorded fork mirror (repoUrl) or pinned ref (repoRef) is an explicit
  // source choice; the GA binary default would silently drop it, so the same
  // guard that protects staged perSource installs covers these too.
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { repoUrl: 'https://github.com/someone/TokenBoard.git' } }),
    'git'
  )
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved: { repoRef: 'release-branch' } }), 'git')
  // A pin carried by this invocation's flags or environment is the same
  // explicit choice as a recorded one.
  assert.equal(resolveInstallClientType({ flags: { 'repo-ref': 'release-branch' }, env: {}, saved: {} }), 'git')
  assert.equal(
    resolveInstallClientType({ flags: {}, env: { TOKENBOARD_REPO_REF: 'release-branch' }, saved: {} }),
    'git'
  )
  assert.equal(
    resolveInstallClientType({
      flags: { 'repo-url': 'https://github.com/someone/TokenBoard.git' },
      env: {},
      saved: {}
    }),
    'git'
  )
  // An explicit client flag still wins over the pin.
  assert.equal(
    resolveInstallClientType({ flags: { client: 'binary', 'repo-ref': 'release-branch' }, env: {}, saved: {} }),
    'binary'
  )
  // The project-default repoUrl alone is not a pin.
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { repoUrl: 'https://github.com/evepupil/TokenBoard.git' } }),
    'binary'
  )
  // Explicit choices still outrank the pin.
  assert.equal(
    resolveInstallClientType({
      flags: { client: 'binary' },
      env: {},
      saved: { repoUrl: 'https://github.com/someone/TokenBoard.git' }
    }),
    'binary'
  )
  assert.equal(
    resolveInstallClientType({ flags: {}, env: { TOKENBOARD_CLIENT: 'binary' }, saved: { repoRef: 'main' } }),
    'binary'
  )
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { clientType: 'binary', repoRef: 'main' } }),
    'binary'
  )
  // A ref naming the default branch is not a pin: the deployed install page
  // passes --repo-ref master to every official install prompt, and treating
  // it as an explicit choice would keep those installs off the binary client.
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved: { repoRef: 'master' } }), 'binary')
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved: { repoRef: 'main' } }), 'binary')
  assert.equal(resolveInstallClientType({ flags: { 'repo-ref': 'master' }, env: {}, saved: {} }), 'binary')
  assert.equal(resolveInstallClientType({ flags: {}, env: { TOKENBOARD_REPO_REF: 'main' }, saved: {} }), 'binary')
})

test('a bare --release-repo fails with one line instead of a stack', () => {
  const result = runCollector(['--client', 'binary', '--release-repo'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--release-repo requires a value/)
  assert.equal(result.stderr.includes('at Object'), false)
  assert.equal(result.stderr.trim().split('\n').length, 1)
})

test('a bare --release-tag fails with one line instead of installing latest', () => {
  const result = runCollector(['--client', 'binary', '--release-tag'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--release-tag requires a value/)
  assert.equal(result.stderr.trim().split('\n').length, 1)
})

// A config that exists but cannot be parsed must stop the install before anything is
// downloaded; the message names the file and the parse position, never its contents.
test('a malformed saved config stops the install instead of using defaults', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-installer-config-'))
  try {
    writeFileSync(join(directory, 'config.json'), '{"uploadToken": "tb_supersecret_XYZ",')
    const result = runCollector(['--client', 'binary'], directory)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /not valid JSON/)
    assert.equal(result.stderr.includes('tb_supersecret_XYZ'), false)
    assert.equal(result.stderr.trim().split('\n').length, 1)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// A bare re-run is the recovery path sync.mjs names ("run install-collector.mjs
// again"), so it must not reset a configured mirror, ref or package manager to
// the project defaults and quietly move the machine off them.
test('a bare re-run keeps the repo, ref and package manager the config records', () => {
  assert.deepEqual(
    resolveGitInstallOptions({
      flags: {},
      env: {},
      saved: {
        repoUrl: 'https://gitea.example/mirror/TokenBoard.git',
        repoRef: 'release',
        packageManager: 'bun'
      }
    }),
    {
      repoUrl: 'https://gitea.example/mirror/TokenBoard.git',
      repoRef: 'release',
      packageManager: 'bun'
    }
  )
})

test('explicit flags still outrank the saved config', () => {
  assert.deepEqual(
    resolveGitInstallOptions({
      flags: { 'repo-url': 'https://github.com/example/TokenBoard.git', 'repo-ref': 'main', 'package-manager': 'npm' },
      env: {},
      saved: { repoUrl: 'https://gitea.example/mirror/TokenBoard.git', repoRef: 'release', packageManager: 'bun' }
    }),
    {
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'main',
      packageManager: 'npm'
    }
  )
})

test('a first install still falls back to the project defaults', () => {
  assert.deepEqual(resolveGitInstallOptions({ flags: {}, env: {}, saved: {} }), {
    repoUrl: 'https://github.com/evepupil/TokenBoard.git',
    repoRef: null,
    packageManager: 'pnpm'
  })
})

test('clones the configured collector repo before installing dependencies', () => {
  assert.deepEqual(
    buildInstallCollectorPlan({
      dir: '/home/user/.tokenboard/TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'pnpm',
      exists: false,
      platform: 'linux'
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
        command: 'corepack',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      }
    ]
  )
})

test('updates the existing collector origin before pulling', () => {
  assert.deepEqual(
    buildInstallCollectorPlan({
      dir: '/home/user/.tokenboard/TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'npm',
      exists: true,
      isGitRepo: true,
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

test('pins an existing collector checkout to a configured ref', () => {
  assert.deepEqual(
    buildInstallCollectorPlan({
      dir: '/home/user/.tokenboard/TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'research/agy-token-support-plan',
      packageManager: 'pnpm',
      exists: true,
      isGitRepo: true,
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

test('anchors local commits before moving an existing checkout onto a configured branch', () => {
  // `checkout -B` force-moves the branch; a clean worktree can still hold
  // local commits that exist nowhere else, so the plan must anchor HEAD
  // before the move, exactly as the upgrade path does.
  assert.deepEqual(
    buildInstallCollectorPlan({
      dir: '/home/user/.tokenboard/TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      // Only refs/heads/* is the explicit-branch shape; a bare name goes
      // through git-fetch-branch-or-ref, which anchors internally.
      repoRef: 'refs/heads/main',
      packageManager: 'pnpm',
      exists: true,
      isGitRepo: true,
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
        args: ['fetch', '--depth', '1', 'origin', 'refs/heads/main'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git-anchor-head',
        args: ['main'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git',
        args: ['checkout', '-B', 'main', 'FETCH_HEAD'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git',
        args: ['config', 'branch.main.remote', 'origin'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      },
      {
        command: 'git',
        args: ['config', 'branch.main.merge', 'refs/heads/main'],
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

test('clones the configured collector ref when provided', () => {
  assert.deepEqual(
    buildInstallCollectorPlan({
      dir: '/home/user/.tokenboard/TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'research/agy-token-support-plan',
      packageManager: 'pnpm',
      exists: false,
      platform: 'linux'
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
        command: 'corepack',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: '/home/user/.tokenboard/TokenBoard' }
      }
    ]
  )
})

test('treats all-hex collector refs as branch candidates when installing', () => {
  assert.deepEqual(
    buildInstallCollectorPlan({
      dir: '/home/user/.tokenboard/TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'deadbeef',
      packageManager: 'pnpm',
      exists: false,
      platform: 'linux'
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

test('clones a configured full ref detached when provided', () => {
  assert.deepEqual(
    buildInstallCollectorPlan({
      dir: '/home/user/.tokenboard/TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      repoRef: 'refs/tags/v1.2.3',
      packageManager: 'pnpm',
      exists: false,
      platform: 'linux'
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

// Replacing an existing checkout must not destroy it before the replacement exists. The
// clone lands in a staging sibling first and is swapped in with a backup kept until the
// swap succeeds — the same replace-with-rollback the upgrade path uses — so a failed clone
// (offline, bad ref) leaves the original directory untouched instead of an empty one.
test('replaces an existing non-git collector directory only after a staged clone succeeds', () => {
  const dir = '/home/user/.tokenboard/TokenBoard'
  const stagingDir = `${dir}.tokenboard-install-staging-${process.pid}`
  const backupDir = `${dir}.tokenboard-upgrade-backup-${process.pid}`
  assert.deepEqual(
    buildInstallCollectorPlan({
      dir,
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'bun',
      exists: true,
      isGitRepo: false,
      platform: 'linux'
    }),
    [
      {
        command: 'remove',
        args: [stagingDir],
        options: { recursive: true, force: true }
      },
      {
        // A PID-reused leftover at the backup name would fail the swap's rename.
        command: 'remove',
        args: [backupDir],
        options: { recursive: true, force: true, bestEffort: true }
      },
      {
        command: 'git',
        args: ['clone', '--depth', '1', 'https://github.com/example/TokenBoard.git', stagingDir],
        options: {}
      },
      {
        command: 'corepack',
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: stagingDir }
      },
      {
        command: 'replace',
        args: [stagingDir, dir, backupDir],
        options: {}
      }
    ]
  )
})

// Windows reparse points carry absolute targets: on a machine without developer
// mode pnpm links node_modules through junctions, and the swap rename leaves
// them pointing at the staging path. The final-location install repairs that,
// so a win32 plan must carry one more install step AFTER the replace.
test('re-links dependencies after the staged swap on Windows', () => {
  const dir = 'C:\\Users\\example\\.tokenboard\\TokenBoard'
  const stagingDir = `${dir}.tokenboard-install-staging-${process.pid}`
  const backupDir = `${dir}.tokenboard-upgrade-backup-${process.pid}`
  const steps = buildInstallCollectorPlan({
    dir,
    repoUrl: 'https://github.com/example/TokenBoard.git',
    packageManager: 'pnpm',
    exists: true,
    isGitRepo: false,
    platform: 'win32'
  })
  const replaceIndex = steps.findIndex((step) => step.command === 'replace')
  assert.notEqual(replaceIndex, -1)
  // The swap keeps the old tree until the repair has relinked the new one, so
  // a failed repair still leaves the previous checkout at the backup path.
  assert.deepEqual(steps[replaceIndex].options, { keepBackup: true })
  assert.deepEqual(steps[replaceIndex + 1], {
    command: 'corepack.cmd',
    args: ['pnpm', 'install', '--frozen-lockfile'],
    options: { cwd: dir }
  })
  assert.deepEqual(steps[replaceIndex + 2], {
    command: 'remove',
    args: [backupDir],
    options: { recursive: true, force: true, bestEffort: true }
  })
  assert.equal(steps.length, replaceIndex + 3, 'the backup cleanup is the last step')
  const linuxSteps = buildInstallCollectorPlan({
    dir,
    repoUrl: 'https://github.com/example/TokenBoard.git',
    packageManager: 'pnpm',
    exists: true,
    isGitRepo: false,
    platform: 'linux'
  })
  assert.equal(linuxSteps.at(-1).command, 'replace', 'POSIX keeps the swap as the last step — no repair install')
  assert.deepEqual(linuxSteps.at(-1).options, {}, 'POSIX drops the backup inside the swap as before')
})

test('uses corepack pnpm for workspace dependency install on Windows', () => {
  assert.deepEqual(
    buildInstallCollectorPlan({
      dir: 'C:\\Users\\example\\.tokenboard\\TokenBoard',
      repoUrl: 'https://github.com/example/TokenBoard.git',
      packageManager: 'npm',
      exists: false,
      platform: 'win32'
    }).at(-1),
    {
      command: 'corepack.cmd',
      args: ['pnpm', 'install', '--frozen-lockfile'],
      options: { cwd: 'C:\\Users\\example\\.tokenboard\\TokenBoard' }
    }
  )
})

test('refuses to replace the config directory as a non-git collector', () => {
  assert.throws(
    () =>
      buildInstallCollectorPlan({
        dir: '/home/user/.tokenboard',
        configDir: '/home/user/.tokenboard',
        repoUrl: 'https://github.com/example/TokenBoard.git',
        packageManager: 'pnpm',
        exists: true,
        isGitRepo: false
      }),
    /Refusing to replace TokenBoard config directory/
  )
})

test('refuses a case-variant Windows config directory as a non-git collector', () => {
  assert.throws(
    () =>
      buildInstallCollectorPlan({
        dir: 'C:\\Users\\example\\.tokenboard',
        configDir: 'c:\\users\\example\\.TOKENBOARD',
        repoUrl: 'https://github.com/example/TokenBoard.git',
        packageManager: 'pnpm',
        exists: true,
        isGitRepo: false,
        platform: 'win32'
      }),
    /Refusing to replace TokenBoard config directory/
  )
})

// The install-time release source must outlive the install: every later
// automatic `self-update` resolves the feed on its own, and dropping it would
// move the machine back to the default repository. The tag is not recorded —
// it pins one install and would freeze the client on that version.
test('a binary install records a non-default release source', () => {
  assert.deepEqual(
    buildBinaryInstallConfig({ repo: 'other/TokenBoard', baseUrl: 'https://github.example', updatedAt: 'now' }),
    {
      clientType: 'binary',
      updatedAt: 'now',
      releaseRepo: 'other/TokenBoard',
      releaseBaseUrl: 'https://github.example'
    }
  )
})

test('a default-source binary install records only the switch', () => {
  assert.deepEqual(buildBinaryInstallConfig({ repo: defaultReleaseRepo, updatedAt: 'now' }), {
    clientType: 'binary',
    updatedAt: 'now'
  })
})

// A machine recorded a non-default feed and now asks for the default one. The
// record must be cleared, not left behind: every later self-update resolves
// the feed on its own, and a surviving override would keep following the old
// (possibly retired) feed and refuse to move.
test('an explicit default feed clears a recorded override', () => {
  assert.deepEqual(
    buildBinaryInstallConfig({ repo: defaultReleaseRepo, explicitRepo: true, explicitBase: true, updatedAt: 'now' }),
    { clientType: 'binary', updatedAt: 'now', releaseRepo: null, releaseBaseUrl: null }
  )
})

// The empty inline form is the documented way to clear a recorded base URL.
test('an explicit empty base URL clears a recorded base URL', () => {
  assert.deepEqual(
    buildBinaryInstallConfig({
      repo: 'other/TokenBoard',
      baseUrl: undefined,
      explicitBase: true,
      updatedAt: 'now'
    }),
    { clientType: 'binary', updatedAt: 'now', releaseRepo: 'other/TokenBoard', releaseBaseUrl: null }
  )
})

// The git client is retired (issue #59): the installer refuses it before any
// clone, with the migration steps. The refusal covers both the explicit flag
// and a recorded clientType, since a recorded 'git' is the shape a v0.5.x
// rollback leaves behind.
test('the installer refuses the retired git client', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-install-git-retired-'))
  try {
    const result = runCollector(['--client', 'git'], directory)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /retired in v0\.6\.0/)
    assert.match(result.stderr, /--to-binary/)
    // Refusal precedes the clone: the collector checkout was never created.
    assert.equal(existsSync(join(directory, 'TokenBoard')), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the installer refuses a recorded git clientType and names it', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-install-git-recorded-'))
  try {
    writeFileSync(join(directory, 'config.json'), JSON.stringify({ clientType: 'git' }))
    const result = runCollector([], directory)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /recorded clientType/)
    assert.match(result.stderr, /--to-binary/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
