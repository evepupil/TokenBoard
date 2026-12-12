#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main.mjs'
import {
  cleanStateDirPath,
  collectorDir as defaultCollectorDir,
  configDir as defaultConfigDir,
  mergeConfig,
  parseArgs,
  readConfig,
  readPackageManager,
  resolveStateDir
} from './config.mjs'
import { acquireLock, releaseLock } from './coordinator-lock.mjs'
import { assertStateDirNotSymlink } from './state-dir.mjs'
import { selfUpdateLockFileName, stateLockRuntime } from './state-lock-runtime.mjs'
import { hasHelpFlag, printHelpIfRequested } from './cli-help.mjs'
import { defaultReleaseRepo, installClientBinary, resolveReleaseFeedForInstall } from './client-binary.mjs'
import { resolveReleaseTag } from './release-feed.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { scrubbedChildEnv } from './child-env.mjs'
import { warnUnsupportedNodeVersion } from './node-version.mjs'
import { recoverOrphanedBackup, runArchiveFallback, selectAvailableBackupPath } from './upgrade-archive.mjs'
import {
  assertReplaceableSkillDir,
  buildCloneSteps,
  buildDefaultBranchPullSteps,
  buildFetchAndCheckoutRefSteps,
  corepackCommand,
  errorMessage,
  isDefaultBranchRef,
  joinForPlatform,
  runStep,
  samePath
} from './upgrade-utils.mjs'
import {
  acquireSkillSwapLock,
  holdsSkillSwapLock,
  releaseSkillSwapLock,
  skillSwapLockPath
} from './skill-swap-lock.mjs'
import { migrateInstalledSchedule } from './migrate-schedule.mjs'

// Runs `fn` while holding the skill-swap lock, so a launcher's recovery and this
// upgrade's two-hop rename never interleave. The launcher's own budget is short
// (1.5s) because it must not delay hook events; the upgrade can afford to wait
// for a recovery that is already in flight, but not forever.
const upgradeSwapLockBudgetMs = 60_000

export function withSkillSwapLock({ stateDir, fn, exists = existsSync, log = () => {}, runtime = {} }) {
  // The lock exists to keep the launcher's recovery from interleaving with this
  // swap. No state directory means no installed launcher either, so there is
  // nothing to serialise against — say so rather than failing an upgrade on a
  // directory that will be created moments later.
  if (!exists(stateDir)) {
    log(
      `TokenBoard state directory ${stateDir} does not exist yet; swapping the skill directory without the launcher lock`
    )
    return fn()
  }
  const lockPath = skillSwapLockPath(stateDir)
  const lockRuntime = {
    pid: process.pid,
    now: () => Date.now(),
    writeFile: runtime.writeFile || writeFileSync,
    readFile: runtime.readFile || readFileSync,
    rename: runtime.rename || renameSync,
    link: runtime.link || linkSync,
    unlink: runtime.unlink || ((path) => rmSync(path, { force: true })),
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    isProcessAlive: (pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return error?.code !== 'ESRCH'
      }
    },
    budgetMs: runtime.budgetMs ?? upgradeSwapLockBudgetMs
  }
  const owner = acquireSkillSwapLock(lockPath, lockRuntime)
  if (!owner) {
    throw new Error(`Another TokenBoard skill-directory swap holds ${lockPath}; retrying on the next upgrade`)
  }
  // A racing take-over can steal the record between the write and this point;
  // refuse to enter the swap on a lock the path no longer shows us holding.
  if (!holdsSkillSwapLock(lockPath, lockRuntime, owner)) {
    releaseSkillSwapLock(lockPath, lockRuntime, owner)
    throw new Error(
      `Lost the TokenBoard skill-directory swap lock at ${lockPath} before the swap started; retrying on the next upgrade`
    )
  }
  try {
    return fn()
  } finally {
    releaseSkillSwapLock(lockPath, lockRuntime, owner)
  }
}

export const defaultRepoUrl = 'https://github.com/evepupil/TokenBoard.git'

// migrateToBinaryClient upgrades a git-clone install to the released binary:
// it installs the current release into the config directory's bin/ and flips
// `clientType` to 'binary' so the sync spawns the Go client from now on. The
// existing checkout is not deleted — the git client keeps working as the
// rollback (set `clientType` back to 'git'), and the skill keeps updating
// itself from the checkout until it is gone.
//
// `--to-binary` remains the explicit manual entrypoint. The automatic
// GA migration is separate and deliberately narrow (see
// maybeMigrateToBinaryAfterUpgrade): it never overrides a recorded client
// choice, including a rollback to git.
export async function migrateToBinaryClient({
  flags = {},
  env = process.env,
  configDirectory = defaultConfigDir(),
  saved = null,
  install = installClientBinary,
  mergeConfigFile = mergeConfig,
  readSavedConfig = readSavedReleaseConfig,
  log = console.log
} = {}) {
  // A re-run with no feed flags keeps the recorded feed — the same rule
  // install-collector follows. An explicit feed is recorded; an explicit
  // default is recorded as a `null` tombstone so the next self-update stops
  // following the previous override. The tag is deliberately not recorded: it
  // pins this one install, and persisting it would freeze the client on that
  // version.
  const recorded = saved ?? readSavedConfig()
  const feed = resolveReleaseFeedForInstall({ flags, env, saved: recorded })
  const tag = resolveReleaseTag({ flags, env })
  const installed = await install({ repo: feed.repo, tag, baseUrl: feed.baseUrl, configDir: configDirectory, log })
  // The switch is recorded so the next sync knows which client to run.
  //
  // The install location is still derived from the config directory, so a
  // config copied to another machine cannot point at this one's binary.
  const next = mergeConfigFile({
    clientType: 'binary',
    ...(feed.explicitRepo
      ? { releaseRepo: feed.repo !== defaultReleaseRepo ? feed.repo : null }
      : feed.repo !== defaultReleaseRepo
        ? { releaseRepo: feed.repo }
        : {}),
    ...(feed.explicitBase
      ? { releaseBaseUrl: feed.baseUrl || null }
      : feed.baseUrl
        ? { releaseBaseUrl: feed.baseUrl }
        : {})
  })
  log(
    `TokenBoard will run the released Go client (${installed.version}) from now on. ` +
      'The checkout stays on disk, but a clientType rollback to "git" is refused since v0.6.0: ' +
      'the frozen ts-collector-final branch (v0.5.0) is the git-mode rollback reference.'
  )
  return { installed, clientType: next.clientType }
}

// maybeMigrateToBinaryAfterUpgrade is the GA trigger for existing git
// installs: once the checkout upgrade has brought the skill scripts up to
// this version, a default-feed install moves to the released Go client. The
// checkout stays on disk, so setting clientType back to "git" is the rollback;
// nothing is deleted and no feed override is read from a custom mirror.
//
// Deliberately narrow: a non-default releaseRepo, a perSource map (the
// operator is staged/mixed on purpose), a recorded checkout source (a fork
// repoUrl or a pinned repoRef), an explicit --client git, or any recorded
// clientType (including a rollback to git) are all left alone. Only an
// install with no clientType on record — the legacy shape this migration
// exists for — is switched, once. A failed install throws and the caller's
// warning path keeps this run on git for the next sync to retry.
export async function maybeMigrateToBinaryAfterUpgrade({
  flags = {},
  env = process.env,
  config = {},
  collectDir,
  configDirectory = defaultConfigDir(),
  install = installClientBinary,
  mergeConfigFile = mergeConfig,
  readSavedConfig = readSavedReleaseConfig,
  log = () => {}
} = {}) {
  if (config.clientType === 'binary') return null
  // A recorded 'git' is an explicit choice (including a rollback from an
  // earlier migration): never silently flip it back.
  if (config.clientType === 'git') return null
  if (flags.client === 'git' || env.TOKENBOARD_CLIENT === 'git') return null
  if (config.perSource && Object.keys(config.perSource).length > 0) return null
  // A recorded checkout source is an explicit choice too: a fork (the binary
  // would silently stop carrying that fork's code) or a pinned ref (the
  // default feed does not track it). A ref naming the default branch is not a
  // pin: the deployed install page passes --repo-ref master to every official
  // install, and blocking on it would keep exactly the legacy installs this
  // migration exists for from ever migrating. Same reason the feed keys below
  // block.
  if (config.repoUrl && config.repoUrl !== defaultRepoUrl) return null
  if (config.repoRef && !isDefaultBranchRef(config.repoRef)) return null
  const saved = readSavedConfig()
  if (saved.clientType === 'binary' || saved.clientType === 'git') return null
  const feed = resolveReleaseFeedForInstall({ flags, env, saved })
  if (feed.explicitRepo || saved.releaseRepo || saved.releaseBaseUrl || feed.baseUrl) return null
  if (feed.repo !== defaultReleaseRepo) return null
  const dir = collectDir || config.collectorDir || defaultCollectorDir()
  if (!existsSync(join(dir, '.git'))) return null
  return migrateToBinaryClient({
    flags,
    env,
    configDirectory,
    saved,
    install,
    mergeConfigFile,
    log
  })
}

// The stored feed decides an unflagged `--to-binary`, exactly as it decides an unflagged
// binary install in install-collector. A missing config is normal here (the switch may be
// the first thing a user runs); anything else — a malformed file in particular — must
// surface rather than silently fall back to the default repository.
function readSavedReleaseConfig() {
  try {
    return readConfig()
  } catch (error) {
    // Only a genuinely absent config means "nothing recorded". A permission or I/O error
    // must surface: treating it as empty would install from the default feed on top of a
    // config the process simply could not read.
    if (error?.code === 'ENOENT') return {}
    throw error
  }
}

export function buildUpgradePlan({
  collectorDir,
  skillDir,
  configDir,
  repoUrl,
  repoRef,
  collectorExists,
  collectorIsGitRepo = collectorExists,
  workDir,
  backupDir,
  platform = process.platform,
  inspectSkillDir = assertReplaceableSkillDir
}) {
  if (configDir && samePath(skillDir, configDir, platform)) {
    throw new Error(`Refusing to replace TokenBoard config directory as skill install: ${skillDir}`)
  }
  if (collectorExists && !collectorIsGitRepo && configDir && samePath(collectorDir, configDir, platform)) {
    throw new Error(`Refusing to replace TokenBoard config directory as collector checkout: ${collectorDir}`)
  }

  const replacementDir = workDir ? joinForPlatform(workDir, 'TokenBoard') : null
  const resolvedBackupDir = backupDir || `${collectorDir}.tokenboard-upgrade-backup-${process.pid}`
  const steps =
    collectorExists && collectorIsGitRepo
      ? [
          { command: 'git', args: ['remote', 'set-url', 'origin', repoUrl], options: { cwd: collectorDir } },
          // An existing checkout can carry local commits even with a clean
          // worktree; anchor its tip before checkout -B moves the branch.
          ...buildFetchAndCheckoutRefSteps({ dir: collectorDir, repoRef, pinLocalHead: collectorExists }),
          ...(repoRef ? [] : buildDefaultBranchPullSteps({ dir: collectorDir }))
        ]
      : collectorExists
        ? replacementDir
          ? [
              { command: 'remove', args: [workDir], options: { recursive: true, force: true } },
              ...buildCloneSteps({ repoUrl, repoRef, dir: replacementDir }),
              // Install while the tree is still staged. The replace below drops the
              // previous tree's backup once it succeeds, so an install failure after
              // the swap would leave the live checkout without node_modules and no
              // copy left to roll back to.
              {
                command: corepackCommand(platform),
                args: ['pnpm', 'install', '--frozen-lockfile'],
                options: { cwd: replacementDir }
              },
              // The staging install below can fail and fall back to the ZIP
              // archive; the backup name is derived from this process's PID, so
              // a crash in an earlier run that shared the PID (or a PID-reuse
              // coincidence) could have left a directory there and turned the
              // swap's rename into a failure. Clearing it first is best-effort:
              // if the removal itself is blocked, the replace reports the real
              // error. Accepted trade-off: if the earlier crash happened between
              // the swap's two renames (the collector is missing and this path
              // holds the only copy of the old tree), the cleanup deletes that
              // copy before the new swap — but the replacement tree is already
              // staged in the work directory, so the recovery is rerunning this
              // upgrade, not reading the backup.
              {
                command: 'remove',
                args: [resolvedBackupDir],
                options: { recursive: true, force: true, bestEffort: true }
              },
              {
                command: 'replace',
                args: [replacementDir, collectorDir, resolvedBackupDir],
                // The win32 swap keeps the old tree until the repair install
                // below has relinked the new one; every other platform drops the
                // backup inside the swap as before.
                options: platform === 'win32' ? { keepBackup: true } : {}
              },
              // Windows reparse points carry absolute targets: on a machine without
              // developer mode pnpm links node_modules through junctions, and the
              // rename above leaves every one of them pointing at the staging path
              // that no longer exists. One more install in the final location
              // re-links them (verified on a real Windows host: the junction
              // dangles after the rename and `pnpm install` repairs it). If it
              // fails, the untouched old tree is still at the backup path.
              // POSIX symlinks are relative and survive the rename, so this is
              // win32-only.
              ...(platform === 'win32'
                ? [
                    {
                      command: corepackCommand(platform),
                      args: ['pnpm', 'install', '--frozen-lockfile'],
                      options: { cwd: collectorDir }
                    },
                    {
                      command: 'remove',
                      args: [resolvedBackupDir],
                      options: { recursive: true, force: true, bestEffort: true }
                    }
                  ]
                : []),
              // The replacement has already been committed and repaired (win32);
              // a staging tree Windows still holds open (EPERM from AV/indexers)
              // must not turn the finished upgrade into a fallback re-run.
              { command: 'remove', args: [workDir], options: { recursive: true, force: true, bestEffort: true } }
            ]
          : [
              { command: 'remove', args: [collectorDir], options: { recursive: true, force: true } },
              ...buildCloneSteps({ repoUrl, repoRef, dir: collectorDir })
            ]
        : [...buildCloneSteps({ repoUrl, repoRef, dir: collectorDir })]

  const collectorSkillDir = joinForPlatform(collectorDir, 'skills', 'tokenboard')
  // Install dependencies before any swap, not after: a failed install must leave
  // the live tree exactly as it was, and a swap that already happened would
  // otherwise be followed by a broken node_modules state the next scheduled run
  // has to trip over. The staged-replacement path above already installed inside
  // the staging tree; every other path installs in the live checkout before the
  // skill directory swap below.
  if (!(collectorExists && !collectorIsGitRepo && replacementDir)) {
    steps.push({
      command: corepackCommand(platform),
      args: ['pnpm', 'install', '--frozen-lockfile'],
      options: { cwd: collectorDir }
    })
  }

  if (!samePath(collectorSkillDir, skillDir, platform)) {
    inspectSkillDir(skillDir)
    // A merge copy (`recursive + force`) leaves files the upstream deleted behind forever,
    // and a failure mid-copy leaves a half-updated skill with no way back. Stage the new
    // copy beside the target and swap it in with a backup kept until the swap succeeds —
    // the same replace-with-rollback the archive path applies, so the installed skill
    // always matches the upstream tree exactly. The completion marker goes into the
    // staging tree after the copy and before the swap, so a leftover staging without it
    // is never promoted by the launcher.
    const skillStagingDir = `${skillDir}.tokenboard-upgrade-staging-${process.pid}`
    const skillBackupDir = `${skillDir}.tokenboard-upgrade-backup-${process.pid}`
    steps.push(
      { command: 'remove', args: [skillStagingDir], options: { recursive: true, force: true } },
      { command: 'copy', args: [collectorSkillDir, skillStagingDir], options: { recursive: true, force: true } },
      { command: 'mark-skill-complete', args: [skillStagingDir], options: {} },
      // Same PID-reuse leftover hazard as the collector swap above: an earlier
      // run that shared this pid can have left something at the backup name,
      // which would fail the replace's first rename. Clearing it first is
      // best-effort.
      { command: 'remove', args: [skillBackupDir], options: { recursive: true, force: true, bestEffort: true } },
      { command: 'replace', args: [skillStagingDir, skillDir, skillBackupDir], options: { swapLock: true } }
    )
  }

  return steps
}

// runUpgrade serializes every checkout upgrade behind the same self-update
// lock the Go binary and the bootstrap install take. A manual upgrade used to
// run with no lock at all: it could rewrite the checkout while a scheduled
// sync was running `pnpm install` in it, or while the Go self-update swapped
// the binary the sync was about to spawn. The automatic path also reaches
// here, already holding sync.lock; this second lock only excludes the other
// update entrypoints, so it is taken after that and released first.
export async function runUpgrade(options = {}) {
  const {
    env = process.env,
    automatic = false,
    flags = {},
    log = (line) => console.log(redactUrlCredentials(line)),
    warn = (line) => console.warn(redactUrlCredentials(line)),
    // The migration must read exactly the config this run upgraded against:
    // readConfig() resolves through process.env, which a caller that injected
    // its own env (tests, an embedder) does not control — it would read the
    // machine's real config instead.
    readConfigFile = readConfig,
    // Injected by tests; production migrates a default-feed git install once
    // the checkout upgrade has finished and the self-update lock is free.
    autoMigrate = defaultAutoMigrate
  } = options
  const lockDir = resolveStateDir(env)
  const lockPath = join(lockDir, selfUpdateLockFileName)
  const lockRuntime = stateLockRuntime({ lockTimeoutMs: 0 })
  // The directory may not exist on a first run. Creating it before locking is
  // what makes the lock meaningful: an unlocked first upgrade could otherwise
  // overlap a scheduled sync that creates the directory and takes the lock.
  // A directory that cannot be created is reported — this run could not record
  // the state an upgrade depends on anyway. This entrypoint writes the lock
  // before any sync guard runs, so it refuses a symlinked directory itself.
  try {
    assertStateDirNotSymlink(lockDir)
    mkdirSync(lockDir, { recursive: true, mode: 0o700 })
    // Recheck after the mkdir, the way sync.mjs's guard does: a link planted between the
    // check and the mkdir would make the mkdir follow it, and this second pass is what
    // refuses that directory before the lock is opened in it.
    assertStateDirNotSymlink(lockDir)
  } catch (error) {
    if (error?.code === 'ENOTDIR') {
      throw new Error(`TokenBoard state directory is not a directory: ${lockDir}`)
    }
    throw error
  }
  const lock = acquireLock(lockPath, lockRuntime)
  if (!lock) {
    if (automatic) {
      log(`TokenBoard upgrade skipped: another update holds ${lockPath}`)
      return { skipped: true }
    }
    throw new Error(`another TokenBoard update is running (${lockPath}); try again when it finishes`)
  }
  let upgraded
  try {
    upgraded = await runUpgradeUnlocked(options)
  } finally {
    releaseLock(lockPath, lockRuntime, lock)
  }
  // The Go client's bootstrap install takes this same self-update.lock, so
  // migration can only run after it is released. This is also the right
  // ordering for the checkout: the upgrade has finished before we switch the
  // machine to a client that no longer needs it.
  if (upgraded && !upgraded.skipped) {
    try {
      // Call the destructured binding, not options.autoMigrate: the default
      // lives on the binding, and options.autoMigrate is undefined for every
      // caller that does not pass one — which silently skipped the GA
      // migration in production until a probe caught it.
      //
      // The bindings the upgrade ran with are forwarded, not captured: a
      // closure built before destructuring never saw `flags`, so an explicit
      // `--client git` did not reach the migration guard and the checkout was
      // migrated anyway.
      upgraded.migration = await autoMigrate({
        collectDir: upgraded.collectorDir,
        flags,
        env,
        readConfigFile,
        log
      })
    } catch (error) {
      warn(`TokenBoard Go client migration skipped: ${errorMessage(error)}`)
    }
  }
  return upgraded
}

// defaultAutoMigrate is the production migration step, exported so its wiring
// (flags forwarding, the config reader, directory semantics) is testable
// without standing up a whole upgrade.
export async function defaultAutoMigrate({
  env = process.env,
  flags = {},
  collectDir,
  install,
  readConfigFile = readConfig,
  log = () => {}
} = {}) {
  let config = {}
  try {
    config = readConfigFile()
  } catch (error) {
    // A missing config is a normal state (the switch may be the first
    // thing anyone runs); an unreadable one must surface.
    if (error?.code !== 'ENOENT') throw error
  }
  return maybeMigrateToBinaryAfterUpgrade({
    flags,
    env,
    config,
    collectDir,
    configDirectory: configDirFromEnv(env),
    readSavedConfig: () => config,
    ...(install ? { install } : {}),
    log
  })
}

// CONFIG_DIR semantics, matching where every other path installs and spawns
// the binary from (client-binary.mjs, sync.mjs, and the Go side's
// bundledBinDir). TOKENBOARD_STATE_DIR deliberately does not participate —
// resolveStateDir prefers it, but the manual `--to-binary` and
// install-collector both install into the config directory, and the Go client
// never looks for a binary in the state directory.
function configDirFromEnv(env) {
  const configDir = String(env.TOKENBOARD_CONFIG_DIR ?? '').trim()
  // Clean the same way resolveStateDir does: the swap-lock directory list
  // dedupes by string, and a trailing separator or `.` segment would otherwise
  // name one directory twice, nesting the lock on itself until the second
  // acquisition times out against our own record.
  return configDir ? cleanStateDirPath(configDir) : join(homedir(), '.tokenboard')
}

// The skill swap must hold its lock in every directory a launcher on this
// machine might resolve. The launcher prefers STATE_DIR and falls back to
// CONFIG_DIR; a scheduled launcher's environment exports CONFIG_DIR only,
// while a manual upgrade from a shell that also exports STATE_DIR would
// otherwise lock a different file than that launcher. Holding both closes the
// mismatch without dictating which layout the launcher runs under.
export function upgradeSwapLockDirs(env = process.env) {
  return [...new Set([resolveStateDir(env), configDirFromEnv(env)])]
}

async function runUpgradeUnlocked({
  flags = {},
  env = process.env,
  platform = process.platform,
  nodePath = process.execPath,
  automatic = false,
  spawn = spawnSync,
  exists = existsSync,
  copy = cpSync,
  mkdir = mkdirSync,
  readDir = readdirSync,
  remove = rmSync,
  rename = renameSync,
  writeFile = writeFileSync,
  readConfigFile = readConfig,
  mergeConfigFile = mergeConfig,
  configDirectory = defaultConfigDir(),
  // The default sink is the terminal. Redact it too: a manual `node scripts/upgrade.mjs` run
  // prints the configured repo URL, which may carry `user:token@host` userinfo, and the
  // scheduled path already wraps its logger the same way.
  log = (line) => console.log(redactUrlCredentials(line))
} = {}) {
  const swapLockDirs = upgradeSwapLockDirs(env)
  const withSwapLocks = (fn, index = 0) =>
    index >= swapLockDirs.length
      ? fn()
      : withSkillSwapLock({ stateDir: swapLockDirs[index], fn: () => withSwapLocks(fn, index + 1), exists, log })
  const config = readConfigFile()
  const repoUrl = resolveRepoUrl({ flags, env, config })
  const repoRef = resolveRepoRef({ flags, env, config })
  const packageManager = readPackageManager(flags, config)
  const collector = config.collectorDir || defaultCollectorDir()
  const skillDir =
    flags['skill-dir'] || env.TOKENBOARD_SKILL_DIR || resolve(dirname(fileURLToPath(import.meta.url)), '..')
  if (!samePath(collector, configDirectory, platform)) {
    recoverOrphanedBackup({ collectorDir: collector, platform, readDir, rename, copy, remove, log })
  }
  const collectorExists = exists(collector)
  const collectorIsGitRepo = exists(joinForPlatform(collector, '.git'))
  const workDir = createUpgradeWorkDir(configDirectory, platform, exists)
  const backupDir =
    collectorExists && !collectorIsGitRepo
      ? selectAvailableBackupPath({ collectorDir: collector, platform, readDir })
      : undefined

  if (collectorExists && collectorIsGitRepo) {
    assertCleanGitWorktree({ collectorDir: collector, spawn })
    if (automatic) {
      assertAutomaticUpgradeBranch({
        collectorDir: collector,
        repoRef,
        spawn
      })
    }
  }

  try {
    const stepRuntime = {
      spawn,
      copy,
      remove,
      rename,
      mkdir,
      writeFile,
      log,
      platform,
      withSwapLock: (fn) => withSwapLocks(fn)
    }
    for (const step of buildUpgradePlan({
      collectorDir: collector,
      skillDir,
      configDir: configDirectory,
      repoUrl,
      repoRef,
      collectorExists,
      collectorIsGitRepo,
      workDir,
      backupDir,
      platform
    })) {
      runStep(step, stepRuntime)
    }
  } catch (error) {
    if (collectorExists && collectorIsGitRepo) {
      throw error
    }
    log(`TokenBoard git upgrade failed, trying archive fallback: ${errorMessage(error)}`)
    try {
      runArchiveFallback({
        archiveUrls: resolveArchiveUrls({ flags, env, config, repoUrl, repoRef }),
        collectorDir: collector,
        configDir: configDirectory,
        skillDir,
        workDir,
        platform,
        spawn,
        copy,
        mkdir,
        readDir,
        remove,
        rename,
        writeFile,
        withSwapLock: (fn) => withSwapLocks(fn),
        log
      })
    } catch (fallbackError) {
      // When the git plan failed after its swap (the win32 repair install), the
      // previous checkout is still beside the new one; an error that never
      // names it leaves the operator no way to find the rollback.
      log(
        `If the failure came after the checkout swap, the previous checkout is kept beside ${collector} (a sibling matching ${collector}.tokenboard-upgrade-backup-*).`
      )
      throw fallbackError
    }
    // The failed git plan may have left its kept backup behind (the win32
    // repair install runs before the backup is deleted); the fallback has
    // committed, so the old tree is dead weight. Cleanup never fails the run.
    if (backupDir) {
      try {
        remove(backupDir, { recursive: true, force: true })
      } catch (error) {
        log(`old checkout cleanup after archive fallback failed: ${errorMessage(error)}`)
      }
    }
  }

  const refreshScriptPath = joinForPlatform(
    joinForPlatform(collector, 'skills', 'tokenboard'),
    'scripts',
    'refresh-notify-handler.mjs'
  )
  if (exists(refreshScriptPath)) {
    refreshInstalledNotifyHandler({
      collectorDir: collector,
      configDirectory,
      env,
      nodePath,
      spawn
    })
  }

  // Move an already-installed schedule onto the launcher. Only an existing entry
  // is touched: a machine with no schedule (setup --skip-schedule) must not gain
  // one from an upgrade. Best-effort — a scheduler hiccup must not fail an
  // upgrade that already succeeded.
  try {
    migrateInstalledSchedule({
      configDir: configDirectory,
      skillDir,
      launcherPath: joinForPlatform(joinForPlatform(configDirectory, 'bin'), 'tokenboard-launcher.mjs'),
      platform,
      homeDir: homedir(),
      env,
      spawn,
      exists,
      log
    })
  } catch (error) {
    log(`TokenBoard upgraded, but migrating the installed schedule failed: ${errorMessage(error)}`)
  }

  const previousCommit = config.upgradedCommit ?? null
  const upgradedCommit = resolveCurrentCommit({ collectorDir: collector, spawn })

  mergeConfigFile({
    collectorDir: collector,
    repoUrl,
    repoRef,
    packageManager,
    skillDir,
    upgradedCommit,
    upgradedAt: new Date().toISOString()
  })
  log(
    `TokenBoard upgraded from ${repoUrl}${repoRef ? `#${repoRef}` : ''} (commit ${previousCommit ?? 'unknown'} -> ${upgradedCommit ?? 'unknown'})`
  )
  return { collectorDir: collector, skillDir, repoUrl, repoRef, packageManager }
}

// The probes below shell out to `git` in the checkout. Git runs hooks and
// credential helpers for read-only plumbing too (a `core.fsmonitor` hook runs
// on `git status`), and those are code from the checkout, not from this skill:
// none of them gets the upload token or a pairing code the parent may hold.
function runGitProbe(spawn, args, options) {
  // The same wall-clock bound the upgrade steps use: a hook or credential
  // helper that hangs must not hold sync.lock through `assertCleanGitWorktree`
  // or the post-upgrade commit probe.
  return spawn('git', args, { timeout: 10 * 60 * 1000, ...options, env: scrubbedChildEnv() })
}

// Archive fallbacks and checkoutless installs have no HEAD to name; record null rather than
// failing an otherwise successful upgrade.
function resolveCurrentCommit({ collectorDir, spawn }) {
  const result = runGitProbe(spawn, ['rev-parse', 'HEAD'], { cwd: collectorDir, encoding: 'utf8' })
  const commit = typeof result.stdout === 'string' ? result.stdout.trim() : ''
  return result.status === 0 && /^[0-9a-f]{40}$/.test(commit) ? commit : null
}

function createUpgradeWorkDir(configDirectory, platform, exists) {
  const stablePath = joinForPlatform(configDirectory, 'upgrade-work')
  // A real config directory is shared by scheduled and manual upgrades. Give
  // each run its own workspace so an interrupted or concurrent archive
  // fallback cannot remove another run's extracted checkout. Test doubles
  // commonly omit the config directory; retaining the stable path there keeps
  // the plan deterministic without changing production behavior.
  if (!exists(configDirectory)) return stablePath
  return `${stablePath}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function refreshInstalledNotifyHandler({
  collectorDir,
  configDirectory,
  env = process.env,
  nodePath = process.execPath,
  spawn = spawnSync
} = {}) {
  const scriptPath = joinForPlatform(
    joinForPlatform(collectorDir, 'skills', 'tokenboard'),
    'scripts',
    'refresh-notify-handler.mjs'
  )
  const result = spawn(nodePath, [scriptPath], {
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
    env: {
      ...scrubbedChildEnv(env),
      TOKENBOARD_CONFIG_DIR: configDirectory
    }
  })
  if (result.error) {
    throw new Error(`TokenBoard notify handler refresh failed: ${errorMessage(result.error)}`)
  }
  if (result.status !== 0) {
    throw new Error(`TokenBoard notify handler refresh failed with exit code ${result.status ?? 1}`)
  }
  return { scriptPath }
}

export function assertCleanGitWorktree({ collectorDir, spawn = spawnSync }) {
  const result = runGitProbe(spawn, ['status', '--porcelain', '--untracked-files=all'], {
    cwd: collectorDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    shell: false
  })
  if (result.status !== 0) {
    throw new Error('Unable to inspect the TokenBoard collector worktree before upgrade')
  }
  if (String(result.stdout ?? '').trim()) {
    throw new Error('Refusing to upgrade a collector checkout with uncommitted changes')
  }
}

export function assertAutomaticUpgradeBranch({ collectorDir, repoRef, spawn = spawnSync }) {
  const currentBranch = readGitBranch({ collectorDir, spawn })
  if (!currentBranch) {
    throw new Error(
      'Refusing automatic TokenBoard upgrade from a detached HEAD. ' +
        'Run upgrade.mjs manually after switching the checkout to the intended branch.'
    )
  }

  const targetBranch = resolveAutomaticUpgradeBranch({ collectorDir, repoRef, spawn })
  if (!targetBranch) {
    const explicitRef = trimmedString(repoRef)
    throw new Error(
      explicitRef
        ? `Refusing automatic TokenBoard upgrade from branch ${currentBranch}: the configured ref is not a branch. ` +
            'Run upgrade.mjs manually after switching the checkout to the intended ref.'
        : `Refusing automatic TokenBoard upgrade from branch ${currentBranch}: unable to resolve the remote default branch. ` +
            'Run upgrade.mjs manually after verifying the origin remote and its default branch.'
    )
  }
  if (currentBranch !== targetBranch) {
    throw new Error(
      `Refusing automatic TokenBoard upgrade from branch ${currentBranch} to ${targetBranch}. ` +
        'Run upgrade.mjs manually after switching the checkout to the intended branch.'
    )
  }
}

function resolveAutomaticUpgradeBranch({ collectorDir, repoRef, spawn }) {
  const explicitRef = trimmedString(repoRef)
  if (explicitRef) {
    if (explicitRef.startsWith('refs/heads/')) {
      return explicitRef.slice('refs/heads/'.length)
    }
    return explicitRef.startsWith('refs/') ? '' : explicitRef
  }

  // The full ref, not --short: --short abbreviates a local refs/heads/origin/x
  // to "origin/x", which would pass a prefix check meant for remote-tracking
  // refs and let the pull fast-forward a local branch the launcher never
  // resolves. The Go side reads the same way.
  const result = runGitProbe(spawn, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], {
    cwd: collectorDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    shell: false
  })
  if (result.status !== 0) return ''
  const remoteHead = String(result.stdout ?? '').trim()
  return remoteHead.startsWith('refs/remotes/origin/') ? remoteHead.slice('refs/remotes/origin/'.length) : ''
}

function readGitBranch({ collectorDir, spawn }) {
  const result = runGitProbe(spawn, ['branch', '--show-current'], {
    cwd: collectorDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    shell: false
  })
  if (result.status !== 0) {
    throw new Error('Unable to inspect the TokenBoard collector branch before automatic upgrade')
  }
  return String(result.stdout ?? '').trim()
}

export function resolveArchiveUrls({
  flags = {},
  env = process.env,
  config = {},
  repoUrl = defaultRepoUrl,
  repoRef = null
} = {}) {
  const explicit = trimmedString(flags['archive-url'] || env.TOKENBOARD_ARCHIVE_URL)
  if (explicit) {
    return [explicit]
  }

  const configuredRepoUrl = trimmedString(config.repoUrl)
  if (configuredRepoUrl.endsWith('.zip')) {
    return [configuredRepoUrl]
  }

  const github = parseGitHubRepoUrl(repoUrl)
  if (github) {
    return buildArchiveRefPaths(repoRef).map(
      (refPath) => `https://github.com/${github[1]}/${github[2]}/archive/${refPath}.zip`
    )
  }

  // The message carries the repo URL, which may hold `user:token@host` userinfo; redact it here
  // so no caller's error sink can leak it. This error reaches `console.error` on both the manual
  // and scheduled paths, which do not go through `log()`.
  throw new Error(
    `Archive fallback requires a GitHub repo URL or explicit archive URL: ${redactUrlCredentials(repoUrl)}`
  )
}

export function resolveArchiveUrl({
  flags = {},
  env = process.env,
  config = {},
  repoUrl = defaultRepoUrl,
  repoRef = null
} = {}) {
  return resolveArchiveUrls({ flags, env, config, repoUrl, repoRef })[0]
}

export function resolveRepoRef({ flags = {}, env = process.env, config = {} } = {}) {
  const explicit = flags['repo-ref'] || env.TOKENBOARD_REPO_REF
  if (explicit) return explicit
  return typeof config.repoRef === 'string' && config.repoRef.trim() ? config.repoRef : null
}

export function resolveRepoUrl({ flags = {}, env = process.env, config = {} } = {}) {
  const explicit = flags['repo-url'] || env.TOKENBOARD_REPO_URL
  if (explicit) {
    return explicit
  }

  if (isGitRepoUrl(config.repoUrl)) {
    return config.repoUrl
  }

  return defaultRepoUrl
}

function isGitRepoUrl(value) {
  const url = trimmedString(value)
  return (
    !!url &&
    !url.endsWith('.zip') &&
    (url.endsWith('.git') || url.startsWith('git@') || url.startsWith('ssh://') || /^https?:\/\//.test(url))
  )
}

function parseGitHubRepoUrl(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return (
    /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(trimmed) ||
    /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(trimmed) ||
    /^ssh:\/\/git@github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(trimmed)
  )
}

function trimmedString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function buildArchiveRefPaths(repoRef) {
  const ref = typeof repoRef === 'string' && repoRef.trim() ? repoRef.trim() : 'master'
  if (ref.startsWith('refs/heads/')) {
    return [`refs/heads/${encodeURIComponent(ref.slice('refs/heads/'.length))}`]
  }
  if (ref.startsWith('refs/tags/')) {
    return [`refs/tags/${encodeURIComponent(ref.slice('refs/tags/'.length))}`]
  }
  return [`refs/heads/${encodeURIComponent(ref)}`, encodeURIComponent(ref)]
}

function runCli() {
  if (
    printHelpIfRequested(
      process.argv.slice(2),
      'Usage: upgrade.mjs [--repo-url URL] [--repo-ref REF] [--skill-dir DIR] [--archive-url URL] [--package-manager pnpm|bun|npm] [--to-binary] [--release-repo OWNER/REPO] [--release-tag TAG] [--release-base-url URL]'
    )
  ) {
    return
  }
  const flags = parseArgs(process.argv.slice(2))
  if (flags['to-binary']) {
    // The recorded feed resolves inside migrateToBinaryClient: a missing config
    // means "defaults", and anything else — a malformed file in particular —
    // surfaces as the one-line error below instead of silently falling back to
    // the default repository.
    migrateToBinaryClient({ flags, configDirectory: defaultConfigDir() }).catch((error) => {
      console.error(redactUrlCredentials(errorMessage(error)))
      process.exit(1)
    })
    return
  }
  runUpgrade({ flags }).catch((error) => {
    // The manual path prints to the terminal directly, so redact here too: an error can carry a
    // repo URL with `user:token@host` userinfo, and this sink does not go through `log()`.
    console.error(redactUrlCredentials(errorMessage(error)))
    process.exit(1)
  })
}

if (isMainModule(import.meta.url)) {
  // The manual and automatic upgrade paths download over Node `fetch` — a release tarball for
  // `--to-binary`, and a ZIP archive fallback for a checkout upgrade — and trust TLS hostname
  // validation for the origin before the checksums are compared. An unsupported Node carries
  // the hostname-verification bypasses, so the upgrade warns like every other entry point;
  // refusing here would leave pinned machines with no upgrade path at all. `--help` stays a
  // pure read on any runtime, matching the CLI contract.
  if (!hasHelpFlag(process.argv.slice(2))) {
    warnUnsupportedNodeVersion(process.versions.node)
  }
  runCli()
}
