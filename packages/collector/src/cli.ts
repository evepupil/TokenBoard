import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { usageSources, ccusageToolSources, type UsageSource, type UsageSnapshot } from '@tokenboard/usage-core'
import { errorMessage } from './error-message'
import { createPricingDiagnosticSink } from './pricing-diagnostics'
import { createPhaseTimings, timePhase, type PhaseTimings } from './phase-timings'
import { collectAntigravityCliUsage } from './providers/antigravity-cli'
import {
  collectAntigravityIdeUsage,
  collectAntigravityUsage,
  isAntigravityPartialUsageError
} from './providers/antigravity-gui'
import { isLanguageServerNotInstalled, isUnavailableLanguageServerError } from './providers/antigravity-gui-environment'
import { collectClaudeCodeUsage } from './providers/claude-code'
import { collectCodexUsage } from './providers/codex'
import { collectCcusageToolUsage } from './providers/ccusage-tools'
import { resolveCodexHomes as resolveConfiguredCodexHomes } from './providers/codex-homes'
import { collectDeepSeekHarnessUsage } from './providers/deepseek-harness'
import { collectGrokBuildUsage } from './providers/grok-build'
import { collectOpenCodeUsage } from './providers/opencode'
import { collectPiUsage } from './providers/pi'
import { readCodexHookAcknowledgement, resolveCodexHookCursorPlan } from './providers/codex-hook-profiles'
import { normalizeCodexSymlinkRoots } from './providers/codex-symlink-policy'
import { clearPendingUploadCursors, cursorSnapshotGroupKey, warmHookCursorHighWater } from './providers/session-cursor'
import { CursorLockTimeoutError, withCursorLock } from './providers/session-cursor-store'
import { isTransientNetworkError } from './transient-error'
import { assertSecureEndpoint } from './endpoint'
import { isUploadPaused, recordUploadFailure, recordUploadSuccess, summarize } from './upload-backoff'
import {
  readUploadBlocked,
  readUploadDelivered,
  readUploadRejected,
  readUploadRetryAfter,
  readUploadWithheld,
  uploadSnapshots,
  type BlockedUploadSnapshot,
  type RejectedUploadSnapshot,
  type WithheldUploadSnapshot
} from './upload'
import { clearUploadDeferral, recordUploadDeferral } from './upload-deferral'
import { assertValidTimeZone } from './timezone'
import { isAllDateFilter } from './iso-calendar-date'
import { effectiveSince, recordDeliveredWatermark, tokenFingerprint } from './delivered-watermark'

// Derived from the shared enum so a new source cannot exist in usage-core without the collector
// accepting it as a CLI source; a hand-maintained copy here drifted silently before.
const concreteCliSources = usageSources
const warmHookSources = ['claude-code', 'codex'] as const

type CliCommand = 'preview' | 'sync' | 'warm-hooks'
type ConcreteCliSource = (typeof usageSources)[number]
type CliSource = ConcreteCliSource | 'all'

type CliEnv = Partial<Record<string, string>>
type SourceFailure = {
  fatal: boolean
  source: ConcreteCliSource
  message: string
}

type CollectOptionalSourceOptions = {
  deferFailure?: boolean
  failFast?: boolean
  failOnNonUnavailable?: boolean
  ignoreLanguageServerUnavailable?: boolean
  ignoreUnavailable?: boolean
}

type CollectionContext = {
  timezone: string
  since: string
  until: string
  cursorScope?: string
  timings?: PhaseTimings
  deps: CliDeps
  env: CliEnv
}

type CliDeps = {
  stdout: (line: string) => void
  stderr: (line: string) => void
  collectClaudeCodeUsage: typeof collectClaudeCodeUsage
  collectCodexUsage: typeof collectCodexUsage
  collectAntigravityCliUsage?: typeof collectAntigravityCliUsage
  collectAntigravityUsage?: typeof collectAntigravityUsage
  collectAntigravityIdeUsage?: typeof collectAntigravityIdeUsage
  collectOpenCodeUsage?: typeof collectOpenCodeUsage
  collectPiUsage?: typeof collectPiUsage
  collectGrokBuildUsage?: typeof collectGrokBuildUsage
  collectDeepSeekHarnessUsage?: typeof collectDeepSeekHarnessUsage
  collectCcusageToolUsage?: typeof collectCcusageToolUsage
  uploadSnapshots: typeof uploadSnapshots
  clearPendingUploadCursors?: typeof clearPendingUploadCursors
  warmHookCursorHighWater?: typeof warmHookCursorHighWater
  withCursorLock?: typeof withCursorLock
}

const defaultDeps: CliDeps = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
  collectClaudeCodeUsage,
  collectCodexUsage,
  collectAntigravityCliUsage,
  collectAntigravityUsage,
  collectAntigravityIdeUsage,
  collectOpenCodeUsage,
  collectPiUsage,
  collectGrokBuildUsage,
  collectDeepSeekHarnessUsage,
  collectCcusageToolUsage,
  uploadSnapshots,
  clearPendingUploadCursors,
  warmHookCursorHighWater,
  withCursorLock
}

// Exit code the scheduled runner treats as "retry this later". A transient
// upload failure (DNS, TLS, reset connection, 5xx from the edge) is not a
// collector defect: the snapshots are still pending in the cursor and the next
// attempt can succeed, so the run reports itself as deferrable rather than
// failed. A run-lock timeout also defers every command. A hook sync reports
// it for a paused upload too: a plain hook failure is never retried, but a pause says "not now",
// and reporting success there would clear the source's queued signal. The
// skill scripts mirror this literal; keep them in sync.
export const transientSyncExitCode = 75

export async function runCollectorCli(
  args: string[],
  env: CliEnv = process.env,
  deps: CliDeps = defaultDeps
): Promise<number> {
  let command: CliCommand | undefined
  const pricingDiagnostics = createPricingDiagnosticSink(deps.stderr)
  const collectorDeps: CliDeps = { ...deps, stderr: pricingDiagnostics.stderr }
  try {
    let options = parseArgs(args, env)
    command = options.command
    if (deps.withCursorLock && env.TOKENBOARD_COLLECTOR_LOCK_HELD !== '1') {
      const cursorPath = join(resolveStateDir(env), 'collector-run')
      try {
        return await deps.withCursorLock(cursorPath, () =>
          runCollectorCli(args, { ...env, TOKENBOARD_COLLECTOR_LOCK_HELD: '1' }, deps)
        )
      } catch (error) {
        if (error instanceof CursorLockTimeoutError && error.lockPath === `${cursorPath}.lock`) {
          collectorDeps.stderr(errorMessage(error))
          return transientSyncExitCode
        }
        throw error
      }
    }
    options = await applyAutoSince(options, env)
    const startedAtMs = Date.now()

    if (options.command === 'warm-hooks') {
      const sources = expandSources(options.source)
      await warmHookCursors(sources, deps, env, startedAtMs, 'all')
      deps.stdout(JSON.stringify({ warmed: sources }, null, 2))
      return 0
    }

    if (options.command === 'sync') {
      const missing = [
        options.endpoint ? null : 'TOKENBOARD_ENDPOINT',
        options.uploadToken ? null : 'TOKENBOARD_UPLOAD_TOKEN'
      ].filter((value): value is string => Boolean(value))
      if (missing.length > 0) {
        deps.stderr(`Missing required config for sync: ${missing.join(', ')}`)
        return 1
      }
      // The token travels on every request; a plain-http endpoint leaks it and the
      // usage data. Loopback stays allowed for the local dev server.
      try {
        assertSecureEndpoint(options.endpoint)
      } catch (error) {
        deps.stderr(errorMessage(error))
        return 1
      }
    }

    const collectionStartedAtMs = startedAtMs
    const cursorScope = options.command === 'sync' ? cursorScopeFromEndpoint(options.endpoint) : undefined
    const timings = options.command === 'sync' ? createPhaseTimings() : undefined
    const collectionContext = {
      timezone: options.timezone,
      since: options.since,
      until: options.until,
      cursorScope,
      timings,
      deps: collectorDeps,
      env: options.endpoint ? { ...env, TOKENBOARD_ENDPOINT: options.endpoint } : env
    }
    const collection = await collectSnapshots(options.source, collectionContext)
    const hasFatalSourceFailure = collection.sourceFailures.some((failure) => failure.fatal)
    const shouldFailForSourceErrors =
      (options.failOnSourceError || options.source !== 'all') && collection.sourceFailures.length > 0
    const collectionFailed = hasFatalSourceFailure || shouldFailForSourceErrors

    if (options.command === 'preview') {
      collectorDeps.stdout(JSON.stringify(collection.snapshots, null, 2))
      if (collectionFailed) {
        collectorDeps.stderr(`One or more sources failed: ${formatSourceFailures(collection.sourceFailures)}`)
        return 1
      }
      return 0
    }

    const uploadStateDir = resolveStateDir(env)
    const paused = await isUploadPaused(uploadStateDir, options.source)
    if (paused) {
      // Pending snapshots stay in the cursor; the pause only skips the futile upload
      // round while the server keeps rejecting. Say so loudly instead of silently
      // shrinking the run to a no-op.
      collectorDeps.stderr(
        `TokenBoard upload paused until ${paused.pausedUntil} after repeated non-transient failures; collected snapshots remain queued in the cursor`
      )
      // A hook run's 0 means "this source is covered", and the coordinator
      // clears its queued signal on that. Nothing was uploaded, so the
      // transient code is the honest answer: defer and leave the snapshots
      // queued. A scheduled run keeps 0 — its runner owns the retry schedule.
      if (collectionFailed) return 1
      return env.TOKENBOARD_HOOK_MODE === '1' ? transientSyncExitCode : 0
    }

    let uploadSucceeded = false
    let uploadError: unknown
    let delivered = collection.snapshots
    let rejected: RejectedUploadSnapshot[] | undefined
    let blocked: BlockedUploadSnapshot[] | undefined
    let withheld: WithheldUploadSnapshot[] | undefined
    let result: unknown
    try {
      result = await timePhase(timings, 'upload', () =>
        deps.uploadSnapshots(
          {
            endpoint: options.endpoint,
            uploadToken: options.uploadToken,
            timezone: options.timezone
          },
          collection.snapshots,
          undefined,
          {
            stderr: collectorDeps.stderr,
            // Opt-in, and off until the server-side row outcomes have a week of delivery
            // evidence: /check is skipped, every row is posted, and the ingest response's
            // `same` count keeps the skipped-number reporting identical.
            skipSnapshotCheck: env.TOKENBOARD_SKIP_SNAPSHOT_CHECK === '1'
          }
        )
      )
      delivered = readUploadDelivered(result) ?? collection.snapshots
      rejected = readUploadRejected(result)
      blocked = readUploadBlocked(result)
      withheld = readUploadWithheld(result)
      uploadSucceeded = true
    } catch (error) {
      uploadError = error
      // The server's own floor outlives this run: the in-process retry only slept five
      // seconds of it. The scheduled runner reads the record before re-collecting, so a
      // rate-limited server is not hit again on the 60s retry cadence. Recording is
      // best-effort — a failed write must not replace the upload error itself.
      const retryAfterMs = readUploadRetryAfter(error)
      if (retryAfterMs !== undefined) {
        try {
          const deferral = await recordUploadDeferral(uploadStateDir, options.source, {
            retryAfterMs,
            reason: summarize(error)
          })
          collectorDeps.stderr(
            `TokenBoard upload: server asked for a retry no earlier than ${deferral.resumeNotBefore}`
          )
        } catch (deferralError) {
          collectorDeps.stderr(`TokenBoard upload deferral could not be recorded: ${summarize(deferralError)}`)
        }
      }
      if (!isTransientNetworkError(error)) {
        // The backoff bookkeeping must not replace the original upload error: if
        // recording the failure itself throws (disk full, permissions), swallow that
        // secondary error and keep rethrowing the one that actually failed the sync.
        try {
          const state = await recordUploadFailure(uploadStateDir, options.source, error)
          collectorDeps.stderr(
            `TokenBoard upload failed (${state.consecutiveFailures} consecutive non-transient failures` +
              `${state.pausedUntil ? `; pausing uploads until ${state.pausedUntil}` : ''})`
          )
        } catch (backoffError) {
          collectorDeps.stderr(`TokenBoard upload failure could not be recorded: ${summarize(backoffError)}`)
        }
      }
      throw error
    }
    if (uploadSucceeded) {
      // The backoff bookkeeping must not fail a run whose upload already
      // succeeded: a read-only or full disk would otherwise turn a delivered
      // upload into a reported failure. The Go client warns and continues here.
      try {
        await recordUploadSuccess(uploadStateDir, options.source)
      } catch (error) {
        collectorDeps.stderr(`TokenBoard upload backoff could not be cleared: ${summarize(error)}`)
      }
      try {
        await clearUploadDeferral(uploadStateDir, options.source)
      } catch (error) {
        collectorDeps.stderr(`TokenBoard upload deferral could not be cleared: ${summarize(error)}`)
      }
    }

    // Rows we may acknowledge away: the delivered set plus any row dropped for a
    // reason that can never change (an invalid or before-window usageDate). Those
    // can never upload, so leaving them pending would rescan them forever. A row
    // dropped only for `too-far-future` stays out of this set: it becomes uploadable
    // once the clock catches up, so its pending entry must survive to retry it.
    const ackSnapshots =
      rejected === undefined
        ? delivered
        : [...delivered, ...rejected.filter((entry) => entry.issue !== 'too-far-future').map((entry) => entry.snapshot)]
    // One aggregate line, codes only: the blocked row's values belong to the local
    // session files, not to a log. The rows are pending, not lost.
    if (blocked !== undefined && blocked.length > 0) {
      const counts = new Map<string, number>()
      // The rejection `code` is a server-supplied string; strip anything that
      // could forge log lines before it reaches the sync log, the same
      // sanitization the withheld statuses get below.
      for (const entry of blocked) {
        const code = entry.code.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 32)
        counts.set(code, (counts.get(code) ?? 0) + 1)
      }
      const summary = [...counts.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([code, count]) => `${code} x${count}`)
        .join(', ')
      collectorDeps.stderr(
        `TokenBoard upload: ${blocked.length} snapshot(s) blocked by server validation: ${summary}; they stay pending`
      )
    }
    // A withheld row reached the server but was not written, and nothing on the row says
    // it is already there: it stays pending like a blocked row. `stale` specifically means
    // the server holds a *newer* measurement for the key, which on a working clock cannot
    // happen — say so, because a silently re-queued row is a clock fault, not a retry.
    if (withheld !== undefined && withheld.length > 0) {
      const counts = new Map<string, number>()
      // `status` is a server-supplied string (an unrecognized future value is
      // kept verbatim), so strip anything that could forge log lines before it
      // reaches the sync log.
      for (const entry of withheld) {
        const status = entry.status.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 32)
        counts.set(status, (counts.get(status) ?? 0) + 1)
      }
      const summary = [...counts.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([status, count]) => `${status} x${count}`)
        .join(', ')
      collectorDeps.stderr(
        `TokenBoard upload: ${withheld.length} snapshot(s) not written by the server: ${summary}; they stay pending`
      )
      if (counts.has('stale')) {
        collectorDeps.stderr(
          "TokenBoard upload: the server holds newer measurements for these rows — check this machine's clock and timezone settings"
        )
      }
    }
    // A blocked row was not delivered, so the group rule already withholds it; the
    // Codex file-level rule must also step aside or it retires a row it cannot name.
    // A withheld row is the same trap: it was posted, but never landed in the table.
    const codexFutureRejected =
      (rejected !== undefined &&
        rejected.some((entry) => entry.snapshot.source === 'codex' && entry.issue === 'too-far-future')) ||
      (blocked !== undefined && blocked.length > 0) ||
      (withheld !== undefined && withheld.length > 0)
    await timePhase(timings, 'cursorAck', () =>
      ackUploadCursors({
        collectedSources: collection.collectedSources,
        cursorScope,
        since: options.since,
        snapshots: ackSnapshots,
        codexFutureRejected,
        timezone: options.timezone,
        deps,
        env
      })
    )
    // A failure here only costs the wider recovery window, never the sync: the
    // default seven-day window still applies on the next run.
    try {
      await recordDeliveredWatermarks({
        stateDir: uploadStateDir,
        collectedSources: collection.collectedSources,
        // Never the blank default: the watermark may only advance from an
        // explicit delivery report, because "collected" says nothing about a
        // row the server rejected without naming.
        delivered: readUploadDelivered(result),
        rejected,
        blocked,
        withheld,
        endpoint: options.endpoint,
        uploadToken: options.uploadToken,
        timezone: options.timezone
      })
    } catch (error) {
      collectorDeps.stderr(`TokenBoard delivery watermark could not be recorded: ${summarize(error)}`)
    }
    await warmHookCursors(collection.collectedSources, deps, env, collectionStartedAtMs, options.since, options.until)
    const timingsSnapshot = timings?.snapshot() ?? {}
    const uploadResult = result
    const payload =
      typeof uploadResult === 'object' && uploadResult !== null
        ? { ...uploadResult, timings: timingsSnapshot }
        : { result: uploadResult, timings: timingsSnapshot }
    collectorDeps.stdout(JSON.stringify(payload, null, 2))
    if (collectionFailed) {
      collectorDeps.stderr(`One or more sources failed: ${formatSourceFailures(collection.sourceFailures)}`)
      return 1
    }
    return 0
  } catch (error) {
    collectorDeps.stderr(errorMessage(error))
    // Only a non-hook sync run can be deferred here: preview and warm-hooks
    // report a plain failure, and this error path is not the upload pause.
    if (command === 'sync' && env.TOKENBOARD_HOOK_MODE !== '1' && isTransientNetworkError(error)) {
      return transientSyncExitCode
    }
    return 1
  } finally {
    pricingDiagnostics.flush()
  }
}

function expandSources(source: CliSource): ConcreteCliSource[] {
  return source === 'all' ? [...warmHookSources] : [source]
}

async function warmHookCursors(
  collectedSources: CliSource[],
  deps: CliDeps,
  env: CliEnv = process.env,
  highWaterMs = Date.now(),
  since = '',
  until = ''
) {
  if (env.TOKENBOARD_HOOK_MODE === '1') return
  if (!isAllDateFilter(since) || until) return
  const stateDir = resolveStateDir(env)
  for (const source of collectedSources.filter((item) => item !== 'all')) {
    // Only Claude Code and Codex install notification hooks; every other source
    // has no hook cursor to warm and must not fall through to the Claude path.
    if (source !== 'claude-code' && source !== 'codex') continue
    if (source === 'codex') {
      const codexHomes = resolveCodexHomes(env)
      const cursorPlan = await resolveCodexHookCursorPlan({ codexHomes, stateDir })
      for (const [index, codexHome] of codexHomes.entries()) {
        await deps.warmHookCursorHighWater?.({
          stateDir,
          source,
          cursorScope: cursorPlan.cursorScopes[index],
          sessionsDir: join(codexHome, 'sessions'),
          highWaterMs
        })
      }
      continue
    }
    await deps.warmHookCursorHighWater?.({
      stateDir,
      source,
      sessionsDir: join(env.CLAUDE_CONFIG_DIR || env.CLAUDE_HOME || join(homedir(), '.claude'), 'projects'),
      highWaterMs
    })
  }
}

function parseArgs(args: string[], env: CliEnv) {
  const command = readCommand(args[0])
  const flags = readFlags(args.slice(1))
  const source = readSource(flags.source ?? env.TOKENBOARD_SOURCE ?? 'all')
  const hookMode = env.TOKENBOARD_HOOK_MODE === '1'
  const untilFlag = flags.until
  assertSupportedUntil({
    command,
    source,
    until: untilFlag ?? '',
    hookMode
  })
  assertWarmHooksNotInHookMode({ command, hookMode })
  const until = untilFlag ?? (supportsUntil({ command, source, hookMode }) ? (env.TOKENBOARD_UNTIL ?? '') : '')
  const timezone = assertValidTimeZone(
    flags.timezone ?? env.TOKENBOARD_TIMEZONE ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  )

  return {
    command,
    source,
    timezone,
    endpoint: flags.endpoint ?? env.TOKENBOARD_ENDPOINT ?? '',
    uploadToken: flags.token ?? env.TOKENBOARD_UPLOAD_TOKEN ?? '',
    since: flags.since ?? (env.TOKENBOARD_SINCE || env.TOKENBOARD_DEFAULT_SINCE || ''),
    until,
    failOnSourceError: env.TOKENBOARD_FAIL_ON_SOURCE_ERROR === '1'
  }
}

function assertSupportedUntil(input: { command: CliCommand; source: CliSource; until: string; hookMode: boolean }) {
  if (!input.until) return
  if (input.command === 'warm-hooks') {
    throw new Error('--until is not supported for warm-hooks; the command does not collect usage')
  }
  if (input.hookMode) {
    throw new Error('--until is not supported in hook mode; hook sync computes its own incremental window')
  }
  if (!supportsUntil(input)) {
    throw new Error('--until is only supported for Claude Code and Codex sources')
  }
}

// warmHookCursors returns immediately for a hook run (advancing the high-water mark from inside a
// hook would move the cursor past the files that hook is about to read). Applying that guard to
// the `warm-hooks` command itself turned the command into a silent no-op that still printed
// `{"warmed":[...]}` and exited 0, indistinguishable from a real warm. The combination cannot do
// what the command promises, so it is refused — the same stance `--until` takes above.
function assertWarmHooksNotInHookMode(input: { command: CliCommand; hookMode: boolean }) {
  if (input.command !== 'warm-hooks' || !input.hookMode) return
  throw new Error(
    'warm-hooks is not supported in hook mode; a hook run consumes the hook cursors instead of advancing them'
  )
}

function supportsUntil(input: { command: CliCommand; source: CliSource; hookMode: boolean }) {
  return (
    input.command !== 'warm-hooks' && !input.hookMode && (input.source === 'claude-code' || input.source === 'codex')
  )
}

// Replaces the default since with a watermark-derived one when the skill asked
// for it (TOKENBOARD_SINCE_AUTO). Hook runs keep their existing windows: their
// cursors already bound the scan, and widening them would rescan files a hook
// event does not need. A missing token or endpoint keeps the injected value.
async function applyAutoSince(options: ReturnType<typeof parseArgs>, env: CliEnv) {
  if (env.TOKENBOARD_SINCE_AUTO !== '1' || env.TOKENBOARD_HOOK_MODE === '1') return options
  const tokenHash = tokenFingerprint(options.uploadToken)
  if (!tokenHash) return options
  const sources = options.source === 'all' ? [...usageSources] : [options.source]
  const since = await effectiveSince({
    stateDir: resolveStateDir(env),
    sources,
    endpoint: options.endpoint,
    tokenHash,
    now: new Date(),
    timeZone: options.timezone
  })
  return since === undefined ? options : { ...options, since }
}

// Advances each collected source's watermark to the latest usage date this run
// actually delivered or permanently rejected. A source with a blocked row or a
// too-far-future drop is skipped entirely: one of its dates is still pending,
// and advancing past it would lose that date for good. The write happens only
// on the success path (after the cursor acknowledgement), so a paused or failed
// upload never moves the watermark, and only when the uploader named what it
// delivered: without that report there is no honest date to advance to.
async function recordDeliveredWatermarks(input: {
  stateDir: string
  collectedSources: CliSource[]
  delivered: UsageSnapshot[] | undefined
  rejected: RejectedUploadSnapshot[] | undefined
  blocked: BlockedUploadSnapshot[] | undefined
  withheld: WithheldUploadSnapshot[] | undefined
  endpoint: string
  uploadToken: string
  timezone: string
  now?: Date
}) {
  const tokenHash = tokenFingerprint(input.uploadToken)
  if (!tokenHash || input.delivered === undefined) return
  const blockedSources = new Set((input.blocked ?? []).map((entry) => entry.snapshot.source))
  // A withheld row is still pending for its source, exactly like a blocked one: advancing
  // that source's watermark past it would retire the date the row still lives in.
  for (const entry of input.withheld ?? []) blockedSources.add(entry.snapshot.source)
  const tooFarFutureSources = new Set(
    (input.rejected ?? []).filter((entry) => entry.issue === 'too-far-future').map((entry) => entry.snapshot.source)
  )
  const advances: Record<string, string> = {}
  const consider = (snapshot: UsageSnapshot) => {
    if (blockedSources.has(snapshot.source) || tooFarFutureSources.has(snapshot.source)) return
    const current = advances[snapshot.source]
    if (current === undefined || snapshot.usageDate > current) advances[snapshot.source] = snapshot.usageDate
  }
  for (const snapshot of input.delivered) consider(snapshot)
  for (const entry of input.rejected ?? []) consider(entry.snapshot)
  const collected = new Set<string>(input.collectedSources.filter((source) => source !== 'all'))
  for (const source of Object.keys(advances)) {
    if (!collected.has(source)) delete advances[source]
  }
  await recordDeliveredWatermark({
    stateDir: input.stateDir,
    endpoint: input.endpoint,
    tokenHash,
    advances,
    now: input.now ?? new Date(),
    timeZone: input.timezone
  })
}

async function collectSnapshots(source: CliSource, context: CollectionContext) {
  if (source === 'all') {
    return collectAllSnapshots(context)
  }

  const snapshots: UsageSnapshot[] = []
  const collectedSources: CliSource[] = []
  const sourceFailures: SourceFailure[] = []
  await collectOptionalSource(
    source,
    () => collectSingleSource(source, context),
    snapshots,
    collectedSources,
    sourceFailures,
    context.deps,
    { failFast: true }
  )

  return { snapshots, collectedSources, sourceFailures }
}

async function collectAllSnapshots(context: CollectionContext) {
  const { cursorScope, deps, env, since, timezone, timings, until } = context
  const snapshots: UsageSnapshot[] = []
  const collectedSources: CliSource[] = []
  const sourceFailures: SourceFailure[] = []
  const hookMode = env.TOKENBOARD_HOOK_MODE === '1'
  const failFast = hookMode
  const standardContext = { timezone, since, until, stderr: deps.stderr, env, timings }
  await collectOptionalSource(
    'claude-code',
    () => deps.collectClaudeCodeUsage({ ...standardContext, stateDir: resolveStateDir(env) }),
    snapshots,
    collectedSources,
    sourceFailures,
    deps,
    { failFast }
  )
  await collectOptionalSource(
    'codex',
    () =>
      deps.collectCodexUsage({
        ...standardContext,
        stateDir: resolveStateDir(env),
        codexHomes: resolveCodexHomes(env),
        codexSymlinkRoots: resolveCodexSymlinkRoots(env)
      }),
    snapshots,
    collectedSources,
    sourceFailures,
    deps,
    { failFast }
  )
  if (hookMode) {
    return { snapshots, collectedSources, sourceFailures }
  }
  const antigravityOptions = {
    deferFailure: true,
    failFast,
    failOnNonUnavailable: true,
    ignoreUnavailable: true,
    ignoreLanguageServerUnavailable: env.TOKENBOARD_FAIL_ON_SOURCE_ERROR !== '1'
  }
  const antigravityContext = { timezone, since, stateDir: resolveStateDir(env), cursorScope, stderr: deps.stderr }
  await collectOptionalSource(
    'antigravity-cli',
    () => readAntigravityCollector(deps)(antigravityContext),
    snapshots,
    collectedSources,
    sourceFailures,
    deps,
    antigravityOptions
  )
  await collectOptionalSource(
    'antigravity',
    () => readAntigravityGuiCollector(deps)(antigravityContext),
    snapshots,
    collectedSources,
    sourceFailures,
    deps,
    antigravityOptions
  )
  await collectOptionalSource(
    'antigravity-ide',
    () => readAntigravityIdeCollector(deps)(antigravityContext),
    snapshots,
    collectedSources,
    sourceFailures,
    deps,
    antigravityOptions
  )
  // Tools most users do not have installed: a missing local store is reported as
  // unavailable and skipped rather than failing the whole run.
  const optionalSourceOptions = { deferFailure: true, failFast, failOnNonUnavailable: true, ignoreUnavailable: true }
  await collectOptionalSource(
    'opencode',
    () => readOpenCodeCollector(deps)(standardContext),
    snapshots,
    collectedSources,
    sourceFailures,
    deps,
    optionalSourceOptions
  )
  await collectOptionalSource(
    'pi',
    () => readPiCollector(deps)(standardContext),
    snapshots,
    collectedSources,
    sourceFailures,
    deps,
    optionalSourceOptions
  )
  await collectOptionalSource(
    'grok-build',
    () => readGrokBuildCollector(deps)(standardContext),
    snapshots,
    collectedSources,
    sourceFailures,
    deps,
    optionalSourceOptions
  )
  await collectOptionalSource(
    'deepseek-harness',
    () => readDeepSeekHarnessCollector(deps)(standardContext),
    snapshots,
    collectedSources,
    sourceFailures,
    deps,
    optionalSourceOptions
  )
  // ccusage tool family: each spawns the pinned ccusage runtime with the tool's own
  // subcommand and exits 0 with an empty report when the tool is not installed, which
  // the provider turns into no snapshots rather than an unavailable-source error.
  for (const toolSource of ccusageToolSources) {
    await collectOptionalSource(
      toolSource,
      () => readCcusageToolCollector(deps)(toolSource, standardContext),
      snapshots,
      collectedSources,
      sourceFailures,
      deps,
      optionalSourceOptions
    )
  }
  return { snapshots, collectedSources, sourceFailures }
}

function readOpenCodeCollector(deps: CliDeps) {
  return deps.collectOpenCodeUsage ?? noopCollector
}

function readPiCollector(deps: CliDeps) {
  return deps.collectPiUsage ?? noopCollector
}

function readGrokBuildCollector(deps: CliDeps) {
  return deps.collectGrokBuildUsage ?? noopCollector
}

function readDeepSeekHarnessCollector(deps: CliDeps) {
  return deps.collectDeepSeekHarnessUsage ?? noopCollector
}

function readCcusageToolCollector(deps: CliDeps) {
  return deps.collectCcusageToolUsage ?? collectCcusageToolUsage
}

async function noopCollector(): Promise<UsageSnapshot[]> {
  return []
}

function readAntigravityCollector(deps: CliDeps) {
  return deps.collectAntigravityCliUsage ?? noopAntigravityCollector
}

function readAntigravityGuiCollector(deps: CliDeps) {
  return deps.collectAntigravityUsage ?? noopAntigravityCollector
}

function readAntigravityIdeCollector(deps: CliDeps) {
  return deps.collectAntigravityIdeUsage ?? noopAntigravityCollector
}

async function noopAntigravityCollector(): Promise<UsageSnapshot[]> {
  return []
}

function collectSingleSource(source: ConcreteCliSource, context: CollectionContext) {
  const { cursorScope, deps, env, since, timezone, timings, until } = context
  const standardContext = { timezone, since, until, stderr: deps.stderr, env, timings }
  if (source === 'claude-code') {
    return deps.collectClaudeCodeUsage({ ...standardContext, stateDir: resolveStateDir(env) })
  }
  if (source === 'codex') {
    return deps.collectCodexUsage({
      ...standardContext,
      stateDir: resolveStateDir(env),
      codexHomes: resolveCodexHomes(env),
      codexSymlinkRoots: resolveCodexSymlinkRoots(env)
    })
  }
  if (source === 'opencode') return readOpenCodeCollector(deps)(standardContext)
  if (source === 'pi') return readPiCollector(deps)(standardContext)
  if (source === 'grok-build') return readGrokBuildCollector(deps)(standardContext)
  if (source === 'deepseek-harness') return readDeepSeekHarnessCollector(deps)(standardContext)
  if ((ccusageToolSources as readonly string[]).includes(source)) {
    return readCcusageToolCollector(deps)(source as Exclude<UsageSource, 'claude-code' | 'codex'>, standardContext)
  }
  const antigravityContext = { timezone, since, stateDir: resolveStateDir(env), cursorScope, stderr: deps.stderr }
  if (source === 'antigravity-cli') return readAntigravityCollector(deps)(antigravityContext)
  if (source === 'antigravity') return readAntigravityGuiCollector(deps)(antigravityContext)
  return readAntigravityIdeCollector(deps)(antigravityContext)
}

async function collectOptionalSource(
  source: ConcreteCliSource,
  collect: () => Promise<UsageSnapshot[]>,
  snapshots: UsageSnapshot[],
  collectedSources: CliSource[],
  sourceFailures: SourceFailure[],
  deps: CliDeps,
  options: CollectOptionalSourceOptions = {}
) {
  try {
    snapshots.push(...(await collect()))
    collectedSources.push(source)
  } catch (error) {
    const message = errorMessage(error)
    if (isAntigravityPartialUsageError(error)) {
      snapshots.push(...error.snapshots)
      collectedSources.push(source)
      sourceFailures.push({ source, message: sourceFailureMessage(source, 'partial', message), fatal: error.fatal })
      deps.stderr(formatAntigravityDiagnostic(source, 'partial', message))
      return
    }
    if (
      options.ignoreUnavailable &&
      isOptionalSourceUnavailable(source, message, options.ignoreLanguageServerUnavailable)
    ) {
      deps.stderr(
        source.startsWith('antigravity')
          ? formatAntigravityDiagnostic(source, 'unavailable', message)
          : `Skipping unavailable ${source} source: ${message}`
      )
      return
    }
    if (options.failFast || (options.failOnNonUnavailable && !options.deferFailure)) {
      throw safeSourceError(source, error, message)
    }
    const fatal = Boolean(options.failOnNonUnavailable)
    sourceFailures.push({
      source,
      message: source.startsWith('antigravity') ? sourceFailureMessage(source, 'failed', message) : message,
      fatal
    })
    if (source.startsWith('antigravity')) {
      deps.stderr(formatAntigravityDiagnostic(source, 'failed', message))
      return
    }
    deps.stderr(`Skipping ${source} source: ${message}`)
  }
}

async function ackUploadCursors(input: {
  collectedSources: CliSource[]
  cursorScope?: string
  since: string
  snapshots: UsageSnapshot[]
  // True when a Codex row was dropped only for being too far in the future. The
  // per-file acknowledgement cannot tell which file that row came from, so it is
  // skipped entirely this run and the (per-snapshot) group rule withholds the
  // files that still hold the future row, keeping it queued for a later retry.
  codexFutureRejected?: boolean
  timezone: string
  deps: CliDeps
  env: CliEnv
}) {
  const stateDir = resolveStateDir(input.env)

  const sources = input.collectedSources.filter((source) => source !== 'all')
  for (const source of sources) {
    if (!shouldAckCursor(source, input.env)) continue
    try {
      const cursorScopes = source === 'codex' ? await codexCursorScopes(input.env, stateDir) : [undefined]
      const codexAcknowledgement =
        source === 'codex' && !input.codexFutureRejected ? readCodexHookAcknowledgement(input.snapshots) : undefined
      for (const cursorScope of cursorScopes) {
        const acknowledgedFiles = codexAcknowledgement?.find((entry) => entry.cursorScope === cursorScope)?.files
        await input.deps.clearPendingUploadCursors?.({
          stateDir,
          source,
          cursorScope: source.startsWith('antigravity') ? input.cursorScope : cursorScope,
          since: source.startsWith('antigravity') ? input.since : undefined,
          timezone: source.startsWith('antigravity') ? input.timezone : undefined,
          acknowledgedSnapshotGroups:
            codexAcknowledgement === undefined ? snapshotGroupsForSource(input.snapshots, source) : undefined,
          acknowledgedSnapshotFiles: codexAcknowledgement === undefined ? undefined : (acknowledgedFiles ?? [])
        })
      }
    } catch (error) {
      throw safeSourceError(source, error, errorMessage(error))
    }
  }
}

function snapshotGroupsForSource(snapshots: UsageSnapshot[], source: ConcreteCliSource) {
  return [
    ...new Set(
      snapshots.filter((snapshot) => snapshot.source === source).map((snapshot) => cursorSnapshotGroupKey(snapshot))
    )
  ]
}

function shouldAckCursor(source: ConcreteCliSource, env: CliEnv) {
  if (source.startsWith('antigravity')) return true
  return env.TOKENBOARD_HOOK_MODE === '1'
}

function resolveStateDir(env: CliEnv = process.env) {
  return env.TOKENBOARD_STATE_DIR?.trim() || env.TOKENBOARD_CONFIG_DIR?.trim() || join(homedir(), '.tokenboard')
}

async function codexCursorScopes(env: CliEnv, stateDir: string) {
  const codexHomes = resolveCodexHomes(env)
  const plan = await resolveCodexHookCursorPlan({ codexHomes, stateDir })
  return plan.usesProfileCursors ? [undefined, ...plan.cursorScopes] : [undefined]
}

function resolveCodexHomes(env: CliEnv) {
  return resolveConfiguredCodexHomes({
    legacyValue: env.CODEX_HOME,
    jsonValue: env.TOKENBOARD_CODEX_HOMES_JSON
  })
}

function resolveCodexSymlinkRoots(env: CliEnv) {
  const configured = env.TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON
  return configured === undefined ? undefined : normalizeCodexSymlinkRoots(configured)
}

function cursorScopeFromEndpoint(endpoint: string) {
  return endpoint ? new URL(endpoint).origin : undefined
}

function formatAntigravityDiagnostic(
  source: ConcreteCliSource,
  status: 'unavailable' | 'partial' | 'failed',
  message: string
) {
  return `Antigravity collection: source=${source} status=${status} category=${antigravityErrorCategory(message)}`
}

function sourceFailureMessage(source: ConcreteCliSource, status: 'partial' | 'failed', message: string) {
  if (!source.startsWith('antigravity')) return message
  return `status=${status} category=${antigravityErrorCategory(message)}`
}

function safeSourceError(source: ConcreteCliSource, error: unknown, message: string) {
  if (!source.startsWith('antigravity')) return error
  return new Error(formatAntigravityDiagnostic(source, 'failed', message), { cause: error })
}

function antigravityErrorCategory(message: string) {
  if (
    message.includes('Antigravity SQLite metadata cursor reset detected') &&
    message.includes('rerun with --since all')
  ) {
    return 'sqlite-full-baseline-required'
  }
  if (message.toLowerCase().includes('cursor')) return 'cursor-state-failed'
  if (message.includes('Antigravity SQLite reader unavailable')) return 'sqlite-reader-unavailable'
  if (
    message.includes(
      'Antigravity CLI requires --since all before a bounded scan can complete an incomplete SQLite directory scan'
    )
  ) {
    return 'sqlite-full-baseline-required'
  }
  if (
    message.includes('Antigravity CLI --since all requires a complete SQLite directory scan') ||
    message.includes('Antigravity GUI --since all requires a complete SQLite directory scan') ||
    message.includes('Antigravity CLI full history scan could not read every enumerated SQLite database') ||
    message.includes('Antigravity GUI full history scan could not read every enumerated SQLite database')
  ) {
    return 'sqlite-directory-incomplete'
  }
  if (
    message.includes('Antigravity conversations directory not found') ||
    message.includes('No Antigravity conversations found')
  )
    return 'history-unavailable'
  if (isAntigravityMetadataLimitError(message)) return 'metadata-limit-exceeded'
  if (isAntigravityInvalidMetadataError(message)) return 'invalid-metadata'
  if (
    message.includes('Antigravity language server unavailable after DB history was collected') ||
    isUnavailableLanguageServerError(new Error(message))
  ) {
    return 'language-server-unavailable'
  }
  if (message.includes('Failed to read Antigravity SQLite metadata')) return 'sqlite-read-failed'
  if (message.includes('Failed to read Antigravity metadata')) return 'metadata-read-failed'
  return 'collection-failed'
}

function isAntigravityMetadataLimitError(message: string) {
  return (
    message.includes('Antigravity metadata response exceeded the ') ||
    message.includes('Antigravity generator metadata response exceeded the ') ||
    message.includes('Antigravity language server metadata exceeded the ')
  )
}

function isAntigravityInvalidMetadataError(message: string) {
  return (
    message.includes('Invalid Antigravity') ||
    message.includes('Antigravity metadata request returned invalid JSON for ')
  )
}

function formatSourceFailures(failures: SourceFailure[]) {
  return failures.map((failure) => `${failure.source}: ${failure.message}`).join('; ')
}

function isOptionalSourceUnavailable(
  source: ConcreteCliSource,
  message: string,
  ignoreLanguageServerUnavailable = false
) {
  if (source === 'opencode') {
    return message.includes('OpenCode database not found') || message.includes('OpenCode SQLite reader unavailable')
  }
  if (source === 'pi') return message.includes('No Pi sessions found')
  if (source === 'grok-build') return message.includes('No Grok Build sessions found')
  if (source === 'deepseek-harness') {
    return (
      message.includes('No DeepSeek Harness sessions found') ||
      message.includes('This Node.js build lacks zstd support')
    )
  }
  if (!source.startsWith('antigravity')) return false
  return (
    message.includes('Antigravity SQLite reader unavailable') ||
    // Not gated on ignoreLanguageServerUnavailable: the app being absent is
    // the same class as a missing OpenCode database, and the strict switch is
    // for a source that is installed and misbehaving. The spawn-ENOENT shape
    // below stays gated because it also matches a mangled spawn path.
    isLanguageServerNotInstalled(message) ||
    (ignoreLanguageServerUnavailable && isUnavailableLanguageServerError(new Error(message))) ||
    message.includes('Antigravity conversations directory not found') ||
    message.includes('No Antigravity conversations found')
  )
}

function readCommand(value: string | undefined): CliCommand {
  if (value === 'preview' || value === 'sync' || value === 'warm-hooks') {
    return value
  }

  throw new Error(`Usage: tokenboard <preview|sync|warm-hooks> [--source ${[...concreteCliSources, 'all'].join('|')}]`)
}

function readSource(value: string): CliSource {
  if (value === 'all' || isConcreteCliSource(value)) {
    return value
  }

  throw new Error(`Invalid source: ${value}`)
}

function isConcreteCliSource(value: string): value is ConcreteCliSource {
  return (concreteCliSources as readonly string[]).includes(value)
}

function readFlags(args: string[]) {
  const flags: Record<string, string> = {}

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!arg.startsWith('--')) {
      continue
    }

    const key = arg.slice(2)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing value for --${key}`)
    }

    flags[key] = value
    index += 1
  }

  return flags
}

// Canonicalize both sides: Node resolves `import.meta.url` through symlinks while `argv[1]` is
// whatever the caller typed, and `resolve()` does not follow links — so a symlinked entry path
// made this false and the CLI exited 0 having done nothing. `sync.mjs` invokes this file with a
// relative path under a `cwd`, which happens to arrive canonicalized, but a direct symlinked
// invocation (the `bin` entry, or a hand-written path) does not.
if (process.argv[1] && isMainEntry(process.argv[1])) {
  const exitCode = await runCollectorCli(process.argv.slice(2))
  process.exitCode = exitCode
}

function isMainEntry(argv1: string) {
  try {
    return realpathSync(argv1) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}
