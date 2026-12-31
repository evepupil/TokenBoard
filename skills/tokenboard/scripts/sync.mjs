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
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { isMainModule } from './is-main.mjs'
import {
  cleanStateDirPath,
  readConfig,
  parseArgs,
  collectorDir,
  normalizeGatewayRouting,
  normalizeRoutingLedgerBudgetMs,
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
import { errorMessage } from './error-message.mjs'
import { unsupportedNodeVersionWarning, warnUnsupportedNodeVersion } from './node-version.mjs'
import { acquireLock, lockHasToken, releaseLock, waitForLock } from './coordinator-lock.mjs'
import { runScheduledRetry, transientSyncExitCode } from './scheduled-retry.mjs'
import { selfUpdateLockFileName, stateLockRuntime } from './state-lock-runtime.mjs'
import { writeScheduledSyncState } from './scheduled-sync-state.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { ensureLauncher } from './launcher.mjs'
import { describeGitClientSource, tsCollectorRetiredError } from './ts-retirement.mjs'
import { usageSources } from './usage-sources.mjs'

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
// Exported for the notify wrapper's outer wait bound (K1b-5), which must
// saturate there instead of overflowing past the range spawnSync enforces.
export const maxHookSyncTimeoutMs = 2_147_483_647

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
    const message = `TokenBoard sync failed: ${redactUrlCredentials(errorMessage(error))}`
    console.error(message)
    // A scheduled run on Windows discards stderr, and the run-time log does
    // not exist yet when the failure happens before it opens (a refused git
    // config, an unreadable config). Mirror the reason into the file an
    // operator actually reads; recordScheduledFailure is a no-op outside a
    // scheduled entry. macOS is excluded because launchd already redirects
    // the job's stderr into that same file — the same split the version
    // warning uses.
    if (process.platform !== 'darwin') {
      recordScheduledFailure(message, process.env)
    }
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
  collect = runSync,
  now = Date.now
}) {
  const scheduled = flags.scheduled === true
  const source = invocation?.source || flags.source || 'all'
  const startedAt = new Date(now()).toISOString()
  const runReport = {}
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
        ...(details.error ? { error: redactUrlCredentials(errorMessage(details.error)) } : {}),
        // Carried on every row after the collector ran, whichever branch recorded it: a round that
        // failed as well as one that exited 0 lost the same source. An unwitnessed round (a numeric
        // run result, or a scheduled run whose log directory could not be opened, so the child
        // inherited the terminal) writes no marker at all rather than an empty one, because
        // `degradedSources: []` is the claim that nothing was skipped.
        ...(Array.isArray(runReport.degradedSources) ? { degradedSources: runReport.degradedSources } : {}),
        ...(Array.isArray(runReport.partialSources) ? { partialSources: runReport.partialSources } : {}),
        ...(Number.isSafeInteger(runReport.partialOther) ? { partialOther: runReport.partialOther } : {}),
        ...(runReport.collection && typeof runReport.collection === 'object'
          ? { collection: runReport.collection }
          : {})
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
      run: () => collect({ flags: runFlags, invocation, logs, report: runReport })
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
// The binary client owns its own upgrade: it calls its `self-update`, which
// verifies the download against the release's checksums and swaps the binary
// only after the new one has answered `version`. That is what decouples the
// upgrade from the git worktree — the checkout no longer has to be clean, or
// even present, for the client to move forward. The same self-update refreshes
// the skill tree from the release (fast-forwarding a checkout-resident tree in
// place, the Go side's `git pull --ff-only`), so it is the only upgrade channel
// left: the v0.7.0 retirement removed the checkout upgrade path that used to
// run here for the git client (issue #59). Hook syncs never upgrade at all:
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

export async function runPreCollectUpgrade({
  flags = {},
  invocation,
  logs,
  env = process.env,
  selfUpdate = runSelfUpdate,
  recover = recoverOrphanedBinary,
  binaryPresent = existsSync,
  log = createUpgradeLogger(logs),
  warn = (message) => console.error(message)
} = {}) {
  if (invocation?.clientType !== 'binary') return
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
  // The switches that hold the client on its current version must hold the
  // binary too: an automatic self-update rewrites the executable itself.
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

// runSync is the step that runs the client for one attempt. It must return a plain number:
// `runScheduledRetry` reads the same value through `readExitCode`, which refuses anything but an
// integer 0-255, and the retry chain calls this same closure. Anything the attempt learns that is
// not an exit code therefore travels through `report`.
export async function runSync({ flags, invocation, logs, report = null, collectProcess = runCollectorProcess }) {
  // Each attempt replaces the previous one's claims: the row describes the round that ended, so a
  // source that failed on attempt 1 and collected fine on attempt 2 must not stay marked.
  if (report) {
    report.degradedSources = undefined
    report.collection = undefined
  }
  await upgradeThenRecordVersion({ flags, invocation, logs })

  // buildSyncInvocation refuses the retired git client, so the only
  // missing-client case left here is a binary that was never installed.
  if (!existsSync(invocation.command)) {
    console.error(`TokenBoard client is not installed: ${invocation.command}`)
    console.error('Run setup.mjs again or run upgrade.mjs --to-binary.')
    return 1
  }

  const hookTimeoutMs = flags.hook === true ? readHookSyncTimeoutMs() : undefined
  const result = await collectProcess(invocation, logs, { hookTimeoutMs })
  if (report) {
    report.degradedSources = result.degradedSources
    report.partialSources = result.partialSources
    report.partialOther = result.partialOther
    report.collection = result.collection
  }

  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') {
      console.error(`TokenBoard hook sync timed out after ${hookTimeoutMs} ms; the collector process was killed`)
    } else {
      console.error(`Failed to run ${invocation.command}: ${errorMessage(result.error)}`)
    }
    return 1
  }

  return result.status ?? 1
}

// The collector's own stdout/stderr must reach the scheduled log through the same credential
// redaction the parent's log lines go through. Inheriting the log fds (`stdio: [...fd]`) writes
// the child's output straight into a file that outlives the terminal — a client or provider
// error echoing `tb_upload_…` or `https://user:token@host/…` would land there intact. Capture
// instead and forward each line through `redactUrlCredentials`. The child still inherits the real
// terminal when there is no log file,
// so interactive runs keep their live output.
//
// Output streams line by line instead of accumulating in a 64 MiB buffer: a run killed
// mid-flight keeps everything it already printed, memory stays flat regardless of run length,
// and per-line redaction is equivalent because every redact rule is single-line anchored.
// A sync run's child is the client, which may spawn a sqlite3 binary
// (TOKENBOARD_SQLITE_BIN) or, when the selected source includes Antigravity
// GUI/IDE, the Antigravity language server. Killing only the direct child
// leaves those
// grandchildren running: the client is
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

  const watch = createCollectorWatch()
  const child = spawnChild(
    invocation.command,
    invocation.args,
    spawnOptionsFor(invocation, ['ignore', 'pipe', 'pipe'], Boolean(options.hookTimeoutMs))
  )
  const stdoutPipe = pipeRedacted(child.stdout, logs.stdoutFd, write, (line) => watch.observeStdout(line))
  const stderrPipe = pipeRedacted(child.stderr, logs.stderrFd, write, (line) => watch.observeStderr(line))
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

  // A spawn error means the child never ran, so nothing was watched and no claim is made. Once it
  // did run the watched output is reported even on the timeout path: the lines printed before the
  // kill are the evidence, and dropping them would make a half-read round look unobserved.
  const watched = outcome.error ? {} : watch.result()
  if (outcome.error) return { status: 1, error: outcome.error, stdout: '', stderr: '' }
  if (timedOut) {
    return {
      status: 1,
      error: Object.assign(new Error(`collector run exceeded the ${options.hookTimeoutMs} ms hook timeout`), {
        code: 'ETIMEDOUT'
      }),
      stdout: '',
      stderr: '',
      ...watched
    }
  }
  return { status: outcome.code ?? (outcome.signal ? 1 : 0), stdout: '', stderr: '', ...watched }
}

// The exit code alone cannot tell a complete scheduled round from a partial one, and the shape that
// hides it is reachable: a claude-code/codex failure is recorded non-fatal by the collector
// (`clients/go/internal/cli/cli.go`, the `fatal:` field of `sourceFailure`), and
// `buildSyncInvocation` injects `TOKENBOARD_FAIL_ON_SOURCE_ERROR` through `onlyWhenUnset`, which
// keys on the variable *name* — so an environment that already carries it with any value other than
// `1` (an empty value included) leaves the collector non-strict, and the round exits 0 with a source
// it never read. A round that exits non-zero is recorded as `failed` either way, and still gains the
// source name, which is the thing it could not report before.
//
// This watch turns the captured child output into two claims the state file can carry:
//
//   - `degradedSources`: every `Skipping <source> source:` line that names a real usage source.
//     `Skipping unavailable <source> source:` is excluded on purpose: that is the collector's
//     "this tool is not installed here" line, which the run itself does not count as a failure,
//     and it is the normal state of any machine without all 21 tools. Other `Skipping …` warnings
//     name a file, not a source, and are excluded by the ` source:` anchor plus the closed set.
//     The coverage is therefore exactly "sources the collector reported in that one form": the three
//     Antigravity sources fail through
//     `Antigravity collection: source=… status=failed category=…` instead (`cli.go:1756-1759`), so
//     they never land here. That is not a silent-success hole — their failures carry `fatal: true`
//     (`cli.go:1754`), which makes the whole round fail — but an empty list means "no source skipped
//     in this form", not "every source was collected in full".
//   - `collection`: the `upserted`/`skipped` counts from the sync payload the client prints to
//     stdout, so "this machine has delivered nothing for a week" is checkable without reading
//     logs. Per-source row counts do not exist in any output this wave may read, and adding one
//     would be a new client protocol field, which this wave must not do.
//
// Only a source slug and a reason *category* are retained. The line text is dropped deliberately:
// it embeds absolute session paths, and both values are printed by `status.mjs`, whose output is
// pasted into issues.
const skippedSourcePattern = /^Skipping (unavailable )?(\S+) source: (.*)$/
// G6 step 2: the compact per-source line the client prints when a bounded walk passed over items of
// a scan (`sessionscan.PartialTally`, `sessionwalk.PartialDiagnostic`) - an item is a skipped directory or
// a single log whose read was denied. It is a *second* list, never folded into `degradedSources`:
// that column means "this source delivered nothing", while a pruned scan delivered most of the tree,
// and conflating them would have `status.mjs` report a partial collection as a total one.
// The category words and the source slugs are closed sets, because the only thing this report may
// carry is a slug and one of these words - nothing off them is echoed. But dropping an off-set line
// silently would recreate the defect this column removes: a newer client naming a source or a word
// this mirror does not know would leave `complete: true` and `partialSources: []`. So such a line is
// counted as `partialOther` instead - a number, never the unknown text.
const partialSourcePattern = /^Partial (\S+) source: scan gap \(([^)\s]+) item\(s\) pruned: ([^)]*)\)$/
// The shell of the same contract, for the case where only its inner shape moved. Each of the eight
// drift shapes pinned in `sync.test.mjs` (unit word renamed, spacing moved in four ways, `pruned:`
// un-glued, its colon dropped, a trailing explanation) matched nothing at all under the strict
// pattern, so a pruned round went back to reading `complete: true` with no count anywhere: the strict
// pattern attributes, and without it the line simply vanished. Matching the shell turns that silence
// into `partialOther`.
// Two bounds are deliberate. It keeps the whole `source: scan gap (` anchor rather than `^Partial\b`,
// because an unrelated client line starting with the same word would then be counted as pruning.
// And it requires the line to END with `)`, so a producer that leaked a path
// (`... pruned: depth) under /Users/...`) is still discarded outright - counting it would put a
// near-miss line into the same report that must never carry a path.
const partialShellPattern = /^Partial\s+\S+\s+source:\s+scan gap\s*\((.*)\)$/
export const partialCategoryWords = ['depth', 'entries', 'rootcut']
// The payload is `json.MarshalIndent(…, "", "  ")`, so its top-level numbers sit at exactly two
// spaces. Only `upserted`/`skipped` are read; `timings` and the self-update payload are ignored.
const collectorPayloadCountPattern = /^ {2}"(upserted|skipped)":\s*(\d+),?\s*$/
const degradedSourceNames = new Set(usageSources)

export function createCollectorWatch() {
  const reasons = new Map()
  const partials = new Map()
  let partialOther = 0
  let counts = null
  return {
    observeStderr(line) {
      const partial = partialSourcePattern.exec(line)
      if (partial) {
        const source = partial[1]
        const count = Number(partial[2])
        const seen = new Set(String(partial[3]).split('|'))
        const known = [...seen].filter((word) => partialCategoryWords.includes(word))
        // Anything this mirror cannot name - an unknown source slug, an unknown category word, or a
        // count the client should never have printed - still says "a bounded walk passed over history
        // this round", so it is counted rather than dropped. The count is all that is kept; the unknown
        // text never reaches the state file, `status` or a notice.
        const named = degradedSourceNames.has(source) && known.length > 0 && known.length === seen.size
        const counted = Number.isSafeInteger(count) && count > 0
        if (!named || !counted) {
          partialOther += 1
          // Only a line this mirror can still attribute to a source keeps an entry. An impossible
          // count (`pruned: 0`) arrives with valid words, and dropping it without the count would
          // re-open the same hole: the renderer in Go never prints cuts <= 0, so it means drift.
          if (!counted || !degradedSourceNames.has(source) || known.length === 0) return
        }
        // F-C: a supported multi-home configuration (TOKENBOARD_CODEX_HOMES) runs the same source's
        // scoped collect once per home, so the client prints several `Partial codex source: ...` lines
        // for one round. One entry per source, `<n>` summed and categories unioned in canonical order
        // - never a list that grows with the number of homes, and never dropping the first line's
        // category in favour of the second's.
        const previous = partials.get(source)
        partials.set(source, {
          count: (previous?.count ?? 0) + count,
          words: new Set([...(previous?.words ?? []), ...seen])
        })
        return
      }
      // The strict shape above is the only route to an attributed entry. A line that is recognisably
      // this contract but whose shape moved is counted, never echoed - and a line that does not even
      // match the shell (an unrelated `Partial ...` message, or one carrying a trailing path) falls
      // through and stays invisible by design.
      if (partialShellPattern.test(line)) {
        partialOther += 1
        return
      }
      const match = skippedSourcePattern.exec(line)
      // Group 1 is the `unavailable ` marker: a source that is simply not installed here.
      if (!match || match[1] !== undefined) return
      const source = match[2]
      if (!degradedSourceNames.has(source)) return
      const reason = /timed out|timeout/i.test(match[3]) ? 'scan-timeout' : 'source-error'
      const previous = reasons.get(source)
      // One entry per source, first-seen order, and a timeout wins over a plain error: the
      // actionable cause must not be hidden behind a generic line printed earlier in the round.
      if (previous === undefined || (previous === 'source-error' && reason === 'scan-timeout')) {
        reasons.set(source, reason)
      }
    },
    observeStdout(line) {
      const match = collectorPayloadCountPattern.exec(line)
      if (!match) return
      const count = Number(match[2])
      if (!Number.isSafeInteger(count)) return
      counts = { ...(counts || {}), [match[1]]: count }
    },
    result() {
      return {
        degradedSources: [...reasons].map(([source, reason]) => ({ source, reason })),
        // `[]` is the claim "the round was watched and nothing was pruned", mirroring
        // `degradedSources`; a writer that never watched passes no key at all.
        // Omitted when zero: the field is a claim that something went unreported, and writing a
        // bare `partialOther: 0` into every row would make "watched and clean" and "older file"
        // indistinguishable for nothing gained.
        ...(partialOther ? { partialOther } : {}),
        partialSources: [...partials].map(([source, entry]) => ({
          source,
          reason: partialCategoryWords.filter((word) => entry.words.has(word)).join('|'),
          count: entry.count
        })),
        ...(counts ? { collection: counts } : {})
      }
    }
  }
}

function pipeRedacted(stream, fd, write, onLine) {
  const pipe = new Promise((resolve) => {
    if (!stream) {
      resolve()
      return
    }
    stream.setEncoding('utf8')
    createInterface({ input: stream }).on('line', (line) => {
      // The watcher only classifies, so it must never disturb the log write it rides along with.
      if (onLine) {
        try {
          onLine(line)
        } catch {
          // A diagnostic must never change the sync result.
        }
      }
      writeRedactedOutput(fd, line, write)
    })
    stream.once('end', resolve)
    stream.once('error', resolve)
  })
  pipe.stream = stream
  return pipe
}

// After the child exits, the stdio pipes stay open as long as any orphaned grandchild
// (a sqlite3 binary, or any other child that inherited them) is still running: the 'end'
// events never fire and the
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
  const repoDir = configuredCollectorDir(config) || String(env.TOKENBOARD_COLLECTOR_DIR ?? '').trim() || collectorDir()
  const stateDir =
    (env.TOKENBOARD_STATE_DIR || '').trim() || (env.TOKENBOARD_CONFIG_DIR || '').trim() || join(homeDir, '.tokenboard')
  // Installs predating the recorded clientType have a checkout but no
  // `clientType` key. Resolving them to git is what turns them into the
  // retirement error below instead of a spawn failure against a binary they
  // never installed (the v0.6.0 auto-migration that used to flip them was
  // removed in v0.7.0; only an explicit --to-binary migrates now). Fresh
  // installs (no checkout) take the binary default. A `perSource` map does not
  // change this: it stages the SOURCE choice, not the machine's client.
  const legacyCheckout =
    !flags.client && !env.TOKENBOARD_CLIENT && !config.clientType && fileExists(join(repoDir, '.git'))
  const clientType = resolveClientForSource({
    flags,
    env,
    config,
    source,
    ...(legacyCheckout ? { machineDefault: 'git' } : {})
  })
  // The git client is retired (v0.6.0, issue #59): a config that still
  // resolves to it is refused here, with the migration steps, before anything
  // spawns or self-updates.
  if (clientType !== 'binary') {
    throw tsCollectorRetiredError({
      surface: 'sync',
      detail: describeGitClientSource({ flags, env, config, source })
    })
  }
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
  // The stage-2 gateway routing switch lives in the config file so every launch path
  // carries it (scheduled, manual, hook); an inherited TOKENBOARD_ROUTING still wins,
  // the same rule as the Codex symlink roots. Reading it throws on a misspelling: the
  // switch is only ever written by setup, so a value that is not on or off is a typo,
  // and silently running the whole machine with it off is what strictness prevents.
  const gatewayRouting = normalizeGatewayRouting(config.gatewayRouting, 'config gatewayRouting')
  const routingBudgetMs = normalizeRoutingLedgerBudgetMs(config.gatewayRoutingBudgetMs, 'config gatewayRoutingBudgetMs')
  // Both routing keys follow one rule that onlyWhenUnset cannot express: on Windows
  // the environment is case-insensitive, so an inherited `tokenboard_routing` is the
  // same variable - writing a second spelling would hand the child an ambiguous pair
  // that each runtime resolves differently. And an inherited value that is empty or
  // blank means "unset" - the config-file convention of "missing or empty is absent",
  // extended to the environment - so those spellings are cleared instead of reaching
  // the collector as a silent off. A significant inherited value, any spelling, wins
  // over the config, exactly as before.
  const routingAdditions = {}
  for (const [key, value] of [
    ['TOKENBOARD_ROUTING', gatewayRouting],
    ['TOKENBOARD_ROUTING_LEDGER_BUDGET_MS', routingBudgetMs === undefined ? undefined : String(routingBudgetMs)]
  ]) {
    if (value === undefined) continue
    const sameKey = (name) => (platform === 'win32' ? name.toLowerCase() === key.toLowerCase() : name === key)
    const inherited = Object.keys(collectorEnv).filter(sameKey)
    if (inherited.some((name) => String(collectorEnv[name] ?? '').trim() !== '')) continue
    for (const name of inherited) delete collectorEnv[name]
    routingAdditions[key] = value
  }
  const untilArgs = until === undefined ? [] : ['--until', until]
  // The endpoint contract every run shares; it does not depend on which
  // client produced the snapshots.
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
    // The install channel, forwarded so the server can show what kind of client this
    // device runs (the device page labels it next to the version and runtime).
    TOKENBOARD_CLIENT_TYPE: clientType,
    ...codexSymlinkRoots,
    ...routingAdditions,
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
    // The launcher resolves the same path from its installed copy; passing it
    // explicitly keeps a binary-only install (no checkout, no config.skillDir)
    // on the same directory the launcher executes. A custom collectorDir keeps
    // the skill tree inside that checkout, so the fallback follows it (config,
    // then the environment override) instead of assuming the default layout.
    ...onlyWhenUnset(
      'TOKENBOARD_SKILL_DIR',
      config.skillDir ||
        join(
          configuredCollectorDir(config) ||
            String(env.TOKENBOARD_COLLECTOR_DIR ?? '').trim() ||
            join(stateDir, 'TokenBoard'),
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

  // The binary client is the only collector: the same subcommand
  // (`preview`/`sync`/`warm-hooks`), the same TOKENBOARD_* contract and the
  // same state directory, but no node, no tsx and no git checkout.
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

function configuredCollectorDir(config) {
  return typeof config.collectorDir === 'string' ? config.collectorDir.trim() : ''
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
