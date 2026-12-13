#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main.mjs'
import { configDir as defaultConfigDir, mergeConfig, parseArgs, readConfig } from './config.mjs'
import { hasHelpFlag, printHelpIfRequested } from './cli-help.mjs'
import { defaultReleaseRepo, installClientBinary, resolveReleaseFeedForInstall } from './client-binary.mjs'
import { resolveReleaseTag } from './release-feed.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { errorMessage } from './error-message.mjs'
import { warnUnsupportedNodeVersion } from './node-version.mjs'
import { ensureLauncher } from './launcher.mjs'
import { runRefreshNotifyHandlerCli } from './refresh-notify-handler.mjs'
import { migrateInstalledSchedule } from './migrate-schedule.mjs'

// Since v0.7.0 this file is one command: `--to-binary`. The checkout upgrade
// it used to run (git pull, pnpm install, skill swap, archive fallback) and
// the GA auto-migration were retired with the TypeScript collector (issue
// #59): the released client updates itself through `tokenboard self-update`,
// and a checkout install moves to that client only through `--to-binary`.

export const defaultRepoUrl = 'https://github.com/evepupil/TokenBoard.git'

// The skill tree this script runs from — the installed tree during a real
// migration, so the plumbing below installs launcher copies from the same
// scripts that perform the switch.
function installedSkillDir() {
  return dirname(dirname(fileURLToPath(import.meta.url)))
}

// migrateToBinaryClient upgrades a git-clone install to the released binary:
// it installs the current release into the config directory's bin/ and flips
// `clientType` to 'binary' so the sync spawns the Go client from now on. The
// existing checkout is not deleted — it stays on disk as a rollback reference,
// though a clientType rollback to "git" is refused since v0.6.0.
//
// The checkout upgrade used to finish by moving the machine's plumbing off the
// checkout (launcher, notify handler, schedule entry); the same steps now run
// here, best-effort: the switch itself has already succeeded when they run, so
// a scheduler or hook-config hiccup is a log line, never an error.
export async function migrateToBinaryClient({
  flags = {},
  env = process.env,
  configDirectory = defaultConfigDir(),
  saved = null,
  install = installClientBinary,
  mergeConfigFile = mergeConfig,
  readSavedConfig = readSavedReleaseConfig,
  launcherInstaller = ensureLauncher,
  refreshNotifyHandler = (options) => runRefreshNotifyHandlerCli([], options),
  migrateSchedule = migrateInstalledSchedule,
  platform = process.platform,
  homeDir = homedir(),
  spawn = spawnSync,
  exists = existsSync,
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
  migrateInstalledPlumbing({
    configDirectory,
    skillDir: installedSkillDir(),
    platform,
    homeDir,
    env,
    spawn,
    exists,
    launcherInstaller,
    refreshNotifyHandler,
    migrateSchedule,
    log
  })
  return { installed, clientType: next.clientType }
}

// migrateInstalledPlumbing moves an already-installed machine off the
// checkout: the launcher (idempotent, vendored from this skill tree), the
// notify handler (spawns through the launcher), and a schedule entry still
// running `node …/sync.mjs` (rewritten onto the launcher). An entry that was
// never installed is left alone: --to-binary must not gain anyone a schedule.
export function migrateInstalledPlumbing({
  configDirectory,
  skillDir,
  platform,
  homeDir,
  env,
  spawn,
  exists,
  launcherInstaller,
  refreshNotifyHandler,
  migrateSchedule,
  log
}) {
  const launcherPath = join(configDirectory, 'bin', 'tokenboard-launcher.mjs')
  let launcherReady = false
  try {
    launcherInstaller({ configDir: configDirectory, sourceDir: join(skillDir, 'scripts'), platform })
    launcherReady = true
  } catch (error) {
    log(`TokenBoard launcher refresh skipped: ${errorMessage(error)}`)
  }
  try {
    refreshNotifyHandler({ configDirectory, platform })
  } catch (error) {
    log(`TokenBoard notify handler refresh skipped: ${errorMessage(error)}`)
  }
  // A schedule entry that still runs `node …/sync.mjs` keeps working, and the
  // retired checkout upgrade aborted before this step whenever the launcher
  // refresh failed. Pointing the entry at a launcher that is not there would
  // break every scheduled tick instead, so the entry only moves once the
  // launcher is verifiably on disk (ensureLauncher can report success yet
  // leave it absent if the tree changed underneath).
  if (!launcherReady || !exists(launcherPath)) {
    log(`TokenBoard schedule left on its current entry: the launcher at ${launcherPath} is not installed`)
    return
  }
  try {
    migrateSchedule({
      configDir: configDirectory,
      skillDir,
      launcherPath,
      platform,
      homeDir,
      env,
      spawn,
      exists,
      log
    })
  } catch (error) {
    log(
      `TokenBoard migrated to the released client, but updating the installed schedule failed: ${errorMessage(error)}`
    )
  }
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

function runCli() {
  if (
    printHelpIfRequested(
      process.argv.slice(2),
      'Usage: upgrade.mjs --to-binary [--release-repo OWNER/REPO] [--release-tag TAG] [--release-base-url URL]'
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
  // The checkout upgrade was this command's default until v0.7.0. Say what
  // replaced it instead of failing with a usage line the caller cannot act on.
  console.error(
    'The checkout upgrade was retired in v0.7.0 (issue #59): the released client updates itself (`tokenboard self-update`), ' +
      'and a checkout install migrates with `upgrade.mjs --to-binary`.'
  )
  process.exitCode = 1
}

if (isMainModule(import.meta.url)) {
  // The migration downloads a release tarball over Node `fetch` and trusts TLS
  // hostname validation for the origin before the checksums are compared. An
  // unsupported Node carries the hostname-verification bypasses, so the
  // migration warns like every other entry point; refusing here would leave
  // pinned machines with no migration path at all. `--help` stays a pure read
  // on any runtime, matching the CLI contract.
  if (!hasHelpFlag(process.argv.slice(2))) {
    warnUnsupportedNodeVersion(process.versions.node)
  }
  runCli()
}
