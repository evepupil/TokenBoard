#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { isMainModule } from './is-main.mjs'
import { printHelpIfRequested } from './cli-help.mjs'
import { join } from 'node:path'
import {
  collectorDir,
  configDir,
  mergeConfig,
  parseArgs,
  perSourceConsensusClient,
  readClientType,
  readConfig,
  readPackageManager,
  resolveStateDir
} from './config.mjs'
import { defaultReleaseRepo, installClientBinary, resolveReleaseFeedForInstall } from './client-binary.mjs'
import { acquireLock, releaseLock } from './coordinator-lock.mjs'
import { assertStateDirNotSymlink } from './state-dir.mjs'
import { selfUpdateLockFileName, stateLockRuntime } from './state-lock-runtime.mjs'
import { resolveReleaseTag } from './release-feed.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { warnUnsupportedNodeVersion } from './node-version.mjs'
import {
  buildCloneSteps,
  buildDefaultBranchPullSteps,
  buildFetchAndCheckoutRefSteps,
  errorMessage,
  hasPinnedSource,
  runStep,
  samePath
} from './upgrade-utils.mjs'
import { describeGitClientSource, tsCollectorRetiredError } from './ts-retirement.mjs'

const defaultRepoUrl = 'https://github.com/evepupil/TokenBoard.git'

function run(command, args, options = {}) {
  // Errors propagate to the caller inside the lock scope on purpose: the
  // self-update lock must be released before the process exits, which
  // process.exit() here would skip (it does not unwind the stack).
  runStep(
    { command, args, options },
    {
      spawn: spawnSync,
      remove: rmSync,
      rename: renameSync,
      copy: cpSync,
      platform: process.platform,
      log: (line) => console.log(line)
    }
  )
}

export function buildBinaryInstallConfig({ repo, baseUrl, explicitRepo = false, explicitBase = false, updatedAt }) {
  // Every later `self-update` resolves the feed on its own, so the recorded
  // feed has to outlive this install — the same rule `migrateToBinaryClient`
  // follows. The tag is deliberately not recorded: it pins one install, and
  // persisting it would freeze the client on that version.
  //
  // `null` is the tombstone for "back to the default": the merge keeps it, and
  // every reader treats a falsy feed as absent. An explicit default must clear
  // the previous override, or it would win again on the next self-update.
  return {
    clientType: 'binary',
    updatedAt,
    ...(explicitRepo
      ? { releaseRepo: repo && repo !== defaultReleaseRepo ? repo : null }
      : repo && repo !== defaultReleaseRepo
        ? { releaseRepo: repo }
        : {}),
    ...(explicitBase ? { releaseBaseUrl: baseUrl || null } : baseUrl ? { releaseBaseUrl: baseUrl } : {})
  }
}

export function buildInstallCollectorPlan({
  dir,
  repoUrl,
  repoRef,
  exists,
  isGitRepo = exists,
  configDir,
  platform = process.platform
}) {
  if (exists && !isGitRepo && configDir && samePath(dir, configDir, platform)) {
    throw new Error(`Refusing to replace TokenBoard config directory as collector checkout: ${dir}`)
  }

  const stagedReplacement = exists && !isGitRepo
  const steps =
    exists && isGitRepo
      ? [
          { command: 'git', args: ['remote', 'set-url', 'origin', repoUrl], options: { cwd: dir } },
          // `checkout -B` force-moves the branch; anchor any local commits the
          // existing checkout carries first, exactly as the upgrade path does.
          ...buildFetchAndCheckoutRefSteps({ dir, repoRef, pinLocalHead: true }),
          ...(repoRef ? [] : buildDefaultBranchPullSteps({ dir }))
        ]
      : exists
        ? (() => {
            // Never delete the existing checkout before its replacement exists: a failed
            // clone (offline, bad ref) must leave the original directory untouched, not an
            // empty one. Stage the clone beside the target and swap it in with a backup
            // kept until the swap succeeds — the same replace-with-rollback the upgrade
            // path uses for a non-git collector.
            const stagingDir = `${dir}.tokenboard-install-staging-${process.pid}`
            const backupDir = `${dir}.tokenboard-upgrade-backup-${process.pid}`
            return [
              { command: 'remove', args: [stagingDir], options: { recursive: true, force: true } },
              // A PID-reused leftover at the backup name would fail the swap's
              // rename; clearing it up front is best-effort, same as the
              // upgrade plan.
              {
                command: 'remove',
                args: [backupDir],
                options: { recursive: true, force: true, bestEffort: true }
              },
              ...buildCloneSteps({ repoUrl, repoRef, dir: stagingDir }),
              // Install while the tree is still staged: the replace below drops the
              // previous tree's backup once it succeeds, so an install failure after
              // the swap would leave the live checkout without node_modules and no
              // copy left to roll back to.
              {
                command: corepackCommand(platform),
                args: ['pnpm', 'install', '--frozen-lockfile'],
                options: { cwd: stagingDir }
              },
              {
                command: 'replace',
                args: [stagingDir, dir, backupDir],
                // Keep the old tree on win32 until the repair install below has
                // relinked the new one; other platforms drop it inside the swap.
                options: platform === 'win32' ? { keepBackup: true } : {}
              },
              // Windows reparse points carry absolute targets: on a machine without
              // developer mode pnpm links node_modules through junctions, and the
              // rename above leaves every one of them pointing at the staging path
              // that no longer exists. One more install in the final location
              // re-links them; if it fails, the untouched old tree is still at the
              // backup path. POSIX symlinks are relative and survive the rename,
              // so this is win32-only.
              ...(platform === 'win32'
                ? [
                    {
                      command: corepackCommand(platform),
                      args: ['pnpm', 'install', '--frozen-lockfile'],
                      options: { cwd: dir }
                    },
                    {
                      command: 'remove',
                      args: [backupDir],
                      options: { recursive: true, force: true, bestEffort: true }
                    }
                  ]
                : [])
            ]
          })()
        : [...buildCloneSteps({ repoUrl, repoRef, dir })]

  // The staged-replacement path above already installed inside the staging tree
  // before the swap; every other path installs in the live checkout.
  if (!stagedReplacement) {
    steps.push({
      command: corepackCommand(platform),
      args: ['pnpm', 'install', '--frozen-lockfile'],
      options: { cwd: dir }
    })
  }
  return steps
}

// resolveGitInstallOptions resolves the three settings a git install records.
// Each falls back to the saved config before its default: a bare re-run (the
// recovery path sync.mjs names when the checkout is missing) must not silently
// reset a configured mirror, ref or package manager to the project defaults.
export function resolveGitInstallOptions({ flags = {}, env = process.env, saved = {} } = {}) {
  return {
    repoUrl: flags['repo-url'] || env.TOKENBOARD_REPO_URL || saved.repoUrl || defaultRepoUrl,
    repoRef: flags['repo-ref'] || env.TOKENBOARD_REPO_REF || saved.repoRef || null,
    packageManager: readPackageManager(flags, saved)
  }
}

// resolveInstallClientType decides which client this run installs. It is
// readClientType plus one GA guard: a bare re-run must not flip an install
// whose source was chosen explicitly. This path has none of the guards the
// automatic migration applies, so the guard covers the same ground:
// - a staged `perSource` map predates the switch and never chose the binary;
//   installing by default would flip the machine's client out from under the
//   map (its `all` runs require the map to agree with clientType). The guard
//   follows the map's consensus: a uniform checkout map keeps the install on
//   git, a uniform binary map stays on the binary default, and a mixed map —
//   which cannot run `all` under either client — gives no signal;
// - a recorded fork mirror (repoUrl) or pinned ref (repoRef) is the same kind
//   of explicit source choice, and the default feed's binary would silently
//   drop it.
// Explicit flags, the environment and a recorded clientType all outrank the
// heuristic as before.
export function resolveInstallClientType({ flags = {}, env = process.env, saved = {} } = {}) {
  const clientType = readClientType({ flags, env, config: saved })
  const pinnedSource =
    hasPinnedSource({ repoUrl: flags['repo-url'], repoRef: flags['repo-ref'] }, defaultRepoUrl) ||
    hasPinnedSource({ repoUrl: env.TOKENBOARD_REPO_URL, repoRef: env.TOKENBOARD_REPO_REF }, defaultRepoUrl) ||
    hasPinnedSource(saved, defaultRepoUrl)
  if (
    clientType === 'binary' &&
    !flags.client &&
    !env.TOKENBOARD_CLIENT &&
    !saved.clientType &&
    (pinnedSource || perSourceConsensusClient(saved) === 'git')
  ) {
    return 'git'
  }
  return clientType
}

function runCli() {
  if (
    printHelpIfRequested(
      process.argv.slice(2),
      'Usage: install-collector.mjs [--repo-url URL] [--repo-ref REF] [--package-manager pnpm|bun|npm] [--client binary] [--release-repo OWNER/REPO] [--release-tag TAG] [--release-base-url URL]'
    )
  ) {
    return
  }
  // The binary install needs no Node runtime and the git install works on older
  // releases too; the floor is advisory, matching setup and sync. The Go client
  // this may drop in is what later syncs run, and it does not involve Node.
  warnUnsupportedNodeVersion(process.versions.node)
  const flags = parseArgs(process.argv.slice(2))
  const dir = collectorDir()
  let saved = {}
  let clientType
  try {
    // The saved config is consulted so a bare re-run on a binary install does
    // not silently clone git and switch the machine back to `git`, and so the
    // mirror, ref and package manager it records survive the re-run.
    if (existsSync(join(configDir(), 'config.json'))) {
      saved = readConfig()
    }
    clientType = resolveInstallClientType({ flags, env: process.env, saved })
    if (clientType !== 'binary') {
      // The git client is retired (issue #59): refuse before cloning anything,
      // with the migration steps, rather than installing a client that sync
      // will then refuse to run. A fork mirror or pinned ref is a pinned
      // source choice to this resolver, so it is named as such.
      const pinnedSource =
        hasPinnedSource({ repoUrl: flags['repo-url'], repoRef: flags['repo-ref'] }, defaultRepoUrl) ||
        hasPinnedSource(
          { repoUrl: process.env.TOKENBOARD_REPO_URL, repoRef: process.env.TOKENBOARD_REPO_REF },
          defaultRepoUrl
        ) ||
        hasPinnedSource(saved, defaultRepoUrl)
      throw tsCollectorRetiredError({
        surface: 'install-collector',
        detail: describeGitClientSource({ flags, env: process.env, config: saved, pinned: pinnedSource })
      })
    }
  } catch (error) {
    console.error(errorMessage(error))
    process.exit(1)
  }

  if (clientType === 'binary') {
    // A binary install has no checkout to clone or pull: the release tarball
    // carries everything the client needs. The config directory is the binary's
    // home, so this is the only install step. A non-default feed recorded at
    // install time is reused unless the caller asked for a feed explicitly —
    // passing the default repository explicitly means "switch back to the
    // default", which must clear the stored override rather than keep it.
    // Both resolvers throw on the bare-flag spellings (`--release-tag` with no
    // value parses as `true`). The CLI's contract is a one-line error, so a
    // usage error here is caught and printed like the other input checks.
    let feed
    let tag
    try {
      feed = resolveReleaseFeedForInstall({ flags, env: process.env, saved })
      tag = resolveReleaseTag({ flags, env: process.env })
    } catch (error) {
      console.error(redactUrlCredentials(errorMessage(error)))
      process.exit(1)
    }
    installClientBinary({
      repo: feed.repo,
      tag,
      baseUrl: feed.baseUrl,
      configDir: configDir(),
      // The installer's notices (including "a ccusage from an earlier release
      // is left in place") go out through this channel. Without it the default
      // is a no-op and the message would never reach the operator.
      log: (line) => console.log(line)
    })
      .then((installed) => {
        mergeConfig(
          buildBinaryInstallConfig({
            repo: feed.repo,
            baseUrl: feed.baseUrl,
            explicitRepo: feed.explicitRepo,
            explicitBase: feed.explicitBase,
            updatedAt: new Date().toISOString()
          })
        )
        console.log(`TokenBoard client ${installed.version} ready at ${installed.path}`)
      })
      .catch((error) => {
        // The release base URL and repo can carry `user:token@host` userinfo
        // (a private mirror), and this sink is the terminal or a CI log.
        console.error(redactUrlCredentials(errorMessage(error)))
        process.exit(1)
      })
    return
  }

  const { repoUrl, repoRef, packageManager } = resolveGitInstallOptions({ flags, env: process.env, saved })

  // Serialize the checkout rewrite with every other update entrypoint: the
  // scheduled upgrade, self-update and the Go bootstrap all take this same
  // self-update lock, and a concurrent `pnpm install` or replace against the
  // same directory would interleave with this one. The lock is written before
  // any sync guard runs, so the state directory gets the same double
  // symlink check those entrypoints apply.
  const lockDir = resolveStateDir(process.env)
  const lockRuntime = stateLockRuntime({ lockTimeoutMs: 0 })
  try {
    assertStateDirNotSymlink(lockDir)
    mkdirSync(lockDir, { recursive: true, mode: 0o700 })
    assertStateDirNotSymlink(lockDir)
  } catch (error) {
    // The guard fails in shapes a CLI user can act on — a path that is not a
    // directory (ENOTDIR), a symlinked state directory, an uncreatable
    // directory. All of them print as the one-line CLI error instead of a
    // stack trace, matching the upgrade entrypoint.
    console.error(
      error?.code === 'ENOTDIR' ? `TokenBoard state directory is not a directory: ${lockDir}` : errorMessage(error)
    )
    process.exit(1)
  }
  const lockPath = join(lockDir, selfUpdateLockFileName)
  const lock = acquireLock(lockPath, lockRuntime)
  if (!lock) {
    console.error(`another TokenBoard update is running (${lockPath}); try again when it finishes`)
    process.exit(1)
  }
  try {
    for (const step of buildInstallCollectorPlan({
      dir,
      repoUrl,
      repoRef,
      exists: existsSync(dir),
      isGitRepo: existsSync(join(dir, '.git')),
      configDir: configDir(),
      platform: process.platform
    })) {
      run(step.command, step.args, step.options)
    }
    // Written while the lock is still held: once it is released, the scheduled
    // upgrade may read config.json, and a write landing after that read would
    // leave it acting on settings that no longer describe the checkout.
    mergeConfig({
      collectorDir: dir,
      repoUrl,
      repoRef,
      packageManager,
      clientType: 'git',
      updatedAt: new Date().toISOString()
    })
  } catch (error) {
    // A failed clone or fetch echoes the repo URL, which may carry
    // `user:token@host` userinfo.
    console.error(redactUrlCredentials(errorMessage(error)))
    // The win32 repair install runs after the swap; when it fails, the old
    // checkout is still beside the new one, and the operator cannot act on an
    // error that never names it. Phrased as a condition: earlier failures
    // (clone, fetch) never produced a backup.
    console.error(
      `If the failure came after the checkout swap, the previous checkout is kept beside ${dir} (a sibling matching ${dir}.tokenboard-upgrade-backup-*); re-run install-collector once the cause is cleared.`
    )
    process.exitCode = 1
  } finally {
    releaseLock(lockPath, lockRuntime, lock)
  }
  if (process.exitCode) return

  console.log(`TokenBoard collector ready at ${dir}`)
}

function corepackCommand(platform) {
  return platform === 'win32' ? 'corepack.cmd' : 'corepack'
}

if (isMainModule(import.meta.url)) {
  runCli()
}
