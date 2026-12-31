#!/usr/bin/env node
import { randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { redactLocalPaths } from './redact-path.mjs'
import { configDir, parseArgs, readConfig } from './config.mjs'
import { parseScheduleTimes } from './schedule.mjs'
import { printHelpIfRequested } from './cli-help.mjs'
import { coordinatedSync } from './coordinator.mjs'
import { isWithinCreationWindow } from './coordinator-lock.mjs'
import { maxHookSyncTimeoutMs, readHookSyncTimeoutMs } from './sync.mjs'
import { errorMessage } from './error-message.mjs'
import { transientSyncExitCode } from './scheduled-retry.mjs'
import { currentProcessStartIdentity, probeProcessLiveness, probeProcessStartIdentity } from './process-liveness.mjs'
import { createResourcePressureProbe } from './resource-pressure.mjs'

// The child's stdout/stderr are captured to build the failure message and the run log, so the
// buffer needs the same headroom every other spawn in the skill gives it. Node's default is
// 1 MiB; a diagnostic-heavy hook run (Codex session-level warnings on a large history) would
// exceed it, kill the child with ENOBUFS, and make the same hook event fail deterministically
// on every retry.
const childOutputMaxBuffer = 64 * 1024 * 1024

export const defaultNotifyCooldownMs = 15 * 60_000
// Ten minutes: long enough that a failing endpoint or a wedged provider is not re-scanned on
// every session end, short enough that a transient outage recovers without waiting for the
// scheduled run. The scheduled sync is never gated by this value.
export const defaultNotifyFailureBackoffMs = 10 * 60_000
const minNotifyCooldownMs = 60_000
// Two hours. A hook-triggered ccusage scan costs 4.6-7.6 GB of resident memory,
// and at a one-hour cap a busy afternoon still produced five full scans; the
// ceiling is what an operator can set, not a recommended value.
const maxNotifyCooldownMs = 2 * 60 * 60_000
const maxTrailingLockAcquireAttempts = 3
// A trigger that lands within half an hour of a scheduled sync is skipped: the
// scheduled run collects the same usage minutes later, and the queued signal
// makes sure the source is not dropped.
export const defaultScheduleWindowMs = 30 * 60_000

export function runNotify(options = {}) {
  const flags = options.flags || parseArgs(options.argv || process.argv.slice(2))
  const source = readSource(flags.source)
  const env = options.env || process.env
  const stateDir = options.stateDir
  const configDirectory = options.configDir || stateDir
  const trigger = { kind: 'notify', source }
  return coordinatedSync(trigger, {
    stateDir,
    // Every other knob below resolves from `env`; the resource gate has to read the same object or
    // an embedder that passes its own env silently keeps getting `process.env` inside the coordinator.
    env,
    cooldownMs: readNotifyCooldownMs(options.cooldownMs, env, options.configCooldownMs),
    failureBackoffMs: readNotifyFailureBackoffMs(options.failureBackoffMs, env, options.configFailureBackoffMs),
    scheduleWindow: readNotifyScheduleWindow(options.scheduleTimes, env, options.configScheduleTimes),
    version: options.version || 'unknown',
    now: options.now,
    mkdir: options.mkdir,
    exists: options.exists,
    readFile: options.readFile,
    writeFile: options.writeFile,
    readdir: options.readdir,
    rename: options.rename,
    link: options.link,
    unlink: options.unlink,
    sleep: options.sleep,
    process: options.process,
    processStartIdentity: options.processStartIdentity,
    readProcessStartIdentity: options.readProcessStartIdentity,
    runProcessIdentity: options.runProcessIdentity,
    platform: options.platform,
    nodeVersion: options.nodeVersion,
    runTasklist: options.runTasklist,
    trailingProcess: options.trailingProcess ?? hasTrailingDelay(env),
    // Supplied by the real CLI entry (see the main block); `undefined` keeps the coordinator
    // unguarded, which is what tests and embedders that never set it up expect.
    resourcePressure: options.resourcePressure,
    // The attempt number this worker inherited from the coordinator that spawned it; the
    // coordinator caps the chain with it (see scheduleTransientRetries). `options.transientAttempts`
    // is how runNotifyCli passes the advanced count for its own in-process continuations.
    transientAttempts: Number.isSafeInteger(options.transientAttempts)
      ? options.transientAttempts
      : readTransientAttempts(env),
    scheduleTrailing:
      options.scheduleTrailing ||
      ((trigger, delayMs) => scheduleTrailingNotify(trigger, delayMs, { ...options, env, configDir: configDirectory })),
    executeSync:
      options.executeSync ||
      ((trigger, lockToken) => executeTokenBoardSync(trigger.source, { ...options, env, lockToken }))
  })
}

export function executeTokenBoardSync(source, options = {}) {
  if (typeof options.lockToken !== 'string' || !options.lockToken) {
    throw new Error('TokenBoard coordinator lock token is required for hook sync')
  }
  const scriptPath = options.syncScriptPath || fileURLToPath(new URL('./sync.mjs', import.meta.url))
  const spawn = options.spawn || spawnSync
  // sync.mjs bounds its own hook run and kills its group, but this process
  // still waits on the child, and the coordinator chain runs with maxFollowUps
  // defaulting to 0: a child that wedges before or past its own timer would
  // hold sync.lock with no watcher. The outer bound reclaims the wait locally —
  // the child's budget (read from the same env it reads, so a malformed value
  // fails here with the same message) plus a minute for its self-kill first,
  // saturating at the int32 ceiling the budget validator itself allows: past
  // it spawnSync stops enforcing the timeout at all, and an unenforced bound
  // is the silent-unbounded wait this wave removed. At the ceiling itself the
  // outer bound saturates to the child's own budget, so the promised one
  // minute of self-kill headroom collapses to zero there — still strictly
  // better than the unenforced overflow, never worse than the child's timer.
  const outerTimeoutMs = Math.min(readHookSyncTimeoutMs(options.env || process.env) + 60_000, maxHookSyncTimeoutMs)
  const result = spawn(
    options.nodePath || process.execPath,
    [scriptPath, '--mode', 'sync', '--source', source, '--hook'],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: childOutputMaxBuffer,
      timeout: outerTimeoutMs,
      // SIGKILL so a child that traps its termination signal still dies at the
      // boundary; the bound is only real if it cannot be ignored.
      killSignal: 'SIGKILL',
      env: {
        ...(options.env || process.env),
        TOKENBOARD_COORDINATOR_LOCK_HELD: '1',
        TOKENBOARD_COORDINATOR_LOCK_TOKEN: options.lockToken
      }
    }
  )
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    const failure = formatSyncFailure(result)
    const error = new Error(failure.message)
    if (failure.diagnostics) error.diagnostics = failure.diagnostics
    // 75 is the collector's internal "retry me later" (collector-run.lock held by a long scan).
    // A hook never retries inline, so the sync wrapper turns it into a plain failure; without this
    // marker the coordinator had no way to tell it from a broken provider and scheduled nothing,
    // leaving the source queued until some later trigger happened to cover it.
    if (result.status === transientSyncExitCode) {
      error.exitCode = transientSyncExitCode
      error.transient = true
    }
    throw error
  }
  const timings = parseSyncTimings(result.stdout)
  return timings ? { source, exitCode: 0, timings } : { source, exitCode: 0 }
}

// The collector prints per-phase durations next to its upload result. They are
// the only attribution a hook run gets — it writes no logs of its own — so the
// coordinator forwards them into the run record. A child that printed anything
// unexpected still counts as a successful sync; timings are additive, never
// load-bearing.
const syncTimingKeyPattern = /^[A-Za-z][A-Za-z0-9]{0,31}$/
const maxSyncTimingPhases = 16

export function parseSyncTimings(stdout) {
  if (typeof stdout !== 'string' || stdout.length === 0) return undefined
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const raw = parsed.timings
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const timings = {}
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
    if (!syncTimingKeyPattern.test(name)) continue
    timings[name] = Math.round(value)
  }
  const names = Object.keys(timings)
  if (names.length === 0) return undefined
  return Object.fromEntries(names.slice(0, maxSyncTimingPhases).map((name) => [name, timings[name]]))
}

export function scheduleTrailingNotify(trigger, delayMs, options = {}) {
  const runtime = trailingRuntime(options)
  const lockPath = join(runtime.stateDir, 'trailing.lock')
  const lock = acquireTrailingLock(lockPath, runtime)
  if (lock.ownedByCurrentProcess) return true
  if (!lock.acquired) return true

  const spawnProcess = options.spawnDetached || spawn
  const nodePath = options.nodePath || process.execPath
  const scriptPath = options.notifyScriptPath || fileURLToPath(import.meta.url)
  try {
    const child = spawnProcess(nodePath, [scriptPath, '--source', trigger.source], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...runtime.env,
        TOKENBOARD_CONFIG_DIR: runtime.configDir,
        TOKENBOARD_STATE_DIR: runtime.stateDir,
        TOKENBOARD_NOTIFY_TRAILING_DELAY_MS: String(delayMs),
        TOKENBOARD_NOTIFY_TRAILING_LOCK_PATH: lockPath,
        TOKENBOARD_NOTIFY_TRAILING_LOCK_TOKEN: lock.ownerToken,
        // Carries the transient-retry attempt number into the worker the coordinator spawned, so
        // the out-of-process retry chain has a length instead of pacing forever.
        ...(Number.isSafeInteger(trigger.transientAttempts) && trigger.transientAttempts > 0
          ? { TOKENBOARD_NOTIFY_TRANSIENT_ATTEMPTS: String(trigger.transientAttempts) }
          : {}),
        TOKENBOARD_NOTIFY_DISPATCH_LOCK_PATH: '',
        TOKENBOARD_NOTIFY_DISPATCH_LOCK_TOKEN: '',
        TOKENBOARD_NOTIFY_DISPATCH_WORKER_PATH: ''
      }
    })
    attachTrailingSpawnErrorHandler(child, lockPath, lock.ownerToken, runtime, options)
    if (!Number.isSafeInteger(child.pid) || child.pid <= 0) {
      throw new Error('TokenBoard trailing notifier did not provide a valid process id')
    }
    const childStartedAt = new Date(runtime.now()).toISOString()
    publishTrailingLock(
      lockPath,
      {
        pid: child.pid,
        startedAt: childStartedAt,
        token: lock.ownerToken,
        identityProbeStartedAt: childStartedAt,
        processStartIdentity: processStartIdentityForPid(child.pid, runtime)
      },
      runtime
    )
    child.unref?.()
    return true
  } catch (error) {
    try {
      releaseTrailingLock(lockPath, runtime)
    } catch (cleanupError) {
      throw new Error(`${errorMessage(error)}; trailing lock cleanup failed: ${errorMessage(cleanupError)}`)
    }
    throw error
  }
}

function attachTrailingSpawnErrorHandler(child, lockPath, ownerToken, runtime, options) {
  if (typeof child?.once !== 'function' && typeof child?.on !== 'function') return

  let spawned = false
  let handled = false
  const handleError = (error) => {
    if (spawned || handled) return
    handled = true
    let cleanupError
    try {
      const childPid = Number.isSafeInteger(child.pid) && child.pid > 0 ? child.pid : runtime.process.pid
      releaseTrailingLock(lockPath, {
        ...runtime,
        process: { ...runtime.process, pid: childPid },
        ownerToken
      })
    } catch (error) {
      cleanupError = error
    }

    const reportError = typeof options.error === 'function' ? options.error : console.error
    try {
      reportError(
        `TokenBoard trailing notifier spawn failed: ${errorMessage(error)}` +
          (cleanupError ? `; trailing lock cleanup failed: ${errorMessage(cleanupError)}` : '')
      )
    } catch {}
  }

  if (typeof child.on === 'function') {
    child.on('spawn', () => {
      spawned = true
    })
    child.on('error', handleError)
    return
  }
  child.once('spawn', () => {
    spawned = true
  })
  const listenForError = () => {
    child.once('error', (error) => {
      handleError(error)
      listenForError()
    })
  }
  listenForError()
}

function readSource(value) {
  if (value === 'codex' || value === 'claude-code') {
    return value
  }
  throw new Error('Usage: notify.mjs --source codex|claude-code')
}

export async function runNotifyCli(options = {}) {
  const env = options.env || process.env
  const trailingLockPath = env.TOKENBOARD_NOTIFY_TRAILING_LOCK_PATH || ''
  const dispatchLockPath = env.TOKENBOARD_NOTIFY_DISPATCH_LOCK_PATH || ''
  const dispatchLockToken = env.TOKENBOARD_NOTIFY_DISPATCH_LOCK_TOKEN || ''
  const dispatchWorkerPath = env.TOKENBOARD_NOTIFY_DISPATCH_WORKER_PATH || ''
  const readCurrentConfig = options.readConfig || readConfig
  const readConfigDirectory = options.configDir || configDir
  const notify = options.runNotify || runNotify
  const wait = options.waitTrailingDelay || waitTrailingDelay
  const reportError = options.error || console.error
  // The hook handler spawns this process detached with stdio ignored, so a
  // fatal error — a broken config, an unreadable state directory — went to a
  // stream nobody reads and the hook simply stopped dispatching. Mirror the
  // fatal diagnostics into the state directory; status.mjs reports the tail.
  const stateDir = env.TOKENBOARD_STATE_DIR || readConfigDirectory()
  const workerErrorLogPath = join(stateDir, notifyWorkerErrorLogName)
  const reportFatalError =
    options.reportFatalError ||
    ((message) => {
      reportError(message)
      recordNotifyWorkerError(workerErrorLogPath, message)
    })
  const runtime = options.trailingRuntime || trailingRuntime({ env })
  const claimDispatch = options.claimDispatchLock || claimDispatchLock
  const releaseDispatch = options.releaseDispatchLock || releaseDispatchLock
  let dispatchClaimed = false
  let exitCode = 0
  try {
    dispatchClaimed = claimDispatch(dispatchLockPath, dispatchLockToken, { workerPath: dispatchWorkerPath })
    if (dispatchClaimed) {
      const config = readCurrentConfig()
      const configuredDir = readConfigDirectory()
      let delayMs = trailingDelayMsFromEnvironment(env)
      // The attempt number has to advance across this process's own continuations, not only
      // across spawned workers. The loop below re-runs the coordinator in-process with the same
      // `env`, so a worker that inherited attempt 1 kept computing 2 on every round and the cap
      // in coordinator.mjs never bit. Tracked here and handed in per round.
      let transientAttempts = readTransientAttempts(env)
      // The source the next round runs as. A round the coverage gate trimmed down reports
      // which sources are still open; continuing under the original `--source` would merge
      // the covered trigger back in and scan it after all.
      let continuationFlags
      while (true) {
        await wait(delayMs)
        const result = notify({
          configDir: configuredDir,
          stateDir,
          env,
          configCooldownMs: config.notifyCooldownMs,
          configFailureBackoffMs: config.notifyFailureBackoffMs,
          configScheduleTimes: config.scheduleTimes,
          trailingProcess: Boolean(trailingLockPath) || delayMs > 0,
          transientAttempts,
          resourcePressure: options.resourcePressure,
          version: config.updatedAt || config.createdAt || 'unknown',
          ...(continuationFlags ? { flags: continuationFlags } : {})
        })
        if (result.error) {
          if (!result.trailingScheduled) throw new Error(result.error)
          reportError(`TokenBoard hook sync retry scheduled after error: ${result.error}`)
        }
        if (Number.isSafeInteger(result.transientAttempt) && result.transientAttempt > transientAttempts) {
          transientAttempts = result.transientAttempt
        }
        const nextDelayMs = trailingContinuationDelay(result, trailingLockPath, runtime)
        if (nextDelayMs === null) break
        if (Array.isArray(result.trailingSources) && result.trailingSources.length > 0) {
          continuationFlags = { source: result.trailingSources[0] }
        }
        delayMs = nextDelayMs
      }
    }
  } catch (error) {
    reportFatalError(errorMessage(error))
    exitCode = 1
  } finally {
    try {
      releaseTrailingLock(trailingLockPath, runtime)
    } catch (cleanupError) {
      reportFatalError(`TokenBoard trailing lock cleanup failed: ${errorMessage(cleanupError)}`)
      exitCode = 1
    }
    if (dispatchClaimed) {
      try {
        releaseDispatch(dispatchLockPath, dispatchLockToken, { workerPath: dispatchWorkerPath })
      } catch (cleanupError) {
        reportFatalError(`TokenBoard dispatch lock cleanup failed: ${errorMessage(cleanupError)}`)
        exitCode = 1
      }
    }
  }
  return exitCode
}

// notifyWorkerErrorLogName is where a detached notify worker's fatal
// diagnostics land. It is separate from the generated hook handler's
// notify-handler-errors.log: that file is written by the handler itself, this
// one by the worker it spawned.
export const notifyWorkerErrorLogName = 'notify-worker-errors.log'
const notifyWorkerErrorLogMaxBytes = 64 * 1024

// The bound is a byte budget, but `String.prototype.slice` counts UTF-16 code units: with
// multi-byte text a `slice(-65536)` keeps up to three times the cap in bytes, and the file
// then grows from there instead of converging. Cut on a byte offset and step back to a
// character boundary so the retained text is still valid UTF-8 and still parses line by line.
function trimLogToByteBudget(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let start = buf.length - maxBytes
  // UTF-8 continuation bytes are 0b10xxxxxx; skipping them lands on the first byte of a
  // character, so nothing is split. Bounded by at most three steps per trim.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1
  return buf.subarray(start).toString('utf8')
}

// recordNotifyWorkerError appends one already-redacted fatal message, bounded
// so a repeating failure cannot grow the file without limit. Diagnostics must
// never fail the run: the exit code already reports the failure, and a
// logging error would replace the real message with an unrelated one.
//
// The append is a single `appendFileSync`, deliberately. An earlier version
// rewrote the whole file (truncate-then-write), which could hand `status.mjs` an
// empty file mid-write; replacing that with temp-file-plus-rename fixed the
// reader but broke concurrent appenders instead — a second worker's entry was
// silently dropped whenever it landed between the first worker's read and its
// rename (reproduced: `["initial","worker-A"]`, worker-B gone). One `O_APPEND`
// write is atomic for the common case and appends rather than replaces, so two
// workers both land.
//
// The trim is the one remaining read-modify-write, and it can still lose a
// concurrent entry that lands between its read and its write. That is accepted
// rather than papered over: it only runs once the file is already over 64 KiB,
// which takes hundreds of failures, and the file exists to show the *recent*
// diagnostics (`readNotifyWorkerErrors` reports the last five). Trimming by
// rotation would avoid the window but would leave a second file for the reader
// and for anyone looking at the state directory.
export function recordNotifyWorkerError(
  logPath,
  message,
  { appendFile = appendFileSync, writeFile = writeFileSync, readFile = readFileSync, stat = statSync } = {}
) {
  try {
    if (typeof logPath !== 'string' || !logPath) return
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
    // The same redaction every other output path uses: a config or endpoint
    // error can echo `tb_upload_…` or `https://user:token@host/…`, and a file
    // system error carries the absolute path, whose home-directory account name
    // is not the reader's to see — this file outlives the process and is read
    // back by status and pasted into issues.
    const entry = `${JSON.stringify({ message: redactLocalPaths(String(message)), at: new Date().toISOString() })}\n`

    // Trim only when the file has actually outgrown the bound. The check is a stat
    // rather than a read so the common path stays one append and holds no stale
    // snapshot that a concurrent append could be lost against.
    let size = 0
    try {
      size = stat(logPath).size
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (size + Buffer.byteLength(entry) > notifyWorkerErrorLogMaxBytes) {
      let existing = ''
      try {
        existing = readFile(logPath, 'utf8')
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      const combined = `${existing}${entry}`
      writeFile(logPath, trimLogToByteBudget(combined, notifyWorkerErrorLogMaxBytes), { encoding: 'utf8', mode: 0o600 })
      return
    }
    appendFile(logPath, entry, { encoding: 'utf8', mode: 0o600 })
  } catch {
    // A state directory that cannot be written is exactly the failure being
    // reported; the stderr line above already carries it.
  }
}

// readNotifyWorkerErrors returns the recent fatal diagnostics for status.mjs.
// Only the message and timestamp are exposed; the path itself is not.
export function readNotifyWorkerErrors(stateDir, { readFile = (path) => readFileSync(path, 'utf8') } = {}) {
  try {
    const raw = readFile(join(stateDir, notifyWorkerErrorLogName))
    const entries = []
    for (const line of raw.split('\n')) {
      if (!line.trim().startsWith('{')) continue
      try {
        const parsed = JSON.parse(line)
        if (typeof parsed?.message === 'string') {
          entries.push({ message: parsed.message, at: typeof parsed.at === 'string' ? parsed.at : null })
        }
      } catch {
        // A torn line from an interrupted append is not an entry.
      }
    }
    return entries.slice(-5)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

// Cooldown precedence: explicit (test injection) > env (hook hosts cannot set it reliably)
// > config.json `notifyCooldownMs` (what an operator can actually set) > default. All three
// configured layers share the same format and range validation.
export function readNotifyCooldownMs(explicitValue, env = process.env, configValue) {
  if (explicitValue !== undefined) {
    if (!Number.isSafeInteger(explicitValue) || explicitValue < 0) {
      throw new Error('TokenBoard notify cooldown must be a nonnegative integer')
    }
    return explicitValue
  }

  const configuredValue = env.TOKENBOARD_NOTIFY_COOLDOWN_MS
  if (configuredValue !== undefined && configuredValue !== '') {
    return parseCooldownMs(configuredValue, 'TOKENBOARD_NOTIFY_COOLDOWN_MS must be')
  }
  if (configValue !== undefined && configValue !== '') {
    return parseCooldownMs(configValue, 'config notifyCooldownMs must be')
  }
  return defaultNotifyCooldownMs
}

// After a hook run fails for a reason a rerun would repeat, the next trigger waits this long
// instead of starting another full scan that fails the same way. Same precedence as the
// cooldown, including its empty-string rule: a shell that exports `TOKENBOARD_NOTIFY_...=` with
// nothing after it means "unset", not "zero", or it would silently override a config file that
// disabled the backoff. An explicit 0 is legal here: it restores the pre-backoff behaviour.
export function readNotifyFailureBackoffMs(explicitValue, env = process.env, configValue) {
  if (explicitValue !== undefined) {
    if (!Number.isSafeInteger(explicitValue) || explicitValue < 0) {
      throw new Error('TokenBoard notify failure backoff must be a nonnegative integer')
    }
    return explicitValue
  }
  const configuredValue = env.TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS
  const raw = configuredValue !== undefined && configuredValue !== '' ? configuredValue : configValue
  if (raw === undefined || raw === null || raw === '') return defaultNotifyFailureBackoffMs
  const text = String(raw)
  if (text === '0') return 0
  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error('TokenBoard notify failure backoff must be an integer number of milliseconds, or 0')
  }
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < minNotifyCooldownMs || value > maxNotifyCooldownMs) {
    throw new Error(
      `TokenBoard notify failure backoff must be 0 or between ${minNotifyCooldownMs} and ${maxNotifyCooldownMs} milliseconds`
    )
  }
  return value
}

// The set of scheduled sync times the coordinator should avoid. Precedence
// mirrors the cooldown: explicit (test injection) > env > config.json
// `scheduleTimes` (what `setup.mjs --schedule-times` writes) > none. An absent
// schedule disables the window entirely rather than guessing a default, so a
// machine with no schedule never has hook runs suppressed.
export function readNotifyScheduleWindow(
  explicitTimes,
  env = process.env,
  configValue,
  windowMs = defaultScheduleWindowMs
) {
  // An exported-but-empty variable means "unset" here too: treating it as a
  // value would let a stray `TOKENBOARD_SCHEDULE_TIMES=` silently disable the
  // window and let hook runs re-scan right around the scheduled sync.
  const envTimes = env.TOKENBOARD_SCHEDULE_TIMES
  const raw = explicitTimes ?? (envTimes !== undefined && envTimes !== '' ? envTimes : configValue)
  if (raw === undefined || raw === null || raw === '') return undefined
  const times = Array.isArray(raw) ? raw : parseScheduleTimes(raw)
  if (times.length === 0) return undefined
  return { times, windowMs }
}

function parseCooldownMs(value, errorPrefix) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${errorPrefix} an integer number of milliseconds`)
    }
  } else {
    if (!/^[1-9][0-9]*$/.test(value)) {
      throw new Error(`${errorPrefix} an integer number of milliseconds`)
    }
  }
  const cooldownMs = Number(value)
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < minNotifyCooldownMs || cooldownMs > maxNotifyCooldownMs) {
    throw new Error(`${errorPrefix} between ${minNotifyCooldownMs} and ${maxNotifyCooldownMs} milliseconds`)
  }
  return cooldownMs
}

// Default upper bound on one sleep inside a trailing wait. Long enough that a normal delay
// still costs a single syscall-bounded timer, short enough that a wall-clock step or a host
// that slept is noticed within a minute rather than never.
const defaultTrailingWaitSliceMs = 60_000

/**
 * Waits `delayMs` against a wall-clock deadline, in slices of at most `maxSliceMs`.
 *
 * A single `setTimeout(delayMs)` holds no absolute deadline: its clock is suspended while the
 * host sleeps and is not re-anchored on wake or on a wall-clock step. A worker that scheduled
 * a two-hour trailing delay then sat for 34 minutes past its wake time on an idle event loop
 * (0.23s CPU) — the timer simply had not fired. Slicing bounds each sleep's exposure and
 * re-reads the clock between slices, so elapsed real time decides when the wait ends.
 */
export async function waitTrailingDelay(
  delayMs = trailingDelayMsFromEnvironment(),
  {
    now = Date.now,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    maxSliceMs = defaultTrailingWaitSliceMs
  } = {}
) {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return
  const sliceMs = Number.isFinite(maxSliceMs) && maxSliceMs > 0 ? maxSliceMs : defaultTrailingWaitSliceMs
  const deadline = now() + delayMs
  for (;;) {
    const remaining = deadline - now()
    if (remaining <= 0) return
    await sleep(Math.min(remaining, sliceMs))
  }
}

function hasTrailingDelay(env = process.env) {
  const delayMs = trailingDelayMsFromEnvironment(env)
  return Number.isFinite(delayMs) && delayMs > 0
}

function trailingDelayMsFromEnvironment(env = process.env) {
  return Number.parseInt(env.TOKENBOARD_NOTIFY_TRAILING_DELAY_MS || '', 10)
}

// How many transient retries this worker is: 0 for a hook-triggered run, N for a worker the
// coordinator spawned to retry a busy collector lock. An unparsable value reads as 0, which is
// the permissive direction (one more retry) rather than silently stopping the chain.
function readTransientAttempts(env = process.env) {
  const value = Number.parseInt(env.TOKENBOARD_NOTIFY_TRANSIENT_ATTEMPTS || '', 10)
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

function trailingContinuationDelay(result, lockPath, runtime = trailingRuntime({})) {
  if (!lockPath || !result.trailingScheduled || !isTrailingLockOwnedByCurrentProcess(lockPath, runtime)) {
    return null
  }
  const delayMs = Number(result.trailingDelayMs)
  return Number.isFinite(delayMs) && delayMs > 0 ? delayMs : null
}

// Expected diagnostics that a provider prints on every run (pricing fallbacks, bounded-scan
// skips). They are noise around the real failure; the terminal line is the first stderr
// line that does not start with one of these.
// Broad `^Skipping ` would also swallow real warnings (the Codex subagent-usage correction
// lines report usage that silently fell out of the sync), so only the known per-source
// unavailability skips count as noise. The pricing prefix must cover both of the collector's
// spellings: the fallback paths print `TokenBoard model pricing: ...` (colon) and the
// unpriced-model summary prints `TokenBoard model pricing unavailable ...` (space).
//
// Every diagnostic sync.mjs emits before the collector is a caught warning, and all of them run
// ahead of the output that actually failed the run. Without these entries the first warning takes
// the terminal slot: on 2026-11-18 a vanished session file was reported to the operator as
// "client version not recorded". Listing them by kind, not by message, keeps the rule honest —
// a collector error that happens to start with "TokenBoard " still wins the slot.
const expectedDiagnosticPrefixes = [
  // Entry-point advisories print before the collector starts, so they would take the
  // terminal slot from the error that actually failed the run. The Node-floor warning is
  // the common case: a machine pinned below the supported range sees it on every run.
  /^TokenBoard: warning: /,
  /^TokenBoard model pricing[: ]/,
  /^TokenBoard client version (?:not recorded: |\d)/,
  /^TokenBoard (?:self-update|binary recovery) skipped: /,
  // The lookup cache is an optimisation: failing to write or evict it never fails the update,
  // and the line must not displace a real failure in the terminal slot.
  /^TokenBoard release check could not be (?:recorded|discarded) \(/,
  // The upload deferral bookkeeping prints before the upload error it describes. The hint line
  // and the record/clear failures are diagnostics; the terminal slot belongs to the upload
  // failure itself.
  /^TokenBoard upload: server asked for a retry no earlier than /,
  /^TokenBoard upload deferral could not be (?:recorded|cleared): /,
  // A per-run cloner notice, not a failure: the Codex scope still copies the file it needs.
  // On 2026-11-24 it took the terminal slot and reported a run that had actually failed with a
  // TLS handshake timeout as "copy-on-write clone is unavailable".
  /^Codex copy-on-write clone is unavailable/,
  /^Skipped \d+ /,
  /^Skipping (unavailable )?\S+ source: /
]

function splitChildOutput(result) {
  const raw = Array.isArray(result.stderr) ? result.stderr.join('') : String(result.stderr || '')
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

function formatSyncFailure(result) {
  const exitCode = result.status ?? 1
  // The child's stderr is echoed into the terminal (and may be pasted into a chat or a log),
  // so it must go through the same redaction every other output path uses. A provider or
  // `ccusage` error can echo `tb_upload_…` or `https://user:token@host/…`; without this the
  // secret lands in the scrollback intact.
  const lines = splitChildOutput(result).map((line) => redactUrlCredentials(line))
  const isNoise = (line) => expectedDiagnosticPrefixes.some((prefix) => prefix.test(line))
  const terminal = lines.find((line) => !isNoise(line))
  // Everything that is not the terminal line still belongs in the run log — including
  // substantive non-noise warnings that merely lost the first-line slot.
  const diagnostics = lines
    .filter((line) => line !== terminal)
    .join('\n')
    .slice(0, 8192)
  return {
    message: terminal
      ? `TokenBoard hook sync failed with exit code ${exitCode}: ${terminal}`
      : `TokenBoard hook sync failed with exit code ${exitCode}`,
    diagnostics
  }
}

function normalizeChildOutput(value) {
  const text = Array.isArray(value) ? value.join('') : String(value || '')
  return text.trim().replace(/\s+/g, ' ')
}

function trailingRuntime(options = {}) {
  const env = options.env || process.env
  const stateDir = options.stateDir || env.TOKENBOARD_STATE_DIR || configDir()
  const hasCustomFileOps = Boolean(
    options.readFile || options.writeFile || options.unlink || options.rename || options.link
  )
  const processValue = options.process || process
  return {
    env,
    configDir: options.configDir || env.TOKENBOARD_CONFIG_DIR || stateDir,
    stateDir,
    now: options.now || Date.now,
    nodeVersion: options.nodeVersion || process.versions.node,
    platform: options.platform || process.platform,
    process: processValue,
    readFile: options.readFile || ((path) => readFileSync(path, 'utf8')),
    runTasklist: options.runTasklist,
    processStartIdentity: options.processStartIdentity || env.TOKENBOARD_NOTIFY_TRAILING_PROCESS_START_IDENTITY,
    readProcessStartIdentity: options.readProcessStartIdentity,
    runProcessIdentity: options.runProcessIdentity,
    ownerToken: options.ownerToken || env.TOKENBOARD_NOTIFY_TRAILING_LOCK_TOKEN,
    isTrailingContinuation: Boolean(env.TOKENBOARD_NOTIFY_TRAILING_LOCK_PATH),
    isRealProcess: processValue === process,
    writeFile: options.writeFile || writeFileSync,
    rename: options.rename || (hasCustomFileOps ? undefined : renameSync),
    link: options.link || (hasCustomFileOps ? undefined : linkSync),
    unlink: options.unlink || unlinkSync,
    // Same wiring as coordinator.mjs: the creation-window fence needs the
    // lock's mtime, and a test double that replaced the file operations must
    // opt in explicitly rather than have the real statSync consult the disk.
    stat: options.stat || (hasCustomFileOps ? undefined : statSync)
  }
}

function acquireTrailingLock(lockPath, runtime) {
  for (let attempt = 0; attempt < maxTrailingLockAcquireAttempts; attempt += 1) {
    const ownerToken = runtime.ownerToken || randomBytes(16).toString('hex')
    runtime.ownerToken = ownerToken
    const startedAt = new Date(runtime.now()).toISOString()
    try {
      // Mode is pinned: the lock carries the owner token, and the hook path
      // runs from an interactive shell whose umask is normally 022.
      runtime.writeFile(
        lockPath,
        JSON.stringify({
          pid: runtime.process.pid,
          startedAt,
          token: ownerToken
        }),
        { flag: 'wx', mode: 0o600 }
      )
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const record = readTrailingLockRecord(lockPath, runtime)
      if (!record) continue
      if (isTrailingLockOwnedByCurrentProcess(record, runtime)) {
        return { acquired: false, ownedByCurrentProcess: true }
      }
      if (!isTrailingLockStale(lockPath, record, runtime)) return { acquired: false }
      if (!releaseTrailingLock(lockPath, runtime, { force: true, record })) {
        const current = readTrailingLockRecord(lockPath, runtime)
        if (!current || isTrailingLockStale(lockPath, current, runtime)) continue
        return { acquired: false }
      }
      continue
    }

    const processStartIdentity =
      typeof runtime.rename === 'function' ? currentProcessStartIdentityForRuntime(runtime) : undefined
    if (processStartIdentity) {
      publishTrailingLock(
        lockPath,
        {
          pid: runtime.process.pid,
          startedAt,
          token: ownerToken,
          processStartIdentity: { status: 'known', value: processStartIdentity }
        },
        runtime
      )
    }
    return { acquired: true, ownerToken }
  }

  throw new Error('TokenBoard trailing lock could not be acquired after replacing stale lock')
}

function publishTrailingLock(lockPath, record, runtime) {
  if (typeof runtime.rename !== 'function') {
    throw new Error('TokenBoard trailing lock publication requires atomic rename')
  }

  const tempPath = trailingPublishPath(lockPath, runtime)
  try {
    // Rename is unconditional; the quarantine paths in coordinator-lock.mjs
    // and credentials-lock.mjs all verify the record they are touching is
    // still theirs before removing or replacing it. Publication is the same
    // hazard: a contender that reclaimed this lock while our identity probe
    // ran must not be renamed over.
    //
    // This is a read-back, NOT a compare-and-swap. SQLite-style CAS or an
    // inode check would need a quarantine-rename of our own per publish and
    // that reopens the create-gap this wave just fenced, so the residual
    // windows stay — both directions:
    // - missed takeover: if a contender reclaims and recreates the lock
    //   AFTER this read-back but before runtime.rename below, the rename
    //   still overwrites them.
    // - false refusal (inferred, not reproduced): a reclaimer's quarantine
    //   cycle makes lockPath momentarily absent — removeTrailingLockRecord
    //   renames lockPath away and restores it when the raw it reads back no
    //   longer matches what it verified (its raw-mismatch restore branch). A read-back landing in
    //   that gap sees no record and refuses our OWN publish even though the
    //   lock returns to ours right after; at the child-pid call site the
    //   spawn already happened, so the published identity never lands and
    //   the record keeps the (soon-exiting) parent pid. Second landing of
    //   that same ordering: if the reclaimer's restore completes BEFORE the
    //   catch-path releaseTrailingLock, the release reads our own restored
    //   record and deletes it successfully — the spawned child then runs
    //   with NO trailing record and a later event may dispatch a second
    //   worker. That case points the DOUBLE-dispatch direction (the one
    //   these fences exist to prevent), not the fail-open one; it stays
    //   bounded only downstream, by sync.lock / collector-run.lock
    //   serializing real worker runs.
    // Bounded, but asymmetrically: the false refusal degrades to
    // re-acquisition on the next event (fewer dispatches), while the
    // record-deleted-after-spawn case is covered by downstream locks plus the
    // token-checked release (an absent or replaced record is left alone).
    const current = readTrailingLockRecord(lockPath, runtime)
    if (!current || current.token !== record.token) {
      throw new Error('TokenBoard trailing lock publication refused: the lock is no longer ours')
    }
    runtime.writeFile(
      tempPath,
      JSON.stringify({
        pid: record.pid,
        startedAt: record.startedAt,
        ...(record.token ? { token: record.token } : {}),
        ...(record.identityProbeStartedAt ? { identityProbeStartedAt: record.identityProbeStartedAt } : {}),
        ...(record.processStartIdentity?.status === 'known'
          ? { processStartIdentity: record.processStartIdentity.value }
          : {})
      }),
      { flag: 'wx', mode: 0o600 }
    )
    runtime.rename(tempPath, lockPath)
  } catch (error) {
    try {
      runtime.unlink(tempPath)
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        throw new Error(`${errorMessage(error)}; trailing lock publish cleanup failed: ${errorMessage(cleanupError)}`)
      }
    }
    throw error
  }
}

function isTrailingLockOwnedByCurrentProcess(lockPathOrRecord, runtime) {
  const record =
    typeof lockPathOrRecord === 'string' ? readTrailingLockRecord(lockPathOrRecord, runtime) : lockPathOrRecord
  if (!record || record.pid !== runtime.process.pid) return false
  if (record.token) {
    return typeof runtime.ownerToken === 'string' && runtime.ownerToken === record.token
  }
  if (runtime.isTrailingContinuation && !record.processStartIdentity) return true
  if (!record.processStartIdentity) return false
  const identity = processStartIdentityForPid(record.pid, runtime)
  return identity.status === 'known' && identity.value === record.processStartIdentity
}

function releaseTrailingLock(lockPath, runtime, options = {}) {
  if (!lockPath) return false
  const record = options.record || readTrailingLockRecord(lockPath, runtime)
  if (!record) return false
  if (!options.force && !isTrailingLockOwnedByCurrentProcess(record, runtime)) return false
  return removeTrailingLockRecord(lockPath, record.raw, runtime)
}

function isTrailingLockStale(lockPath, record, runtime) {
  const pid = record?.pid ?? null
  if (pid === null) {
    // An empty or half-written record is not proof of a dead holder:
    // acquireTrailingLock creates the file with wx and only then has its
    // payload on disk, so a concurrent reader can land inside that window.
    // Reclaiming there lets two trailing workers start side by side — the
    // same invariant coordinator-lock.mjs fences with its 30s creation
    // window (and Go with lockStaleWindow), so the trailing lock reuses
    // exactly that. Past the window the record is confirmed abandoned and
    // still reclaimed: a dead holder must not pin the lock forever.
    return !isWithinCreationWindow(lockPath, runtime)
  }
  if (pid === runtime.process.pid && record.token) {
    return record.token !== runtime.ownerToken
  }
  if (pid === runtime.process.pid && !record.token && !record.processStartIdentity) {
    return !runtime.isTrailingContinuation
  }
  if (record?.processStartIdentity) {
    const identity = processStartIdentityForPid(pid, runtime)
    if (identity.status === 'known') return identity.value !== record.processStartIdentity
    if (identity.status === 'dead') return true
    return false
  }
  if (pid === runtime.process.pid) return false
  return (
    probeProcessLiveness(pid, {
      platform: runtime.platform,
      nodeVersion: runtime.nodeVersion,
      kill: runtime.process.kill?.bind(runtime.process),
      runTasklist: runtime.runTasklist
    }) === 'dead'
  )
}

function currentProcessStartIdentityForRuntime(runtime) {
  if (typeof runtime.processStartIdentity === 'string' && runtime.processStartIdentity) {
    return runtime.processStartIdentity
  }
  if (!runtime.isRealProcess) return undefined
  const identity = currentProcessStartIdentity({
    pid: runtime.process.pid,
    platform: runtime.platform,
    nodeVersion: runtime.nodeVersion,
    readProcessStartIdentity: runtime.readProcessStartIdentity,
    runProcessIdentity: runtime.runProcessIdentity,
    readFile: runtime.readFile,
    kill: runtime.process.kill?.bind(runtime.process)
  })
  if (identity) runtime.processStartIdentity = identity
  return identity
}

function processStartIdentityForPid(pid, runtime) {
  if (pid === runtime.process.pid && typeof runtime.processStartIdentity === 'string' && runtime.processStartIdentity) {
    return { status: 'known', value: runtime.processStartIdentity }
  }
  if (
    !runtime.isRealProcess &&
    pid !== runtime.process.pid &&
    !runtime.readProcessStartIdentity &&
    !runtime.runProcessIdentity
  ) {
    return { status: 'unknown' }
  }
  return probeProcessStartIdentity(pid, {
    platform: runtime.platform,
    nodeVersion: runtime.nodeVersion,
    readProcessStartIdentity: runtime.readProcessStartIdentity,
    runProcessIdentity: runtime.runProcessIdentity,
    readFile: runtime.readFile,
    kill: runtime.process.kill?.bind(runtime.process)
  })
}

function removeTrailingLockRecord(lockPath, expectedRaw, runtime) {
  if (typeof runtime.rename !== 'function' || typeof runtime.link !== 'function') {
    throw new Error('TokenBoard trailing lock cleanup requires atomic rename and link operations')
  }

  const quarantinePath = trailingQuarantinePath(lockPath, runtime)
  try {
    runtime.rename(lockPath, quarantinePath)
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }

  let quarantined
  try {
    quarantined = readTrailingLockRecord(quarantinePath, runtime)
  } catch (error) {
    restoreTrailingLockRecord(lockPath, quarantinePath, runtime)
    throw error
  }
  if (!quarantined || quarantined.raw !== expectedRaw) {
    restoreTrailingLockRecord(lockPath, quarantinePath, runtime)
    return false
  }
  try {
    runtime.unlink(quarantinePath)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    restoreTrailingLockRecord(lockPath, quarantinePath, runtime)
    throw error
  }
}

function restoreTrailingLockRecord(lockPath, quarantinePath, runtime) {
  try {
    runtime.link(quarantinePath, lockPath)
  } catch (error) {
    if (error.code !== 'EEXIST' && error.code !== 'ENOENT') throw error
  }
  try {
    runtime.unlink(quarantinePath)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function readTrailingLockRecord(lockPath, runtime) {
  try {
    const raw = runtime.readFile(lockPath)
    return { raw, ...parseTrailingLockRecord(raw) }
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function parseTrailingLockRecord(raw) {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object')
      return { pid: null, token: null, identityProbeStartedAt: null, processStartIdentity: null }
    return {
      pid: Number.isSafeInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null,
      token: typeof parsed.token === 'string' && parsed.token ? parsed.token : null,
      identityProbeStartedAt:
        typeof parsed.identityProbeStartedAt === 'string' && parsed.identityProbeStartedAt
          ? parsed.identityProbeStartedAt
          : null,
      processStartIdentity:
        typeof parsed.processStartIdentity === 'string' && parsed.processStartIdentity
          ? parsed.processStartIdentity
          : null
    }
  } catch (error) {
    if (error instanceof SyntaxError)
      return { pid: null, token: null, identityProbeStartedAt: null, processStartIdentity: null }
    throw error
  }
}

function trailingQuarantinePath(lockPath, runtime) {
  const now = typeof runtime.now === 'function' ? runtime.now() : Date.now()
  return `${lockPath}.release-${runtime.process.pid}-${now}-${Math.random().toString(36).slice(2)}`
}

function trailingPublishPath(lockPath, runtime) {
  const now = typeof runtime.now === 'function' ? runtime.now() : Date.now()
  return `${lockPath}.publish-${runtime.process.pid}-${now}-${Math.random().toString(36).slice(2)}`
}

export function claimDispatchLock(lockPath, token, options = {}) {
  if (!lockPath && !token) return true
  if (!lockPath || !token) return false
  const readFile = options.readFile || ((path) => readFileSync(path, 'utf8'))
  const writeFile = options.writeFile || writeFileSync
  const pid = options.pid || process.pid
  const now = options.now || Date.now
  const workerPath = dispatchWorkerPath(lockPath, options.workerPath)
  let lockOwned = false
  try {
    if (!hasDispatchLockToken(lockPath, token, readFile)) return false
    lockOwned = true
    const workerStartedAt = new Date(now()).toISOString()
    const worker = {
      token,
      pid,
      startedAt: workerStartedAt,
      identityProbeStartedAt: workerStartedAt,
      ...(typeof options.processStartIdentity === 'string' && options.processStartIdentity
        ? { processStartIdentity: options.processStartIdentity }
        : {})
    }
    writeFile(workerPath, JSON.stringify(worker), { encoding: 'utf8', mode: 0o600 })
    const processStartIdentity =
      typeof options.processStartIdentity === 'string' && options.processStartIdentity
        ? options.processStartIdentity
        : pid === process.pid
          ? currentProcessStartIdentity({
              pid,
              platform: options.platform,
              nodeVersion: options.nodeVersion,
              readProcessStartIdentity: options.readProcessStartIdentity,
              runProcessIdentity: options.runProcessIdentity,
              readFile,
              kill: (options.kill || process.kill).bind(process)
            })
          : undefined
    if (processStartIdentity) {
      const currentWorker = JSON.parse(readFile(workerPath))
      if (currentWorker && currentWorker.token === token && currentWorker.pid === pid) {
        writeFile(workerPath, JSON.stringify({ ...currentWorker, processStartIdentity }), {
          encoding: 'utf8',
          mode: 0o600
        })
      }
    }
    if (hasDispatchLockToken(lockPath, token, readFile)) return true
    removeDispatchWorker(workerPath, token, options)
    return false
  } catch (error) {
    if (!lockOwned) {
      if (error.code === 'ENOENT') return false
      throw error
    }
    let cleanupError
    try {
      releaseDispatchLock(lockPath, token, options)
    } catch (error) {
      cleanupError = error
    }
    if (cleanupError) {
      throw aggregateDispatchClaimErrors(error, cleanupError)
    }
    if (error.code === 'ENOENT') return false
    throw error
  }
}

function aggregateDispatchClaimErrors(primaryError, cleanupError) {
  const aggregate = new AggregateError(
    [primaryError, cleanupError],
    `${errorMessage(primaryError)}; dispatch lock cleanup failed: ${errorMessage(cleanupError)}`
  )
  if (primaryError?.code && primaryError.code !== 'ENOENT') {
    aggregate.code = primaryError.code
  } else if (cleanupError?.code && cleanupError.code !== 'ENOENT') {
    aggregate.code = cleanupError.code
  }
  return aggregate
}

export function releaseDispatchLock(lockPath, token, options = {}) {
  if (!lockPath || !token) return false
  const workerPath = dispatchWorkerPath(lockPath, options.workerPath)
  let released = false
  let lockError
  try {
    released = releaseOwnedDispatchFile(lockPath, token, options)
  } catch (error) {
    if (error.code !== 'ENOENT') lockError = error
  }

  let workerError
  try {
    removeDispatchWorker(workerPath, token, options)
  } catch (error) {
    if (error.code !== 'ENOENT') workerError = error
  }
  if (lockError && workerError) {
    throw new AggregateError(
      [lockError, workerError],
      `${errorMessage(lockError)}; dispatch worker cleanup failed: ${errorMessage(workerError)}`
    )
  }
  if (lockError) throw lockError
  if (workerError) throw workerError
  return released
}

function dispatchWorkerPath(lockPath, workerPath) {
  return workerPath || `${lockPath}.worker`
}

function hasDispatchLockToken(lockPath, token, readFile) {
  try {
    const current = JSON.parse(readFile(lockPath))
    return Boolean(current && current.token === token)
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

function removeDispatchWorker(workerPath, token, options) {
  return releaseOwnedDispatchFile(workerPath, token, options)
}

function releaseOwnedDispatchFile(path, token, options) {
  const readFile = options.readFile || ((filePath) => readFileSync(filePath, 'utf8'))
  const rename = options.rename || renameSync
  const link = options.link || linkSync
  const unlink = options.unlink || unlinkSync
  const quarantinePath = dispatchQuarantinePath(path)
  try {
    rename(path, quarantinePath)
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }

  let owned
  try {
    owned = hasDispatchLockToken(quarantinePath, token, readFile)
  } catch (error) {
    restoreDispatchFile(path, quarantinePath, { link, unlink })
    throw error
  }
  if (!owned) {
    restoreDispatchFile(path, quarantinePath, { link, unlink })
    return false
  }
  try {
    unlink(quarantinePath)
    return true
  } catch (error) {
    restoreDispatchFile(path, quarantinePath, { link, unlink })
    throw error
  }
}

function restoreDispatchFile(path, quarantinePath, { link, unlink }) {
  try {
    link(quarantinePath, path)
  } catch (error) {
    if (error.code !== 'EEXIST' && error.code !== 'ENOENT') throw error
  }
  try {
    unlink(quarantinePath)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function dispatchQuarantinePath(path) {
  return `${path}.release-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

if (isMainModule(import.meta.url)) {
  if (printHelpIfRequested(process.argv.slice(2), 'Usage: notify.mjs --source codex|claude-code')) {
    process.exitCode = 0
  } else {
    // The real CLI entry is the only place the resource guard is wired. It is injected here
    // rather than defaulted inside `runNotify` so in-process callers (tests, embedders) keep
    // the pre-guard behaviour instead of shelling out to probe the host machine.
    process.exitCode = await runNotifyCli({ resourcePressure: createResourcePressureProbe() })
  }
}
