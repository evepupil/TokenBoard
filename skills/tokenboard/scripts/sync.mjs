#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import {
  chmodSync,
  existsSync,
  lstatSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { isMainModule } from './is-main.mjs'
import {
  cleanStateDirPath,
  readConfig,
  parseArgs,
  collectorDir,
  readPackageManager,
  resolveClientForSource,
  resolveStateDir
} from './config.mjs'
import {
  clientBinaryPath,
  readVersion,
  recoverOrphanedBinary,
  recoverUnderInstallLock,
  runSelfUpdate
} from './client-binary.mjs'
import { printHelpIfRequested, hasHelpFlag } from './cli-help.mjs'
import { normalizePathEnv } from './schedule.mjs'
import { recordClientVersion } from './client-version-state.mjs'
import { readSince } from './sync-options.mjs'
import { closeScheduledLogRuntime, createScheduledLogRuntime } from './logs.mjs'
import { runUpgrade } from './upgrade.mjs'
import { samePath } from './upgrade-utils.mjs'
import { errorMessage } from './error-message.mjs'
import { unsupportedNodeVersionWarning, warnUnsupportedNodeVersion } from './node-version.mjs'
import { acquireLock, lockHasToken, releaseLock, waitForLock } from './coordinator-lock.mjs'
import { runScheduledRetry, transientSyncExitCode } from './scheduled-retry.mjs'
import { selfUpdateLockFileName, stateLockRuntime } from './state-lock-runtime.mjs'
import { writeScheduledSyncState } from './scheduled-sync-state.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { ensureLauncher } from './launcher.mjs'
import { describeGitClientSource, tsCollectorRetiredError } from './ts-retirement.mjs'

const defaultSyncLockTimeoutMs = 60_000

// Hook-mode runs get a wall-clock bound so a wedged scan cannot hold the sync lock or the
// notify caller indefinitely. The default leaves generous room above the observed long tail
// (a full Codex history scan measured at ~25 minutes on a 38 GB session tree); a shorter
// value trades a lost hook cycle for faster failure visibility. Manual and scheduled runs
// are never bounded.
const defaultHookSyncTimeoutMs = 30 * 60 * 1000
// setTimeout stores its delay in a signed 32-bit integer and silently clamps anything
// larger to 1ms (with a TimeoutOverflowWarning). A configured bound past this ceiling would
// therefore kill every hook run immediately instead of never — the opposite of what the
// operator asked for. `coordinator.mjs` documents the same clamp for its continuation delay.
const maxHookSyncTimeoutMs = 2_147_483_647

export function readHookSyncTimeoutMs(env = process.env) {
  const configured = env.TOKENBOARD_HOOK_SYNC_TIMEOUT_MS
  if (configured === undefined || configured === '') return defaultHookSyncTimeoutMs
  if (!/^[1-9][0-9]*$/.test(configured)) {
    throw new Error('TOKENBOARD_HOOK_SYNC_TIMEOUT_MS must be a positive integer number of milliseconds')
  }
  const timeoutMs = Number(configured)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs > maxHookSyncTimeoutMs) {
    throw new Error(
      `TOKENBOARD_HOOK_SYNC_TIMEOUT_MS must be at most ${maxHookSyncTimeoutMs}; larger values are clamped by setTimeout to 1ms and would kill every hook run`
    )
  }
  return timeoutMs
}

if (isMain()) {
  // A scheduled or hook run on an unsupported Node warns but keeps going: the
  // warning names the version and the security rationale, and refusing here
  // would leave installs pinned to an older Node with no working path at all.
  // `--help` stays a pure read on any runtime, which is what the CLI contract
  // tests assert.
  if (!hasHelpFlag(process.argv.slice(2))) {
    if (warnUnsupportedNodeVersion(process.versions.node)) {
      // Windows Task Scheduler discards the task's stderr, and the old refusal was only
      // visible because it mirrored itself into daily-sync.err.log; keep the warning
      // equally visible. macOS is excluded because launchd already redirects the job's
      // stderr into that same file (a mirror would duplicate the line); Linux keeps
      // stderr in the journal. Outside scheduled runs this is a no-op either way.
      if (process.platform !== 'darwin') {
        recordScheduledFailure(unsupportedNodeVersionWarning(process.versions.node).trimEnd(), process.env)
      }
    }
  }
  // A scheduled tick that still uses the legacy entry migrates the schedule onto
  // the launcher for the *next* tick. Failures here must never block this sync:
  // the migration is a convenience, and this run already works.
  if (process.argv.slice(2).includes('--scheduled')) {
    try {
      ensureLauncherForScheduledEntry()
    } catch (error) {
      try {
        process.stderr.write(`TokenBoard launcher migration skipped: ${redactUrlCredentials(errorMessage(error))}\n`)
      } catch {
        // stderr closed; the sync below still matters more.
      }
    }
  }
  runCli()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(`TokenBoard sync failed: ${redactUrlCredentials(errorMessage(error))}`)
      process.exit(1)
    })
}

// Installs the launcher (idempotent) so the schedule's next regeneration and the
// handlers point at it. Reads the config dir the same way the rest of sync does.
function ensureLauncherForScheduledEntry() {
  const homeDir = homedir()
  const stateDir = configDirFromInvocation({ env: process.env }, homeDir)
  const sourceDir = dirname(fileURLToPath(import.meta.url))
  return ensureLauncher({ configDir: stateDir, sourceDir, platform: process.platform })
}

async function runCli() {
  if (
    printHelpIfRequested(
      process.argv.slice(2),
      'Usage: sync.mjs [--mode preview|sync] [--source SOURCE] [--until YYYY-MM-DD] [--scheduled] [--hook] [--skip-upgrade]'
    )
  ) {
    return 0
  }
  let logs
  try {
    const flags = parseArgs(process.argv.slice(2))
    const config = readConfig()
    const homeDir = homedir()
    const invocation = buildSyncInvocation({
      flags,
      config,
      pathEnv: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      homeDir,
      nodePath: process.execPath,
      platform: process.platform
    })
    try {
      logs = createScheduledLogRuntime({
        env: process.env,
        homeDir,
        scheduled: flags.scheduled === true
      })
    } catch (logError) {
      // A broken log directory (permissions, disk full) must not cancel the sync itself:
      // the collected usage matters more than the log file. Fall back to the terminal
      // mode and keep going; the failure is still visible on stderr.
      logs = null
      console.error(
        `TokenBoard could not open its scheduled logs, continuing without them: ${redactUrlCredentials(errorMessage(logError))}`
      )
    }

    return await runSyncInvocation({
      flags,
      invocation,
      logs,
      stateDir: configDirFromInvocation(invocation)
    })
  } catch (error) {
    console.error(`TokenBoard sync failed: ${redactUrlCredentials(errorMessage(error))}`)
    return 1
  } finally {
    closeScheduledLogRuntime(logs)
  }
}

// recordScheduledFailure mirrors a startup failure into the scheduled sync's error log.
//
// Anything that gives up before `runCli` opens the log runtime exits while the runner's own
// capture is the only place the message lands. On Windows that capture is discarded — the task
// recorded `LastTaskResult: 1` for every run from 2026-10-30 to 2026-11-16 with no output at
// all — and launchd drops stdout/stderr unless a path is set. Writing the message into
// `daily-sync.err.log` puts it where an operator already looks. Failures to log are swallowed:
// the exit code is the contract, and logging must not mask the reason.
export function recordScheduledFailure(message, env = process.env, { now = new Date() } = {}) {
  try {
    const runtime = createScheduledLogRuntime({
      env,
      homeDir: homedir(),
      scheduled: env.TOKENBOARD_SCHEDULED_SYNC === '1',
      now
    })
    if (!runtime) return false
    writeFileSync(runtime.stderrFd, `${now.toISOString()} ${message}\n`)
    closeScheduledLogRuntime(runtime, { now })
    return true
  } catch {
    return false
  }
}

export async function runSyncInvocation({
  flags = {},
  invocation,
  logs,
  stateDir,
  runWithLock = runWithSyncLock,
  runRetry = runScheduledRetry,
  writeState = writeScheduledSyncState,
  onStateError = (message) => console.error(message),
  now = Date.now
}) {
  const scheduled = flags.scheduled === true
  const source = invocation?.source || flags.source || 'all'
  const startedAt = new Date(now()).toISOString()
  const recordState = (status, details = {}) => {
    if (!scheduled) return
    try {
      writeState({
        stateDir,
        source,
        status,
        startedAt,
        updatedAt: now(),
        ...(status === 'running' ? {} : { completedAt: now() }),
        ...(Number.isSafeInteger(details.exitCode) ? { exitCode: recordableExitCode(details.exitCode) } : {}),
        ...(details.error ? { error: redactUrlCredentials(errorMessage(details.error)) } : {})
      })
    } catch (error) {
      try {
        onStateError(`TokenBoard scheduled sync state update failed: ${errorMessage(error)}`)
      } catch {
        // State reporting must never alter the sync result or mask its primary error.
      }
    }
  }
  const run = async (runFlags = flags) =>
    runWithLock({
      flags: runFlags,
      stateDir,
      run: () => runSync({ flags: runFlags, invocation, logs })
    })

  let deferredBy
  try {
    recordState('running')
    const result = await run()
    const exitCode = typeof result === 'number' ? result : 0
    if (exitCode === transientSyncExitCode) {
      if (flags.hook === true) {
        // A hook has a caller that can act on this after all: notify.mjs turns the code into
        // a `transient` marker and the coordinator schedules a trailing retry. Collapsing it
        // to 1 here (the pre-2026-11-15 behaviour) made a busy collector lock indistinguishable
        // from a broken provider, so the source sat in the signal queue until some later
        // trigger happened to cover it. The hook handler spawns this script detached with
        // stdio ignored, so the code is read by notify.mjs only.
        return exitCode
      }
      if (!canDeferScheduledRun(flags)) {
        // Nothing retries an unscheduled run, so report a plain failure instead
        // of surfacing an internal deferral code the caller cannot act on.
        recordState('failed', { exitCode: 1 })
        return 1
      }
      deferredBy = new Error(`collector exited with transient code ${exitCode}`)
    } else {
      recordState(exitCode === 0 ? 'success' : 'failed', { exitCode })
      return result
    }
  } catch (error) {
    if (!shouldDeferScheduledSync(flags, error)) {
      recordState('failed', { exitCode: 1, error })
      throw error
    }
    deferredBy = error
  }

  // No exitCode here. `transientSyncExitCode` is an internal contract between the
  // collector and the retry loop; the state file is user-visible through
  // `status.mjs`, and the non-scheduled branch above already normalizes the same code
  // to 1 precisely so it is not surfaced. A `deferred` row means "retrying", which the
  // status field already says, so recording the number would only leak an internal
  // code the reader cannot act on.
  recordState('deferred', { error: deferredBy })
  const retryFlags = { ...flags, 'skip-upgrade': true }
  let result
  try {
    result = await runRetry({
      stateDir,
      source,
      runAttempt: () => run(retryFlags)
    })
  } catch (retryError) {
    recordState('failed', { exitCode: 1, error: retryError })
    throw retryError
  }
  if (result.skipped) {
    console.error('TokenBoard scheduled sync deferred because another scheduled retry is active.')
  } else if (result.exhausted) {
    console.error(`TokenBoard scheduled sync retry exhausted after ${result.attempts} attempts.`)
  } else if (result.deferredByServer) {
    // The collector recorded the server's own floor (Retry-After) on the failed upload and
    // the chain will not hold the process for it: the next natural trigger retries, with
    // the snapshots still queued in the cursor.
    console.error(
      `TokenBoard scheduled sync deferred: the server asked for uploads to resume no earlier than ${result.nextRetryAt ?? 'its next window'}.`
    )
  }
  const exitCode = Number.isSafeInteger(result.exitCode) ? result.exitCode : 1
  // `skipped` means another scheduled retry already holds the lock: this run handed the
  // work off, which is the `deferred` state, not a failure. The old order tested
  // `exitCode !== 0` first, and a skip reports no exit code at all, so the fallback 1
  // made every handoff look like a failure — contradicting both the message printed just
  // above and the `deferred` row the retry loop itself had written. A skip has no exit
  // code to report, so none is recorded.
  const skipped = result.skipped === true
  const deferredByServer = result.deferredByServer === true
  const status = skipped || deferredByServer ? 'deferred' : result.exhausted || exitCode !== 0 ? 'failed' : 'success'
  // A server-deferred run is like a skip: the chain handed the retry to the next natural
  // trigger and nothing was uploaded, so it exits 0 — the OS scheduler must not record a
  // failure the user cannot act on — while the state file still says `deferred`.
  const recordedExitCode = result.exhausted ? 1 : deferredByServer ? 0 : exitCode
  const recordedError =
    result.error ??
    (result.exhausted && exitCode === transientSyncExitCode
      ? `sync exited with transient code ${transientSyncExitCode} through ${result.attempts} attempts; snapshots remain queued`
      : undefined)
  recordState(status, {
    ...(skipped || deferredByServer ? {} : { exitCode: recordedExitCode }),
    ...(recordedError ? { error: recordedError } : {}),
    ...(deferredByServer && !recordedError && result.nextRetryAt
      ? { error: `server asked for uploads to resume no earlier than ${result.nextRetryAt}` }
      : {})
  })
  // 75 is an internal contract with the retry loop, not something the state file — which
  // `status.mjs` prints verbatim — should carry: a reader has no way to know it means
  // "the collector was busy". An exhausted budget is a recorded failure, with the cause
  // kept in the error text so the distinction is not lost.
  return recordedExitCode
}

// runPreCollectUpgrade is the upgrade step that runs before collection.
//
// A binary client owns its own upgrade: it calls its `self-update`, which
// verifies the download against the release's checksums and swaps the binary
// only after the new one has answered `version`. That is what decouples the
// upgrade from the git worktree — the checkout no longer has to be clean, or
// even present, for the client to move forward.
//
// A git client keeps the checkout upgrade, unchanged. A binary install that
// kept its checkout still updates that checkout: the skill scripts live inside
// it (every official install clones the repository and runs setup from it),
// and the binary's skill sync fast-forwards a checkout-resident tree
// (`git pull --ff-only` in the Go client) instead of replacing it, so the
// worktree is never dirtied — the checkout is the only channel that keeps
// those scripts current, the model `migrateToBinaryClient` documents when it
// says the skill keeps updating itself from the checkout until it is gone. Hook syncs never upgrade at all:
// they only enqueue and reconcile usage, and a hook must not make a network
// request it cannot afford.
//
// Recovery runs before the upgrade gate. Restoring a binary left missing by a
// swap interrupted between its two renames is a local `rename`, not an upgrade
// and not a network call — so every switch that holds a client on its current
// version (`--skip-upgrade`, `TOKENBOARD_AUTO_UPGRADE=0`, the scheduled retry's
// own `skip-upgrade`) and the hook mode still get it. Running it only inside
// `runSelfUpdate` put the repair behind those switches, and a machine that
// interrupted a swap while they were set reported "client is not installed" on
// every later run with no automatic way back.
//
// A failure on either path is a warning, never a sync failure: an offline
// machine is a normal state, and the collector keeps working on the version it
// has.
// skillDirInsideCheckout answers whether the skill directory this run's
// upgrade would rewrite is the checkout's own tree. runUpgrade resolves that
// directory the same way: an explicit flag, then the environment, then the
// skill tree whose scripts folder holds the running module — the parent of
// this module's own folder, not the folder itself.
export function skillDirInsideCheckout({
  flags = {},
  env = process.env,
  repoDir,
  moduleUrl = import.meta.url,
  platform = process.platform
} = {}) {
  if (!repoDir) return false
  const skillDir = flags['skill-dir'] || env.TOKENBOARD_SKILL_DIR || resolve(dirname(fileURLToPath(moduleUrl)), '..')
  return samePath(skillDir, join(repoDir, 'skills', 'tokenboard'), platform)
}

export async function runPreCollectUpgrade({
  flags = {},
  invocation,
  logs,
  env = process.env,
  upgrade = runUpgrade,
  selfUpdate = runSelfUpdate,
  recover = recoverOrphanedBinary,
  binaryPresent = existsSync,
  checkoutPresent = (dir) => Boolean(dir) && existsSync(join(dir, '.git')),
  log = createUpgradeLogger(logs),
  warn = (message) => console.error(message)
} = {}) {
  if (invocation?.clientType === 'binary') {
    // Only when the target is genuinely missing: recovery renames a backup into
    // place, so it must never run over a working install. `runSelfUpdate` keeps
    // its own call as a second line of defence — it becomes the only caller when
    // this one is skipped, and it re-checks existence before deciding.
    //
    // A hook run can reach here without sync.lock (the coordinator-lock
    // shortcut above), and a self-update elsewhere sits in the window between
    // its two renames, where the target is absent by design. Recovery takes the
    // same self-update.lock the swap holds, so it cannot pull a backup out from
    // under a live update; if the lock is held, the target is missing for a
    // reason another process is handling, and the next run recovers instead.
    if (!binaryPresent(invocation.command)) {
      recoverUnderUpdateLock({
        binaryPath: invocation.command,
        env: invocation.env || env,
        stateDir: configDirFromInvocation(invocation),
        recover,
        log,
        warn,
        redact: redactUrlCredentials
      })
    }
    // The switches that hold the git client on its current version must hold
    // the binary too: an automatic self-update rewrites the executable itself,
    // which is harder to undo than a checkout `git checkout` can revert.
    // `shouldRunUpgrade` also covers `--hook`, so a hook still never upgrades.
    if (!shouldRunUpgrade({ flags, env })) {
      return
    }
    try {
      // The invocation's env carries the release feed this client was
      // installed from; spawning with the ambient process env instead would
      // let a scheduled update reach a different feed than the install used.
      selfUpdate({
        binaryPath: invocation.command,
        scheduled: flags.scheduled === true,
        env: invocation.env || env,
        log
      })
    } catch (error) {
      warn(`TokenBoard self-update skipped: ${redactUrlCredentials(errorMessage(error))}`)
    }
    // The two channels are independent: an offline self-update must not stop
    // the checkout from refreshing the scripts, and a broken checkout must not
    // stop the binary from updating. Warnings inside the upgrade (a skipped
    // migration, say) must go through the same sink as the catch below: on
    // Windows a scheduled run has no console, and runUpgrade's default
    // console.warn would vanish with it.
    //
    // The upgrade rewrites whichever skill directory it resolves — the
    // checkout's own tree by default, but a different one when the shell
    // injected TOKENBOARD_SKILL_DIR or --skill-dir. A custom directory belongs
    // to the binary's release channel (its tree is pinned to the running
    // release); copying the checkout's default-branch tree over it would leave
    // the scripts ahead of the binary. So the binary path upgrades the
    // checkout only when it serves the skill tree this run executes from.
    if (checkoutPresent(invocation.repoDir) && skillDirInsideCheckout({ flags, env, repoDir: invocation.repoDir })) {
      try {
        await upgrade({ flags, automatic: true, log, warn })
      } catch (error) {
        warn(`TokenBoard checkout upgrade skipped: ${redactUrlCredentials(errorMessage(error))}`)
      }
    }
    return
  }

  if (!shouldRunUpgrade({ flags, env })) {
    return
  }
  try {
    await upgrade({ flags, automatic: true, log, warn })
  } catch (error) {
    warn(`TokenBoard upgrade skipped: ${redactUrlCredentials(errorMessage(error))}`)
  }
}

// recoverUnderUpdateLock is the sync path's entry to the shared recovery: it
// takes the same self-update.lock the Go swap holds, so a hook run (which can
// reach here without sync.lock) cannot move an in-flight update's backup away.
// The lock logic lives with the recovery it guards, in client-binary.mjs.
//
// The invocation env is handed over unchanged when it names a state directory:
// the Go client resolves TOKENBOARD_STATE_DIR itself, and resolving it here
// first would make the skill lock a different path than the Go side for a
// value with surrounding spaces. Only a missing TOKENBOARD_STATE_DIR is
// filled from the directory this run already resolved.
function recoverUnderUpdateLock({ binaryPath, env = {}, stateDir, recover, log, warn, redact }) {
  const lockEnv = env.TOKENBOARD_STATE_DIR === undefined && stateDir ? { ...env, TOKENBOARD_STATE_DIR: stateDir } : env
  try {
    recoverUnderInstallLock({ binaryPath, env: lockEnv, log, recover })
  } catch (error) {
    warn(`TokenBoard binary recovery skipped: ${redact(errorMessage(error))}`)
  }
}

// recordClientVersionForInvocation notes the version this run is about to
// execute, so status.mjs can report "this version, since then" next to the
// sync results. A git client has no single binary version; it records nothing.
// Failures to record never fail the sync, but they do warn: a record that
// silently stopped working looked identical to a healthy run with no change.
export function recordClientVersionForInvocation({
  invocation,
  spawn,
  now = Date.now,
  record = recordClientVersion,
  warn = () => {}
} = {}) {
  if (invocation?.clientType !== 'binary') return null
  try {
    // readVersion defaults to the real spawnSync; passing undefined here keeps
    // a git-only process from ever needing child_process to be reachable.
    const version = readVersion(invocation.command, spawn ?? spawnSync, ['version'])
    if (!version) {
      // readVersion answers null for a binary that cannot run or prints
      // nothing. Nothing to record, but a broken probe looked exactly like a
      // healthy one that had no version, so say so once.
      if (typeof warn === 'function')
        warn(`TokenBoard client version not recorded: ${invocation.command} did not answer version`)
      return null
    }
    // Same resolution as the sync lock and the Go side: an explicit state dir,
    // then the config dir, then ~/.tokenboard. Without the last step a manual
    // sync (which sets neither variable) recorded nothing at all.
    const stateDir = configDirFromInvocation(invocation)
    return record({ stateDir, version, now })
  } catch (error) {
    // A diagnostic must never fail the sync, but it must not vanish either: a
    // broken probe looked exactly like "no version to record".
    if (typeof warn === 'function') warn(`TokenBoard client version not recorded: ${errorMessage(error)}`)
    return null
  }
}

// upgradeThenRecordVersion runs the upgrade step and only then notes the
// version this run will execute. self-update replaces the binary at the same
// path in place, so the version present after the upgrade is exactly the one
// the collector is about to spawn; recording first would report the change a
// run late and stamp `since` at the old version's start.
export async function upgradeThenRecordVersion({
  flags,
  invocation,
  logs,
  upgrade = runPreCollectUpgrade,
  record = recordClientVersionForInvocation,
  write = writeSync,
  warn = createUpgradeWarn(logs)
} = {}) {
  await upgrade({ flags, invocation, logs, warn })
  const changed = record({ invocation, warn })
  if (!changed?.changed) return changed
  const from = changed.previous ? ` (was ${changed.previous})` : ''
  try {
    if (logs) write(logs.stdoutFd, `TokenBoard client version ${changed.version}${from}\n`)
    else warn(`TokenBoard client version ${changed.version}${from}`)
  } catch {
    // A diagnostic line must never fail the sync.
  }
  return changed
}

async function runSync({ flags, invocation, logs }) {
  await upgradeThenRecordVersion({ flags, invocation, logs })

  // Hold the run to the binary client. A legacy install migrated by the
  // upgrade step above resolves to the fresh binary here; one that is still on
  // git gets the retirement error instead of a collector spawn. (The bundled
  // ccusage config used to be refreshed here for the git branch; binary
  // invocations never needed it, and git is refused below.)
  const effectiveInvocation = resolveRuntimeClient({ flags, invocation })

  // resolveRuntimeClient only returns binary invocations, so the only
  // missing-client case left is a binary that was never installed.
  if (!existsSync(effectiveInvocation.command)) {
    console.error(`TokenBoard client is not installed: ${effectiveInvocation.command}`)
    console.error('Run setup.mjs again or run upgrade.mjs --to-binary.')
    return 1
  }

  const hookTimeoutMs = flags.hook === true ? readHookSyncTimeoutMs() : undefined
  const result = await runCollectorProcess(effectiveInvocation, logs, { hookTimeoutMs })

  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') {
      console.error(`TokenBoard hook sync timed out after ${hookTimeoutMs} ms; the collector process was killed`)
    } else {
      console.error(`Failed to run ${effectiveInvocation.command}: ${errorMessage(result.error)}`)
    }
    return 1
  }

  return result.status ?? 1
}

// The collector's own stdout/stderr must reach the scheduled log through the same credential
// redaction the parent's log lines go through. Inheriting the log fds (`stdio: [...fd]`) writes
// the child's output straight into a file that outlives the terminal — a provider or `ccusage`
// error echoing `tb_upload_…` or `https://user:token@host/…` would land there intact. Capture
// instead and forward each line through `redactUrlCredentials`, the way `upgrade-utils` already
// does for the git steps. The child still inherits the real terminal when there is no log file,
// so interactive runs keep their live output.
//
// Output streams line by line instead of accumulating in a 64 MiB buffer: a run killed
// mid-flight keeps everything it already printed, memory stays flat regardless of run length,
// and per-line redaction is equivalent because every redact rule is single-line anchored.
// A hook run's child is the collector, which spawns ccusage (or a language server) of its
// own. Killing only the direct child leaves those grandchildren running: the collector is
// gone, but the scan that blew the budget keeps burning CPU and memory with nothing left to
// stop it. Spawning detached makes the child a process-group leader on POSIX, so the kill
// can take the whole tree.
//
// `detached` is only set when a bound will actually be enforced. A manual run has no bound,
// and detaching it would take the child out of the terminal's foreground process group —
// Ctrl-C would then stop sync.mjs but leave the collector running.
//
// Windows has no process groups in that sense, and `detached` there means a new console
// rather than a new group, so the direct-child kill stays the best available answer.
function spawnOptionsFor(invocation, stdio, bounded) {
  return {
    cwd: invocation.cwd,
    env: invocation.env,
    stdio,
    shell: invocation.shell,
    detached: Boolean(bounded) && process.platform !== 'win32'
  }
}

function killProcessTree(child, signal = 'SIGKILL') {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // The group is already gone (ESRCH) or the child never became a leader; fall through
      // to the direct kill rather than reporting a timeout we did not actually enforce.
    }
  }
  try {
    child.kill(signal)
  } catch {}
}

export async function runCollectorProcess(invocation, logs, options = {}) {
  const spawnChild = options.spawn || spawn
  const write = options.write || writeSync
  if (!logs) {
    // Interactive mode keeps the child on the real terminal, but the process must still be
    // awaited: spawn returns a ChildProcess, not a result, and the caller reads `status`.
    //
    // The hook timeout applies here too. A hook run is exactly this branch — notify spawns
    // sync.mjs with `--hook` and no scheduled-log environment — so bounding only the logged
    // branch left the production hook path unbounded, and a wedged scan there holds the
    // coordinator's sync lock with nothing to kill it.
    const child = spawnChild(
      invocation.command,
      invocation.args,
      spawnOptionsFor(invocation, 'inherit', Boolean(options.hookTimeoutMs))
    )
    let timedOut = false
    let timer
    if (options.hookTimeoutMs) {
      timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
      }, options.hookTimeoutMs)
    }
    const outcome = await new Promise((resolve) => {
      child.once('error', (error) => resolve({ error }))
      child.once('exit', (code, signal) => resolve({ code, signal }))
    })
    clearTimeout(timer)
    if (outcome.error) return { status: 1, error: outcome.error }
    if (timedOut) {
      return {
        status: 1,
        error: Object.assign(new Error(`collector run exceeded the ${options.hookTimeoutMs} ms hook timeout`), {
          code: 'ETIMEDOUT'
        })
      }
    }
    return { status: outcome.code ?? (outcome.signal ? 1 : 0), error: null }
  }

  const child = spawnChild(
    invocation.command,
    invocation.args,
    spawnOptionsFor(invocation, ['ignore', 'pipe', 'pipe'], Boolean(options.hookTimeoutMs))
  )
  const stdoutPipe = pipeRedacted(child.stdout, logs.stdoutFd, write)
  const stderrPipe = pipeRedacted(child.stderr, logs.stderrFd, write)
  let timedOut = false
  let timer
  if (options.hookTimeoutMs) {
    // Only hook-mode callers pass a bound; manual and scheduled runs are never killed.
    timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, options.hookTimeoutMs)
  }

  const outcome = await new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }))
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  clearTimeout(timer)
  await drainPipes([stdoutPipe, stderrPipe], options.streamDrainTimeoutMs)

  if (outcome.error) return { status: 1, error: outcome.error, stdout: '', stderr: '' }
  if (timedOut) {
    return {
      status: 1,
      error: Object.assign(new Error(`collector run exceeded the ${options.hookTimeoutMs} ms hook timeout`), {
        code: 'ETIMEDOUT'
      }),
      stdout: '',
      stderr: ''
    }
  }
  return { status: outcome.code ?? (outcome.signal ? 1 : 0), stdout: '', stderr: '' }
}

function pipeRedacted(stream, fd, write) {
  const pipe = new Promise((resolve) => {
    if (!stream) {
      resolve()
      return
    }
    stream.setEncoding('utf8')
    createInterface({ input: stream }).on('line', (line) => writeRedactedOutput(fd, line, write))
    stream.once('end', resolve)
    stream.once('error', resolve)
  })
  pipe.stream = stream
  return pipe
}

// After the child exits, the stdio pipes stay open as long as any orphaned grandchild
// (ccusage, tsx) that inherited them is still running: the 'end' events never fire and the
// run would hang forever on a process that is already gone. The logs already hold everything
// the child printed, so once the drain grace elapses the parent destroys whichever pipes have
// not settled; their 'error'/'end' handlers in pipeRedacted then resolve the promises. A
// destroy call on its own proves nothing (readline also destroys the stream on natural
// 'end'), which is why the guard watches the pipe promises, not the stream events.
function drainPipes(pipes, streamDrainTimeoutMs) {
  const graceMs = streamDrainTimeoutMs ?? 5_000
  return new Promise((resolve) => {
    let done = false
    const settle = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      for (const pipe of pipes) pipe.stream?.destroy?.()
      settle()
    }, graceMs)
    Promise.all(pipes).then(settle, settle)
  })
}

export function writeRedactedOutput(fd, text, write = writeSync) {
  const output = String(text ?? '')
  if (!output) return
  // A diagnostic sink must never change the sync result, so a failed write is swallowed.
  try {
    write(fd, redactUrlCredentials(output.endsWith('\n') ? output.slice(0, -1) : output) + '\n')
  } catch {
    // ignore
  }
}

export function createUpgradeLogger(logs, { write = writeSync, log = console.log } = {}) {
  return (line) => {
    const message = redactUrlCredentials(String(line))
    if (!logs) {
      log(message)
      return
    }
    try {
      write(logs.stdoutFd, `${message}\n`)
    } catch {
      // A diagnostic sink must never change the upgrade or sync result.
    }
  }
}

// createUpgradeWarn routes upgrade warnings to the scheduled error log.
//
// The scheduled log runtime captures what this process writes to its fds (plus
// child pipes); a plain `console.error` goes nowhere on Windows, where a Task
// Scheduler run has no console and the wrapper batch does not redirect. Upgrade
// failures never fail the sync by design, so a swallowed warning would leave no
// trace anywhere at all. Writing the redacted line into `daily-sync.err.log`
// gives Windows the record macOS (launchd) and Linux (journal) already get.
// Without a log runtime this is the previous `console.error` behaviour.
export function createUpgradeWarn(logs, { write = writeSync, warn = (message) => console.error(message) } = {}) {
  return (message) => {
    const text = String(message ?? '')
    if (!text) return
    const redacted = redactUrlCredentials(text.endsWith('\n') ? text.slice(0, -1) : text)
    if (!logs) {
      try {
        warn(redacted)
      } catch {
        // A diagnostic must never change the sync result.
      }
      return
    }
    try {
      write(logs.stderrFd, `${redacted}\n`)
    } catch {
      // A full disk made one scheduled run's log entry unusable; the warning
      // still has to land somewhere (a scheduled run has no console on Windows,
      // so this is the terminal fallback, not a duplicate).
      try {
        warn(redacted)
      } catch {
        // A diagnostic sink must never change the upgrade or sync result.
      }
    }
  }
}

// The scheduled log is private (0700 directory, 0600 files), but an upgrade line can embed the
// configured repository URL — `https://user:token@host/…` — and the log outlives the terminal
// it used to print to. Redaction lives in its own module (`redact-credentials.mjs`) so this log
// path and the upgrade helpers that spawn the git steps scrub the same credentials the same way.

export function refreshBundledCcusageConfig(invocation, fileExists = existsSync) {
  if (invocation.env?.TOKENBOARD_CCUSAGE_CONFIG?.trim()) return invocation
  // A binary install materializes its own pricing baseline from the copy
  // compiled into it. A checkout may still be on disk — `upgrade.mjs
  // --to-binary` deliberately keeps it as the rollback — and its
  // `ccusage.json` is frozen at whatever revision it was last pulled to. The
  // Go side ranks an explicit config above its bundled one, so pointing it at
  // that stale file would price new usage with the old table and never say so.
  if (invocation.clientType === 'binary') return invocation

  const bundledCcusageConfig = join(invocation.repoDir, 'packages', 'collector', 'ccusage.json')
  if (!fileExists(bundledCcusageConfig)) return invocation

  return {
    ...invocation,
    env: {
      ...invocation.env,
      TOKENBOARD_CCUSAGE_CONFIG: bundledCcusageConfig
    }
  }
}

export function shouldRunUpgrade({ flags = {}, env = process.env } = {}) {
  if (flags.hook === true) {
    return false
  }
  if (flags['skip-upgrade'] === true) {
    return false
  }
  if (env.TOKENBOARD_SKIP_UPGRADE === '1') {
    return false
  }
  if (env.TOKENBOARD_AUTO_UPGRADE === '0') {
    return false
  }
  return true
}

export function buildSyncInvocation({
  flags = {},
  config,
  env = process.env,
  pathEnv = env.PATH || '/usr/local/bin:/usr/bin:/bin',
  homeDir = homedir(),
  nodePath = process.execPath,
  platform = process.platform,
  fileExists = existsSync
}) {
  const mode = flags.mode || 'sync'
  const source = flags.source || config.source || 'all'
  const repoDir = config.collectorDir || collectorDir()
  // Installs predating the recorded clientType have a checkout but no
  // `clientType` key. The GA default (binary) must not strand them on a
  // binary that was never installed: they stay on the checkout they have,
  // and the checkout upgrade path migrates them explicitly. Fresh installs
  // (no checkout) take the binary default. A `perSource` map does not change
  // this: it stages the SOURCE choice, not the machine's client, and treating
  // it as a reason to drop the checkout stranded staged installs on a binary
  // default their `all` runs then rejected as a mapping conflict.
  const legacyCheckout =
    !flags.client && !env.TOKENBOARD_CLIENT && !config.clientType && fileExists(join(repoDir, '.git'))
  const clientType = resolveClientForSource({
    flags,
    env,
    config,
    source,
    ...(legacyCheckout ? { machineDefault: 'git' } : {})
  })
  const packageManager = readPackageManager(flags, config)
  const { since, auto: sinceAuto } = readSince({ flags, config, env })
  const delimiter = platform === 'win32' ? ';' : ':'
  // The coordinator-lock flag and token are this process's state, not the
  // collector's. The collector's own held-lock flag is the opposite: it must
  // reach the child, or the child retakes collector-run.lock inside the wrapper
  // that already holds it.
  const {
    TOKENBOARD_COORDINATOR_LOCK_HELD: _coordinatorLockHeld,
    TOKENBOARD_COORDINATOR_LOCK_TOKEN: _coordinatorLockToken,
    TOKENBOARD_COLLECTOR_LOCK_HELD: collectorLockHeld,
    ...collectorEnv
  } = env
  const onlyWhenUnset = (key, value) => {
    if (value === undefined) return {}
    if (Object.prototype.hasOwnProperty.call(collectorEnv, key)) return {}
    return { [key]: value }
  }
  const until = normalizeUntilFlag(flags.until)
  const codexSymlinkRoots =
    Array.isArray(config.codexSymlinkRoots) && config.codexSymlinkRoots.length > 0
      ? onlyWhenUnset('TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON', JSON.stringify(config.codexSymlinkRoots))
      : {}
  const untilArgs = until === undefined ? [] : ['--until', until]
  // Shared by both clients: the endpoint contract is identical, so a switch
  // between them cannot change what gets collected or where it is uploaded.
  const sharedEnv = {
    ...collectorEnv,
    PATH: normalizePathEnv({
      pathEnv,
      homeDir,
      nodePath,
      delimiter
    }),
    TOKENBOARD_ENDPOINT: config.endpoint,
    TOKENBOARD_UPLOAD_TOKEN: config.uploadToken,
    TOKENBOARD_TIMEZONE: config.timezone,
    TOKENBOARD_SOURCE: source,
    ...codexSymlinkRoots,
    ...(until !== undefined ? { TOKENBOARD_UNTIL: until } : {}),
    TOKENBOARD_SINCE: since,
    TOKENBOARD_DEFAULT_SINCE: since,
    // Set only when `since` is this script's own rolling default: the collector
    // may then widen it from the delivered watermark (up to thirty days). An
    // explicit --since / TOKENBOARD_SINCE / config.since is honoured verbatim.
    // The empty string actively clears an inherited value, so an AUTO exported
    // by an outer call can never override an explicit window passed to this one.
    TOKENBOARD_SINCE_AUTO: sinceAuto ? '1' : '',
    // The feed this client was installed from, recorded at install time. The
    // Go client's `self-update` reads both variables, so carrying them through
    // the shared env keeps an automatic update pointed at that feed instead of
    // the compiled-in default repository.
    ...(config.releaseRepo ? onlyWhenUnset('TOKENBOARD_RELEASE_REPO', config.releaseRepo) : {}),
    ...(config.releaseBaseUrl ? onlyWhenUnset('TOKENBOARD_RELEASE_BASE_URL', config.releaseBaseUrl) : {}),
    // The Go client refreshes this skill tree after a successful self-update.
    // launcher-runtime resolves the same path from the installed launcher;
    // passing it explicitly keeps a binary-only install (no checkout, no
    // config.skillDir) on the same directory the launcher executes.
    ...onlyWhenUnset(
      'TOKENBOARD_SKILL_DIR',
      config.skillDir ||
        join(
          (env.TOKENBOARD_STATE_DIR || '').trim() ||
            (env.TOKENBOARD_CONFIG_DIR || '').trim() ||
            join(homeDir, '.tokenboard'),
          'TokenBoard',
          'skills',
          'tokenboard'
        )
    ),
    ...(flags.scheduled === true ? onlyWhenUnset('TOKENBOARD_FAIL_ON_SOURCE_ERROR', '1') : {}),
    ...(flags.hook === true
      ? {
          TOKENBOARD_HOOK_MODE: '1',
          TOKENBOARD_STATE_DIR: env.TOKENBOARD_STATE_DIR || env.TOKENBOARD_CONFIG_DIR || join(homeDir, '.tokenboard')
        }
      : {}),
    ...(collectorLockHeld ? { TOKENBOARD_COLLECTOR_LOCK_HELD: collectorLockHeld } : {})
  }

  // A binary install runs the Go client directly: the same subcommand
  // (`preview`/`sync`/`warm-hooks`), the same TOKENBOARD_* contract and the
  // same state directory, but no node, no tsx and no git checkout. The
  // ccusage config is the one thing it does not need: the Go client
  // materializes the bundled baseline itself.
  if (clientType === 'binary') {
    const binary = clientBinaryPath({
      configDir: env.TOKENBOARD_CONFIG_DIR || join(homeDir, '.tokenboard'),
      platform
    })
    return {
      command: binary,
      args: [mode, '--source', source, ...untilArgs],
      source,
      // A binary install has no checkout: the working directory is the
      // binary's own directory, which exists as soon as it is installed.
      // Pointing it at the (absent) collector directory makes spawn fail with
      // ENOENT on the command itself, which reads as "client not installed".
      cwd: dirname(binary),
      repoDir,
      clientType,
      shell: false,
      env: sharedEnv
    }
  }

  const bundledCcusageConfig = join(repoDir, 'packages', 'collector', 'ccusage.json')
  const ccusageConfig = collectorEnv.TOKENBOARD_CCUSAGE_CONFIG?.trim()
    ? undefined
    : fileExists(bundledCcusageConfig)
      ? bundledCcusageConfig
      : undefined
  return {
    command: nodePath,
    args: ['--import', 'tsx', 'src/cli.ts', mode, '--source', source, ...untilArgs],
    source,
    cwd: join(repoDir, 'packages', 'collector'),
    repoDir,
    clientType,
    shell: false,
    env: {
      ...sharedEnv,
      // The checkout client is the TypeScript collector, which still reaches
      // ccusage through a package manager (spec D6). The Go binary does not,
      // so only this branch carries the selection.
      TOKENBOARD_PACKAGE_MANAGER: packageManager,
      ...(ccusageConfig ? { TOKENBOARD_CCUSAGE_CONFIG: ccusageConfig } : {})
    }
  }
}

// resolveRuntimeClient is the collection-time guard against the retired git
// client (issue #59). An invocation that resolved to git is re-resolved once
// against the config on disk: the upgrade step immediately above may have
// migrated a legacy install to the binary (maybeMigrateToBinaryAfterUpgrade
// flips the recorded clientType), and this run should collect on the client it
// just installed instead of failing and only self-healing on the next tick.
// When nothing changed, the retirement error carries the migration steps.
//
// The rebuild uses the environment the caller built the invocation with; the
// CLI builds with the process environment, so the default below matches it.
// Injected callers (tests) pass their own env and get that env back.
export function resolveRuntimeClient({
  flags = {},
  invocation,
  configReader = readConfig,
  buildInvocation = buildSyncInvocation,
  env = process.env,
  pathEnv = env.PATH || '/usr/local/bin:/usr/bin:/bin',
  homeDir = homedir(),
  nodePath = process.execPath,
  platform = process.platform,
  fileExists = existsSync
} = {}) {
  if (invocation?.clientType === 'binary') return invocation
  let config = null
  try {
    config = configReader()
  } catch {
    // An unreadable config cannot show a migration; the retirement error below
    // stays the most actionable thing to print.
  }
  if (config) {
    const rebuilt = buildInvocation({ flags, config, env, pathEnv, homeDir, nodePath, platform, fileExists })
    if (rebuilt.clientType === 'binary') return rebuilt
  }
  throw tsCollectorRetiredError({
    surface: 'sync',
    detail: describeGitClientSource({ flags, config: config || {}, source: invocation?.source })
  })
}

function normalizeUntilFlag(value) {
  if (value === undefined) return undefined
  if (typeof value === 'boolean') throw new Error('--until requires a date value')
  const normalized = String(value).trim()
  if (!normalized) throw new Error('--until requires a date value')
  return normalized
}

export async function runWithSyncLock({ flags = {}, env = process.env, stateDir, runtime = syncLockRuntime(), run }) {
  if (typeof run !== 'function') {
    throw new Error('runWithSyncLock requires run')
  }
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new Error('runWithSyncLock requires stateDir')
  }
  ensurePrivateStateDir(runtime, stateDir)
  const lockPath = join(stateDir, 'sync.lock')
  if (isCoordinatorLockHeld({ flags, env, lockPath, runtime })) {
    return run()
  }

  let owner = acquireLock(lockPath, runtime)
  if (!owner) {
    const wait = waitForLock(lockPath, runtime)
    if (!wait.acquired) {
      throw syncLockTimeoutError(lockPath)
    }
    owner = wait.owner
  }
  let result
  let primaryError
  let primaryFailed = false
  try {
    result = await run()
  } catch (error) {
    primaryFailed = true
    primaryError = error
  }

  let releaseError
  try {
    const released = releaseLock(lockPath, runtime, owner)
    if (!released && lockHasToken(lockPath, owner.token, runtime)) {
      releaseError = new Error(`TokenBoard sync lock release was not confirmed: ${lockPath}`)
    }
  } catch (error) {
    releaseError = new Error(`TokenBoard sync lock release failed: ${errorMessage(error)}`, { cause: error })
  }

  if (primaryFailed && releaseError) {
    const combined = new AggregateError(
      [primaryError, releaseError],
      `${errorMessage(primaryError)}; ${errorMessage(releaseError)}`
    )
    if (primaryError && typeof primaryError === 'object' && 'code' in primaryError) {
      combined.code = primaryError.code
    }
    throw combined
  }
  if (primaryFailed) throw primaryError
  if (releaseError) throw releaseError
  return result
}

export { transientSyncExitCode }

function canDeferScheduledRun(flags) {
  return flags.scheduled === true && flags.hook !== true && (flags.mode || 'sync') === 'sync'
}

function shouldDeferScheduledSync(flags, error) {
  return canDeferScheduledRun(flags) && error?.code === 'TOKENBOARD_SYNC_LOCK_TIMEOUT'
}

function syncLockTimeoutError(lockPath) {
  const error = new Error(`Timed out waiting for TokenBoard sync lock: ${lockPath}`)
  error.code = 'TOKENBOARD_SYNC_LOCK_TIMEOUT'
  return error
}

function ensurePrivateStateDir(runtime, stateDir) {
  if (typeof runtime.mkdir !== 'function' || typeof runtime.chmod !== 'function') {
    throw new Error('TokenBoard sync state directory setup requires mkdir and chmod operations')
  }
  // A trailing separator makes lstat follow the final symlink (POSIX resolves
  // `link/` to its target), and a trailing `/.` survives separator trimming, so
  // the check would miss exactly the shape it exists to refuse. Clean the path
  // once and inspect and create that same cleaned path, never the raw one —
  // this mirrors Go's `filepath.Clean` in state.EnsurePrivateDir.
  const probe = cleanStateDirPath(stateDir)
  const inspect = typeof runtime.lstat === 'function' ? () => runtime.lstat(probe) : null
  const before = inspectDirectory(inspect)
  if (before?.isSymbolicLink?.()) {
    throw new Error(`TokenBoard sync state directory must not be a symbolic link: ${stateDir}`)
  }

  runtime.mkdir(probe, { recursive: true, mode: 0o700 })

  const after = inspectDirectory(inspect)
  if (after?.isSymbolicLink?.()) {
    throw new Error(`TokenBoard sync state directory must not be a symbolic link: ${stateDir}`)
  }
  if (after && typeof after.isDirectory === 'function' && !after.isDirectory()) {
    throw new Error(`TokenBoard sync state path is not a directory: ${stateDir}`)
  }
  runtime.chmod(probe, 0o700)
}

function inspectDirectory(inspect) {
  if (!inspect) return null
  try {
    return inspect()
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function isCoordinatorLockHeld({ flags, env, lockPath, runtime }) {
  return (
    flags.hook === true &&
    env.TOKENBOARD_COORDINATOR_LOCK_HELD === '1' &&
    lockHasToken(lockPath, env.TOKENBOARD_COORDINATOR_LOCK_TOKEN, runtime)
  )
}

function configDirFromInvocation(invocation) {
  return resolveStateDir(invocation.env)
}

function syncLockRuntime() {
  return stateLockRuntime({ lockTimeoutMs: defaultSyncLockTimeoutMs })
}

function isMain() {
  return isMainModule(import.meta.url)
}

// A process exit code is 0-255, but the value reaching `recordState` is not always one:
// Windows reports the untruncated 32-bit status (`GetExitCodeProcess`), so an access
// violation arrives as 3221225477 rather than a byte. `scheduled-sync-state.mjs` rejects
// anything outside 0-255 by design, and that throw is swallowed by `recordState`'s catch —
// which left the file on disk still reading `running`, making the failure indistinguishable
// from a sync that never finished. Out-of-range codes are recorded as 1 (a generic failure)
// rather than dropped, since a dropped code reads as "no exit code recorded".
function recordableExitCode(exitCode) {
  return exitCode >= 0 && exitCode <= 255 ? exitCode : 1
}
