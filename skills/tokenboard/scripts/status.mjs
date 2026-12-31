#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { isMainModule } from './is-main.mjs'
import {
  collectorDir,
  configPath,
  normalizeGatewayRouting,
  normalizeRoutingLedgerBudgetMs,
  readConfig
} from './config.mjs'
import { binaryFileName, readVersion } from './client-binary.mjs'
import { printHelpIfRequested } from './cli-help.mjs'
import { errorMessage } from './error-message.mjs'
import { redactPath } from './redact-path.mjs'
import { deviceLinkStatus } from './device-link.mjs'
import { hookStatus } from './hooks.mjs'
import { readNotifyWorkerErrors } from './notify.mjs'
import { hardPressureReasons } from './resource-pressure.mjs'
import { scheduledRetryLegacyStatePath, scheduledRetryStatePath } from './scheduled-retry.mjs'
import { partialSourceReasons, readScheduledSyncState, scheduledSyncStatePath } from './scheduled-sync-state.mjs'
import { readClientVersionState } from './client-version-state.mjs'
import { listServerDeferrals } from './upload-deferral.mjs'
import { usageSources } from './usage-sources.mjs'
import { isKnownSkipReason } from './skip-reasons.mjs'

// A recorded routing value normalizes to what the collector will see; an invalid one
// reports the literal "invalid" so status never hides a stuck-off switch behind absence.
// A blank/missing value stays absent.
function statusRoutingField(normalize, key, raw) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw === 'string' && raw.trim() === '') return {}
  try {
    const value = normalize()
    return value === undefined ? {} : { [key]: value }
  } catch {
    return { [key]: 'invalid' }
  }
}

// effectiveClientType mirrors sync.mjs's rule: a recorded clientType is the
// operator's choice, and an unrecorded install with a checkout is a legacy
// git install — which v0.6.0 refuses to run (issue #59), so reporting it here
// is how status points at the migration.
export function effectiveClientType(config, exists = existsSync, resolveDir = collectorDir) {
  if (config?.clientType === 'git' || config?.clientType === 'binary') return config.clientType
  // Same fallback sync.mjs uses: a recorded collectorDir, then the default
  // install location. Without it a legacy install that never recorded
  // collectorDir would be reported as binary while sync runs its checkout.
  const dir = config?.collectorDir || resolveDir()
  if (exists(join(dir, '.git'))) return 'git'
  return 'binary'
}

// The block covers the two switches that route collection through the
// checkout: the machine-wide git client (recorded, or detected from the
// checkout) and any perSource entry left on ts/git. Issue #59 retired the mode
// in v0.6.0 — setup, sync and install now refuse it — so status reports the
// block as the failure state it is instead of letting a migrated-to install
// keep syncing nothing silently.
//
// The migration differs by shape: `--to-binary` flips only the machine-wide
// clientType, while the perSource map is the operator's own staging
// instrument that no script rewrites (upgrade.mjs deliberately skips installs
// with a map). A map left on ts/git therefore needs a config edit, and saying
// otherwise would hand out a command that cannot clear this warning. Two
// command spellings are given because status is documented from both the
// checkout root and the skill directory; an absolute path would breach the
// no-local-paths promise of this output.
export function tsCollectorDeprecation(config, clientType = effectiveClientType(config)) {
  const perSource = config?.perSource
  const mixed =
    perSource && typeof perSource === 'object' && !Array.isArray(perSource)
      ? Object.values(perSource).some((value) => value === 'ts' || value === 'git')
      : false
  const viaGit = clientType === 'git'
  if (!viaGit && !mixed) return undefined
  if (!mixed) {
    return {
      message:
        'the TypeScript collector (git-mode client) was retired in v0.6.0; setup, sync and install now refuse to run it — migrate to the Go client',
      migrate:
        'node skills/tokenboard/scripts/upgrade.mjs --to-binary (from the checkout root), or node scripts/upgrade.mjs --to-binary (from the skill directory)'
    }
  }
  return {
    message: viaGit
      ? 'the TypeScript collector was retired in v0.6.0 (git-mode client and perSource ts/git entries); setup, sync and install refuse the git client'
      : 'the TypeScript collector was retired in v0.6.0 (perSource entries still on ts/git); sync refuses those sources',
    migrate: viaGit
      ? 'node skills/tokenboard/scripts/upgrade.mjs --to-binary (from the checkout root), or node scripts/upgrade.mjs --to-binary (from the skill directory); then rewrite perSource as the map minus the ts/git entries (mergeConfig replaces the map wholesale)'
      : 'rewrite perSource as the map minus the ts/git entries via mergeConfig (it replaces the map wholesale; profile-scoped — a root-level hand edit is ignored on multi-server configs; no upgrade command rewrites it)'
  }
}

export function buildStatus({
  configPath,
  config,
  hooks = hookStatus(),
  deviceLink = deviceLinkStatus(),
  scheduledRetry,
  scheduledSync,
  recentRuns,
  uploadBackoff,
  uploadDeferral,
  client,
  clientVersion,
  notifyWorkerErrors,
  routing
}) {
  const clientType = effectiveClientType(config)
  const tsDeprecation = tsCollectorDeprecation(config, clientType)
  return {
    configured: true,
    activeServerConfigured: hasValue(config.activeServer),
    collectorConfigured: hasValue(config.collectorDir),
    deviceIdentityConfigured: hasValue(config.deviceId) && hasValue(config.installationId),
    deviceLinkPresent: deviceLink.present === true,
    timezone: config.timezone,
    source: config.source,
    clientType,
    // The stage-2 gateway routing switch, reported in the form sync.mjs will apply
    // (so a recorded " ON " reads as on) rather than the raw file value. A value that
    // does not normalize is flagged invalid instead of omitted: sync fails the round on
    // it, and "absent" here would misreport a machine whose switch is stuck off by typo.
    ...statusRoutingField(
      () => normalizeGatewayRouting(config.gatewayRouting, 'config gatewayRouting'),
      'gatewayRouting',
      config.gatewayRouting
    ),
    // The ledger budget beside it: same normalize-or-flag shape, so an operator sees
    // the widened window is actually in force on a big-ledger machine.
    ...statusRoutingField(
      () => normalizeRoutingLedgerBudgetMs(config.gatewayRoutingBudgetMs, 'config gatewayRoutingBudgetMs'),
      'gatewayRoutingBudgetMs',
      config.gatewayRoutingBudgetMs
    ),
    // A git-mode install no longer collects at all, and nothing else in
    // status would say why: report the retirement with the migration.
    ...(tsDeprecation ? { tsCollectorDeprecated: tsDeprecation } : {}),
    // The per-source rollout map from spec §7, reported as written so an
    // operator can see which sources have moved without reading the file.
    ...(config.perSource && typeof config.perSource === 'object' && !Array.isArray(config.perSource)
      ? { perSource: config.perSource }
      : {}),
    scheduleTimes: Array.isArray(config.scheduleTimes) ? config.scheduleTimes : [],
    hooks: publicHookStatus(hooks),
    ...(config.upgradedCommit ? { lastUpgradedCommit: config.upgradedCommit } : {}),
    ...(config.upgradedAt ? { upgradedAt: config.upgradedAt } : {}),
    ...(scheduledRetry ? { scheduledRetry: publicScheduledRetry(scheduledRetry) } : {}),
    ...(scheduledSync ? { scheduledSync: publicScheduledSync(scheduledSync) } : {}),
    ...(recentRuns ? { recentRuns } : {}),
    ...(uploadBackoff ? { uploadBackoff } : {}),
    // The server's own retry floor (Retry-After) recorded by the collector, keyed by
    // source. A scheduled sync deferred for it is not a fault; this is what makes the
    // wait visible instead of looking like a stalled sync.
    ...(uploadDeferral ? { uploadDeferral: publicServerDeferrals(uploadDeferral) } : {}),
    // Fatal diagnostics from the detached notify worker. The worker's stdio is
    // ignored, so without this the only sign that a hook stopped dispatching
    // is the absence of runs.
    ...(notifyWorkerErrors && notifyWorkerErrors.length > 0 ? { notifyWorkerErrors } : {}),
    // Stage-1 routing detection diagnostics, already whitelisted by the reader
    // below. Missing file is a normal state ("未检测"), not an error.
    ...(routing ? { routing } : {}),
    // Only a binary install has a released client on disk. clientType alone
    // could not tell a healthy install from one whose binary or bundled
    // ccusage was deleted, or from an older ccusage left by an install of a
    // release that carried none.
    ...(client ? { client: publicClientStatus(client) } : {}),
    // When the installed version last changed. `self-update` verifies only that
    // the new binary runs, so this is what lets an operator correlate a
    // collection problem with the version it started under.
    ...(clientVersion ? { clientVersion } : {}),
    // A recorded non-default feed can leave a binary install pinned to a
    // retired "latest", and nothing else in status explains why it does not
    // move. Reported for binary installs only; the base URL is reduced to its
    // http(s) origin (or `(invalid)`), so userinfo never reaches the report.
    ...(config.clientType === 'binary' && (hasValue(config.releaseRepo) || hasValue(config.releaseBaseUrl))
      ? {
          releaseFeed: {
            ...(hasValue(config.releaseRepo) ? { repo: releaseRepoLabel(config.releaseRepo) } : {}),
            ...(hasValue(config.releaseBaseUrl) ? { baseUrl: releaseBaseUrlOrigin(config.releaseBaseUrl) } : {})
          }
        }
      : {})
  }
}

// A stored feed URL is a diagnostic, not a value to reproduce. Report the
// origin only: redaction handles `scheme://user:pass@`, but a hand-edited
// `id:secret@host` spelling parses with a scheme and would otherwise print its
// userinfo. Anything that does not parse to an http(s) origin is not echoed.
// A feed repo is an owner/name slug. Anything else is not usable by the
// client, and a pasted credential must not be echoed as a repo name.
function releaseRepoLabel(value) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(value)) ? String(value) : '(invalid)'
}

function releaseBaseUrlOrigin(value) {
  try {
    const url = new URL(String(value))
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin
  } catch {}
  return '(invalid)'
}

function publicClientStatus(client) {
  return {
    present: client.present === true,
    version: typeof client.version === 'string' && client.version ? client.version : null,
    ccusagePresent: client.ccusagePresent === true,
    ccusageVersion: typeof client.ccusageVersion === 'string' && client.ccusageVersion ? client.ccusageVersion : null
  }
}

// Skip reasons are read from a user-writable file and this report gets pasted into issues, so an
// unlisted reason is counted (in `other`) but never named — the same bound #116 put on
// `degradedSources` after a hand-edited state file made a notice 60,011 characters long. The names
// come from `skip-reasons.mjs`, which the coordinator's producers also use, so there is no mirror to
// fall out of date and nothing mutable to widen here.

// A day without a collection, and at least five refusals to explain it. Fewer than five skips is
// indistinguishable from a machine nobody used today; the reporting machine sits at 73 skips in a
// single day, so the floor never hides the case this block exists for.
export const starvationNoticeAfterMs = 24 * 60 * 60 * 1000
export const starvationNoticeMinSkips = 5

// Aggregates the coordinator's bounded run-log directory (1024 files max) into per-status
// counts for the last 7 days. Run logs contain local paths and full diagnostic output, so
// this reports only counts and a timestamp — never file contents or error text. A half-written
// file (run logs are written with a plain writeFile) counts as invalid rather than failing
// status, mirroring how retry-state reads degrade.
export function collectRecentRunSummary(
  runsDir,
  { now = new Date(), readdir = readdirSync, readFile = readFileSync } = {}
) {
  let names
  try {
    names = readdir(runsDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  const windowStartMs = now.getTime() - 7 * 24 * 60 * 60 * 1000
  const summary = {
    windowDays: 7,
    total: 0,
    success: 0,
    error: 0,
    skipped: 0,
    invalid: 0,
    // Skips dominate a healthy week (cooldown, scheduled window), and without the split
    // they hide the unhealthy kind: a host under sustained pressure, or an endpoint that
    // keeps failing, looks exactly like a well-behaved one from the totals alone.
    skippedReasons: {},
    lastErrorAt: null
  }
  // Newest first, so the trailing run of refusals can be read without walking the whole log twice.
  const ordered = []
  // Which hard signals stopped answering, aggregated across the **7-day window this function already
  // scans** — a union, not a live status. A probe that failed once six days ago still appears here
  // until that record ages out; narrowing this to the newest run would hide exactly the shape that
  // matters (a probe flaking twice a day and self-healing before every read). README and SKILL.md
  // both state the window, because "names only" without it reads like a current fault.
  // Signal names only — the same field on a
  // run record sits next to probe detail that can carry paths, and this report gets pasted into
  // issues, so anything outside the signal vocabulary is counted and never echoed.
  const missingSignals = new Set()
  let unknownSignals = 0
  for (const name of names) {
    const match = /^(\d{4}-\d{2}-\d{2})T/.exec(name)
    if (!match || !name.endsWith('.json')) continue
    const startedMs = Date.parse(`${match[1]}T00:00:00.000Z`)
    if (!Number.isFinite(startedMs) || startedMs < windowStartMs) continue
    summary.total += 1
    const atMs = runStartMs(name)
    try {
      const parsed = JSON.parse(readFile(join(runsDir, name), 'utf8'))
      for (const signal of Array.isArray(parsed.coordination?.hardEvidenceMissing)
        ? parsed.coordination.hardEvidenceMissing
        : []) {
        if (typeof signal === 'string' && hardPressureReasons.includes(signal)) missingSignals.add(signal)
        else unknownSignals += 1
      }
      if (parsed.status === 'success') {
        summary.success += 1
        ordered.push({ kind: 'success', atMs })
      } else if (parsed.status === 'error') {
        summary.error += 1
        if (Number.isFinite(atMs) && (!summary.lastErrorAt || atMs > Date.parse(summary.lastErrorAt))) {
          summary.lastErrorAt = new Date(atMs).toISOString()
        }
        ordered.push({ kind: 'error', atMs })
      } else if (parsed.status === 'skipped') {
        summary.skipped += 1
        // The reason is used two ways below — as a `skippedReasons` key and as `lastSkippedReason` —
        // and both go through the closed set, so a run log that carries free text is counted (in
        // `other`) but never rendered. A skip that recorded no reason at all is not "an unknown
        // reason": it stays out of the map entirely, which is what it has always meant.
        const rawReason = parsed.coordination?.skippedReason
        const hasReason = typeof rawReason === 'string' ? rawReason.length > 0 : rawReason != null
        const knownReason = isKnownSkipReason(rawReason) ? rawReason : undefined
        if (hasReason) {
          const bucket = knownReason ?? 'other'
          summary.skippedReasons[bucket] = (summary.skippedReasons[bucket] || 0) + 1
        }
        ordered.push({ kind: 'skipped', atMs, ...(knownReason ? { reason: knownReason } : {}) })
      } else {
        summary.invalid += 1
        ordered.push({ kind: 'invalid', atMs })
      }
    } catch {
      summary.invalid += 1
      ordered.push({ kind: 'invalid', atMs })
    }
  }
  if (missingSignals.size > 0) summary.hardEvidenceMissing = [...missingSignals].sort()
  if (unknownSignals > 0) summary.hardEvidenceMissingOther = unknownSignals
  if (summary.lastErrorAt === null) delete summary.lastErrorAt
  ordered.sort((left, right) => (right.atMs ?? 0) - (left.atMs ?? 0))
  return Object.assign(summary, starvationFrom(ordered, now.getTime()))
}

// runId embeds the ISO start time with ':' replaced by '-'; restore it just long enough to
// Date.parse the prefix before the random suffix.
function runStartMs(name) {
  const timestampPart = name.slice(0, name.indexOf('.json'))
  const parsed = Date.parse(timestampPart.slice(0, 24).replace(/T(\d{2})-(\d{2})-(\d{2})/, 'T$1:$2:$3'))
  return Number.isFinite(parsed) ? parsed : null
}

// Reads the streak of refusals that sits on top of the log. The fields are added only when there is
// something to say, so a normally throttled week serialises exactly as it did before this existed.
function starvationFrom(ordered, nowMs) {
  let skips = 0
  let lastSuccessAtMs = null
  // R4-3. A success record stamped ahead of this clock (fast clock at write time, a snapshot
  // restored backwards, a hand-edited log) is not evidence of a recent collection, and it must not
  // end the walk either: it sorts to the top of the log, so treating it as the boundary meant one
  // bad record silently cancelled the entire starvation notice. Walk past it, keep counting, and
  // say what happened in its own words.
  let futureSuccessAtMs = null
  let lastSkippedAtMs = null
  let lastSkippedReason
  const reasons = {}
  for (const record of ordered) {
    // A record whose status could not be read says nothing either way, and guessing would put an
    // accusation into a report an operator pastes into an issue.
    if (record.kind === 'invalid') return {}
    if (record.kind === 'success') {
      if (Number.isFinite(record.atMs) && record.atMs > nowMs) {
        if (futureSuccessAtMs === null) futureSuccessAtMs = record.atMs
        continue
      }
      lastSuccessAtMs = record.atMs
      break
    }
    // An error in between is a different complaint (already carried by `error` and `lastErrorAt`);
    // it does not erase the skips it sits among, and it is not counted as one.
    if (record.kind !== 'skipped') continue
    skips += 1
    if (lastSkippedAtMs === null) {
      lastSkippedAtMs = record.atMs
      lastSkippedReason = record.reason
    }
    if (record.reason) reasons[record.reason] = (reasons[record.reason] || 0) + 1
  }
  if (skips < starvationNoticeMinSkips) return {}
  // Only non-future successes reach `ageMs`, so the age cannot go negative here; the floor itself
  // is untouched — dropping `starvationNoticeAfterMs` to 0 would "fix" this by alarming on every
  // ordinary cooldown streak.
  const starved = lastSuccessAtMs === null || nowMs - lastSuccessAtMs >= starvationNoticeAfterMs
  if (!starved) return {}
  const pairs = Object.entries(reasons)
    .map(([reason, count]) => `${reason} ${count}`)
    .join('、')
  return {
    skippedSinceLastSuccess: skips,
    skippedSinceLastSuccessReasons: reasons,
    ...(lastSkippedAtMs === null ? {} : { lastSkippedAt: new Date(lastSkippedAtMs).toISOString() }),
    ...(lastSkippedReason ? { lastSkippedReason } : {}),
    // The raw value is shown either way — including the future one — because the reader needs to see
    // *which* record could not be trusted, not just that something was wrong with the clock.
    ...(lastSuccessAtMs === null && futureSuccessAtMs === null
      ? {}
      : { lastSuccessAt: new Date(lastSuccessAtMs ?? futureSuccessAtMs).toISOString() }),
    // Round 9 P3-B. The unusable instant is deliberately echoed unchanged (no consumer derives a
    // duration from it, and readers expect the recorded value), so the trustworthiness needs its own
    // machine-readable flag instead of asking every reader to compare the date against its own clock.
    ...(futureSuccessAtMs === null ? {} : { lastSuccessInFuture: true }),
    starved: true,
    // `（${pairs}）` only when there is a group to show, and no promise about how many days the
    // window covers: the run log is pruned by entry count (`defaultMaxRunLogs`), not by date, so the
    // reachable span is however many runs fit in that cap — about 5.5 days on the reporting machine.
    notice:
      lastSuccessAtMs === null && futureSuccessAtMs !== null
        ? `上次成功记录的时刻晚于本机时钟，不能当作近期采集：连续跳过 ${skips} 次${pairs ? `（${pairs}）` : ''}`
        : lastSuccessAtMs === null
          ? `可见运行记录内从未采成：连续跳过 ${skips} 次${pairs ? `（${pairs}）` : ''}`
          : `距上次成功采集已超过 24 小时，连续跳过 ${skips} 次${pairs ? `（${pairs}）` : ''}`
  }
}

// Both state files below are keyed by usage source and are ordinary user-writable files, so a key
// outside the closed set is counted but never echoed. `all` is the whole-collector pause the client
// writes and is reportable too. Same shape as #116's `degradedSources` bound and the skip-reason
// closed set — three openings of one proposition, now all three closed.
const reportableSources = new Set([...usageSources, 'all'])

function latestIso(values) {
  let latest = null
  for (const value of values) {
    if (typeof value !== 'string') continue
    if (!Number.isFinite(Date.parse(value))) continue
    if (latest === null || Date.parse(value) > Date.parse(latest)) latest = value
  }
  return latest
}

// Folds unnamed sources into one `other` entry that keeps the count and the latest deadline, so
// folding never makes the report claim a shorter pause than the machine actually has.
function foldUnreportedSources(entries, otherEntry) {
  const named = {}
  const unnamed = []
  for (const [source, value] of entries) {
    if (!value || typeof value !== 'object') continue
    if (reportableSources.has(source)) named[source] = value
    else unnamed.push(value)
  }
  if (unnamed.length > 0) named.other = otherEntry(unnamed)
  return { named, unnamed }
}

function publicServerDeferrals(value) {
  if (!value || typeof value !== 'object') return null
  const { named } = foldUnreportedSources(Object.entries(value), (list) => ({
    resumeNotBefore: latestIso(list.map((entry) => entry.resumeNotBefore)),
    count: list.length
  }))
  return Object.keys(named).length > 0 ? named : null
}

function publicScheduledSync(value) {
  if (value.status === 'invalid') return { status: 'invalid' }
  // The marker set only reaches here through `readScheduledSyncState`, which has already refused
  // a file whose entries are not a known source plus a known reason category, so no free text from
  // the state file can be echoed. A file written before the field exists stays exactly as it
  // looked: absence means "this round recorded nothing about sources", not "nothing failed".
  const degradedSources = Array.isArray(value.degradedSources) ? publicDegradedSources(value.degradedSources) : null
  // G6 step 3: the pruned-scan column. Same shape, so the same projector is reused - the state reader
  // already refused anything off the closed set, and `partialSources` is deliberately kept out of
  // `degradedSources` so a mostly-complete round is never reported as a missing one.
  // Closed-set projection here as well as in `readScheduledSyncState`: a hand-edited file that got
  // past the reader must not inject a free-text reason into a report pasted into an issue. Unknown
  // reasons are counted as `partialOther` (not echoed), the same shape as `degradedSources`.
  const partialSources = Array.isArray(value.partialSources) ? publicPartialSources(value.partialSources) : null
  // Two sources feed one number: the count the round itself recorded for partial lines this skill
  // could not name (`sync.mjs` -> state -> here), and reasons this reader found off the closed set
  // (a hand-edited file, or one written by a future skill whose set differs). Both are counts, so
  // no unknown text is ever echoed, and `complete` answers false for either.
  const partialOther =
    (Number.isSafeInteger(value.partialOther) && value.partialOther > 0 ? value.partialOther : 0) +
    (partialSources?.other ?? 0)
  const collection =
    value.collection && typeof value.collection === 'object' ? publicCollection(value.collection) : null
  // `complete` is absent rather than `false` when the row carries no marker: it answers "was this
  // round watched, and did it lose a source", and a row written before this field existed, or one
  // whose child inherited the terminal, knows neither half. v0.11.0 is the first client release that
  // prints `Partial <source> source: scan gap (…)`: an empty `partialSources` reads "watched, nothing
  // pruned" there, while on v0.10.0 and earlier it means "nobody reported" — the version-capability
  // gate that would separate an empty list from a missing key is still not implemented.
  // Test `complete === false`, not `!complete`.
  return {
    status: value.status,
    source: value.source,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
    ...(value.completedAt ? { completedAt: value.completedAt } : {}),
    ...(Number.isSafeInteger(value.exitCode) ? { exitCode: value.exitCode } : {}),
    ...(degradedSources ? { degradedSources } : {}),
    ...(partialSources ? { partialSources: partialSources.known } : {}),
    ...(partialOther > 0 ? { partialOther } : {}),
    // `complete` now asks both columns: a round that skipped a source outright and a round whose
    // walk passed over items both failed to collect everything, and #117 made the second one exit 0 with
    // an empty `degradedSources`. Absent stays absent when the row carries neither marker, and the
    // `complete === false` (not `!complete`) rule below still holds: no marker means unknown, not
    // incomplete.
    ...(degradedSources || partialSources || partialOther > 0
      ? {
          complete:
            (degradedSources?.length ?? 0) === 0 && (partialSources?.known.length ?? 0) === 0 && partialOther === 0
        }
      : {}),
    ...(collection ? { collection } : {}),
    ...(degradedSources && degradedSources.length > 0
      ? { notice: degradedNotice(degradedSources, partialSources?.known, partialOther) }
      : {}),
    // Pruning on its own still deserves a line, or the only trace of a half-read tree is a key
    // nobody reads. That includes a round whose only partial signal could not be named: the count
    // alone would be invisible to anyone reading the notices.
    ...(!(degradedSources && degradedSources.length > 0) &&
    ((partialSources?.known.length ?? 0) > 0 || partialOther > 0)
      ? { notice: partialNotice(partialSources?.known ?? [], partialOther) }
      : {})
  }
}

// One line for a human reading the report: `status: "success"` with a lost source is precisely the
// claim this wave exists to stop, and the notice is what makes it visible without diffing fields.
function partialNotice(partialSources, partialOther = 0) {
  const names = partialSources.map((entry) => entry.source).join('、')
  const prefix = names ? `定时采集中部分来源被剪枝（有条目未读完）：${names}` : '定时采集中出现剪枝信号'
  return `${prefix}${unnamedPartialText(partialOther)}`
}

// A partial signal this skill could not name still says the walk was cut, so it has to show up in
// the line a human reads - as a count only.
function unnamedPartialText(partialOther) {
  return partialOther > 0 ? `；另有 ${partialOther} 条剪枝信号未能归类` : ''
}

function degradedNotice(degradedSources, partialSources, partialOther = 0) {
  const names = degradedSources.map((entry) => entry.source).join('、')
  // When a round both lost a source outright and passed over items elsewhere, one line has to say both.
  // The two lists are never merged - that would report a mostly-collected source as a missing one -
  // and a source named by both is stated once, with its degraded cause: the dedupe is per name in
  // the notice, not a merge of the columns.
  const pruned = (partialSources || []).filter((entry) => !degradedSources.some((bad) => bad.source === entry.source))
  const prunedText =
    pruned.length > 0 ? `；另有 ${pruned.map((entry) => entry.source).join('、')} 被剪枝（有条目未读完）` : ''
  return `本轮 ${names} 未采完，数据偏低${prunedText}${unnamedPartialText(partialOther)}`
}

function publicPartialSources(entries) {
  const known = []
  let other = 0
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.source !== 'string' || typeof entry.reason !== 'string')
      continue
    if (partialSourceReasons.has(entry.reason)) known.push({ source: entry.source, reason: entry.reason })
    else other += 1
  }
  return { known, other }
}

function publicDegradedSources(entries) {
  return entries
    .filter(
      (entry) =>
        entry && typeof entry === 'object' && typeof entry.source === 'string' && typeof entry.reason === 'string'
    )
    .map((entry) => ({ source: entry.source, reason: entry.reason }))
}

function publicCollection(collection) {
  const summary = {}
  for (const key of ['upserted', 'skipped']) {
    if (Number.isSafeInteger(collection[key]) && collection[key] >= 0) summary[key] = collection[key]
  }
  return Object.keys(summary).length > 0 ? summary : null
}

function publicScheduledRetry(value) {
  if (value.status === 'invalid') return { status: 'invalid' }
  return {
    status: value.status,
    retryAttempt: value.retryAttempt,
    maxAttempts: value.maxAttempts,
    updatedAt: value.updatedAt,
    ...(value.nextRetryAt ? { nextRetryAt: value.nextRetryAt } : {})
  }
}

function hasValue(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function publicHookStatus(hooks) {
  return {
    notifyHandler: hookState(hooks?.notifyHandler),
    codex: hookState(hooks?.codex),
    claudeCode: hookState(hooks?.claudeCode),
    antigravityCli: hookState(hooks?.antigravityCli),
    antigravityIde: hookState(hooks?.antigravityIde),
    antigravity: hookState(hooks?.antigravity)
  }
}

// A version record that exists but cannot be read is reported rather than
// dropped: status is the one command an operator runs when something looks
// wrong, and a silently missing field reads as "no version recorded".
//
// The message keeps the reason and drops the path: a file system error puts
// the absolute path in its message, and status output gets pasted into issues
// and chats, where the account name in that path is not the reader's to see.
export function readClientVersionNotice(stateDir) {
  try {
    return readClientVersionState(stateDir)
  } catch (error) {
    const reason = String(error?.code ?? '').trim() || redactPath(errorMessage(error))
    return { error: `client version state could not be read (${reason})` }
  }
}

// The rule lives in ./redact-path.mjs because notify.mjs records the same class
// of diagnostic into its worker error log, which also gets pasted into issues.
// Re-exported here so existing importers keep working.
export { readUploadBackoff, redactPath }

function hookState(value) {
  return value === 'installed' || value === 'installed-local-history' || value === 'not-installed' || value === 'error'
    ? value
    : 'unknown'
}

// Routing diagnostics are an optional observability file written by the Go
// collector. Status treats them as untrusted input: only the whitelisted
// counter, presence, flag, model and error-category fields reach the output,
// and free text (including a path someone put in an error or note) is
// dropped. A missing file prints "未检测" without touching the filesystem.
const ROUTING_COUNTER_NAMES = new Set([
  'scanned',
  'join-hit',
  'ambiguous',
  'no-msgid',
  'name-invalid',
  'req-missing',
  'noop-same-price',
  'shared-id',
  'class-conflict',
  'renamed',
  'priced-to-unpriced',
  'unpriced-to-priced',
  'group-name',
  'conflict',
  'target-choice-price-delta',
  'pinned',
  'pinned-orphan',
  'orphan-skipped',
  'retired',
  'below-bound',
  'lock-busy',
  'ledger-budget',
  'ledger-truncated',
  'semantics-mismatch',
  'columns-missing',
  'collision-skipped',
  'scoped-skipped',
  'ledger-absent',
  'ledger-unreadable',
  'ledger-owner-mismatch',
  'state-missing',
  'state-lost',
  'state-unreadable',
  'state-unwritable',
  'state-full'
])
const ROUTING_PRESENCE_LEDGERS = new Set(['magpie', 'cc-switch'])
const ROUTING_PRESENCE_VALUES = new Set(['absent', 'unreadable', 'ok'])
const ROUTING_FLAG_NAMES = new Set(['boundsReconstructed', 'watermark-hint', 'state-full'])
const ROUTING_ERROR_CATEGORIES = new Set(['not-found', 'permission', 'parse', 'schema-old', 'busy'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeRoutingModelName(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 160) return null
  for (const char of trimmed) {
    const code = char.codePointAt(0)
    if (code < 0x20 || code === 0x7f) return null
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('~/') || trimmed.startsWith('\\\\')) return null
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return null
  return trimmed
}

function sanitizeRoutingCounts(value) {
  const counts = {}
  if (!isPlainObject(value)) return counts
  for (const [name, count] of Object.entries(value)) {
    if (!ROUTING_COUNTER_NAMES.has(name)) continue
    if (!Number.isSafeInteger(count) || count < 0) continue
    counts[name] = count
  }
  return counts
}

function sanitizeRoutingPresence(value) {
  const presence = {}
  if (!isPlainObject(value)) return presence
  for (const [ledger, state] of Object.entries(value)) {
    if (!ROUTING_PRESENCE_LEDGERS.has(ledger)) continue
    if (typeof state !== 'string' || !ROUTING_PRESENCE_VALUES.has(state)) continue
    presence[ledger] = state
  }
  return presence
}

function sanitizeRoutingFlags(value) {
  const flags = {}
  if (!isPlainObject(value)) return flags
  for (const [name, enabled] of Object.entries(value)) {
    if (!ROUTING_FLAG_NAMES.has(name)) continue
    if (typeof enabled !== 'boolean') continue
    flags[name] = enabled
  }
  return flags
}

function sanitizeRoutingModels(value) {
  if (!Array.isArray(value)) return []
  const models = []
  for (const item of value) {
    const name = safeRoutingModelName(item)
    if (!name || models.includes(name)) continue
    models.push(name)
    if (models.length === 20) break
  }
  return models
}

function sanitizeRoutingErrors(value) {
  if (!Array.isArray(value)) return []
  const errors = []
  for (const item of value) {
    if (typeof item !== 'string' || !ROUTING_ERROR_CATEGORIES.has(item)) continue
    if (!errors.includes(item)) errors.push(item)
  }
  return errors
}

export function readRoutingDiagnostics(stateDir) {
  if (typeof stateDir !== 'string' || stateDir.trim() === '') return { status: '未检测' }
  let document
  try {
    document = JSON.parse(readFileSync(join(stateDir, 'routing-diagnostics.json'), 'utf8'))
  } catch {
    return { status: '未检测' }
  }
  if (!isPlainObject(document) || !isPlainObject(document.endpoints)) return { status: '未检测' }

  let chosen = null
  for (const days of Object.values(document.endpoints)) {
    if (!isPlainObject(days)) continue
    for (const [date, bucket] of Object.entries(days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isPlainObject(bucket)) continue
      const counts = sanitizeRoutingCounts(bucket.counts)
      const presence = sanitizeRoutingPresence(bucket.presence)
      const flags = sanitizeRoutingFlags(bucket.flags)
      const topModels = sanitizeRoutingModels(bucket.topModels)
      const errors = sanitizeRoutingErrors(bucket.errors)
      const hasData =
        Object.keys(counts).length > 0 ||
        Object.keys(presence).length > 0 ||
        Object.keys(flags).length > 0 ||
        topModels.length > 0 ||
        errors.length > 0
      if (!hasData) continue
      const updated = typeof bucket.updatedAt === 'string' ? Date.parse(bucket.updatedAt) : NaN
      const updatedMs = Number.isFinite(updated) ? updated : 0
      if (!chosen || date > chosen.date || (date === chosen.date && updatedMs > chosen.updatedMs)) {
        chosen = { date, updatedMs, counts, presence, flags, topModels, errors }
      }
    }
  }
  if (!chosen) return { status: '未检测' }

  const { counts, presence, flags, topModels, errors } = chosen
  // The two same-named counters across the two stages measure different things
  // (round 38 T-A F6): stage-1 detection counts dedupe-surviving entries, while
  // a stage-2 rename round counts member calls of each class. Spell the unit
  // out on the two output spots so an operator never diffs them across stages.
  const countUnits = {}
  if ('scanned' in counts) {
    countUnits.scanned = '阶段1=检测条目数；阶段2=成员调用数；跨阶段不可直接对比'
  }
  if ('join-hit' in counts) {
    countUnits['join-hit'] = '阶段1=命中条目数；阶段2=命中成员调用数；跨阶段不可直接对比'
  }
  const notices = []
  if (flags['state-full'] === true) notices.push('改名已因状态触顶停止')
  if (flags.boundsReconstructed === true) notices.push('下界是重建的')

  return {
    status: '已检测',
    date: chosen.date,
    counts,
    ...(Object.keys(countUnits).length > 0 ? { countUnits } : {}),
    presence,
    flags,
    ...(topModels.length > 0 ? { topModels } : {}),
    ...(errors.length > 0 ? { errors } : {}),
    ...(notices.length > 0 ? { notices } : {})
  }
}

function runCli() {
  if (printHelpIfRequested(process.argv.slice(2), 'Usage: status.mjs')) return
  const file = configPath()
  if (!existsSync(file)) {
    console.log('TokenBoard is not configured.')
    process.exit(1)
  }

  const config = readConfig()
  const source = typeof config.source === 'string' && config.source.trim() ? config.source : 'all'
  // Mirror resolveStateDir (collector's STATE_DIR || CONFIG_DIR || ~/.tokenboard):
  // a user who only sets TOKENBOARD_STATE_DIR keeps their sync/backoff state
  // there, and status must read the same directory the collector writes.
  const stateDir =
    process.env.TOKENBOARD_STATE_DIR?.trim() || process.env.TOKENBOARD_CONFIG_DIR?.trim() || dirname(file)
  console.log(
    JSON.stringify(
      buildStatus({
        configPath: file,
        config,
        scheduledRetry: readScheduledRetry(file, source),
        scheduledSync: readScheduledSync(source, stateDir),
        recentRuns: collectRecentRunSummary(join(stateDir, 'runs')),
        uploadBackoff: readUploadBackoff(stateDir),
        uploadDeferral: listServerDeferrals({ stateDir }),
        notifyWorkerErrors: readNotifyWorkerErrors(stateDir),
        routing: readRoutingDiagnostics(stateDir),
        client:
          effectiveClientType(config) === 'binary'
            ? readClientStatus({ configDir: process.env.TOKENBOARD_CONFIG_DIR?.trim() || dirname(file) })
            : undefined,
        clientVersion: readClientVersionNotice(stateDir)
      }),
      null,
      2
    )
  )
}

// readClientStatus reports what is actually installed beside the config, for
// a binary install: the client, plus any ccusage an earlier release left
// there. The client's version being null (missing or does not answer) is the
// signal that the install is not what the config claims. The ccusage fields
// are informational only — since S5 nothing installs or reads that copy.
export function readClientStatus({ configDir, platform = process.platform, spawn = spawnSync, exists = existsSync }) {
  const binDir = join(configDir, 'bin')
  const clientPath = join(binDir, binaryFileName(platform))
  const ccusageName = platform === 'win32' ? 'ccusage.exe' : 'ccusage'
  const ccusagePath = join(binDir, ccusageName)
  return {
    present: exists(clientPath),
    // The two binaries answer different flags: tokenboard takes a `version`
    // subcommand, ccusage a `--version` flag.
    version: readVersion(clientPath, spawn, ['version']),
    ccusagePresent: exists(ccusagePath),
    ccusageVersion: readVersion(ccusagePath, spawn, ['--version'])
  }
}

// readVersion runs the file's version command and returns the version token,
// or null when it cannot run or prints nothing usable. The two binaries print
// differently ("tokenboard (go) 1.2.3" and "ccusage 20.0.33"), so the last
// whitespace-separated field is the version in both.
// readUploadBackoff reports the active upload pause. v2 files key the state by
// source; the legacy flat fields still cover every source until their pause
// expires (they are never attributed to one source). Only active pauses are
// reported, and the top-level `pausedUntil` is the latest one across sources so
// a reader that only knows the old shape still sees a meaningful date.
function readUploadBackoff(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, 'upload-backoff.json'), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return null
    const now = Date.now()
    const active = (value) => typeof value === 'string' && Date.parse(value) > now
    const allEntries = []
    const pairs = []
    if (typeof parsed.sources === 'object' && parsed.sources !== null) {
      for (const [source, entry] of Object.entries(parsed.sources)) {
        if (typeof entry !== 'object' || entry === null) continue
        if (!active(entry.pausedUntil)) continue
        const value = {
          pausedUntil: entry.pausedUntil,
          consecutiveFailures: Number.isSafeInteger(entry.consecutiveFailures) ? entry.consecutiveFailures : null
        }
        allEntries.push(value)
        pairs.push([source, value])
      }
    }
    // The aggregate keeps every active pause, named or not, so folding a name away can never make
    // the report claim a shorter pause than the machine has.
    const { named } = foldUnreportedSources(pairs, (list) => ({
      pausedUntil: latestIso(list.map((entry) => entry.pausedUntil)),
      consecutiveFailures: null,
      count: list.length
    }))
    const sources = named
    const legacyActive = active(parsed.pausedUntil)
    const sourceEntries = allEntries
    if (!legacyActive && sourceEntries.length === 0) return null
    // Order by the parsed instant: Go writes RFC3339Nano and would not sort
    // against the collector's toISOString spelling as strings.
    const pausedUntil = [legacyActive ? parsed.pausedUntil : null, ...sourceEntries.map((entry) => entry.pausedUntil)]
      .filter(Boolean)
      .reduce(
        (latest, candidate) => (latest === null || Date.parse(candidate) > Date.parse(latest) ? candidate : latest),
        null
      )
    return {
      pausedUntil,
      consecutiveFailures: Number.isSafeInteger(parsed.consecutiveFailures) ? parsed.consecutiveFailures : null,
      ...(sourceEntries.length > 0 ? { sources } : {})
    }
  } catch {
    return null
  }
}

function readScheduledSync(source, stateDir) {
  const current = readScheduledSyncState(scheduledSyncStatePath(stateDir, source))
  if (current || source === 'all') return current

  // The unsuffixed file is what a `--source all` install writes, so its `source` is
  // always 'all'. Comparing it against a per-source value could never match, which made
  // this fallback dead code and hid the sync state for every non-'all' configuration.
  const legacy = readScheduledSyncState(scheduledSyncStatePath(stateDir))
  if (!legacy || legacy.status === 'invalid') return legacy
  return legacy.source === 'all' || legacy.source === source ? legacy : null
}

function readScheduledRetry(configFile, source = 'all') {
  // Same resolution as the caller: STATE_DIR || CONFIG_DIR || config dir.
  const stateDir =
    process.env.TOKENBOARD_STATE_DIR?.trim() || process.env.TOKENBOARD_CONFIG_DIR?.trim() || dirname(configFile)
  const statePath = scheduledRetryStatePath(stateDir, source)
  const state = readRetryState(statePath)
  if (source === 'all') return state
  const sourceState = isRetryStateForSource(state, source) ? state : null
  const legacyStatePath = scheduledRetryLegacyStatePath(stateDir)
  const legacy = readRetryState(legacyStatePath)
  const legacyState = isRetryStateForSource(legacy, source) ? legacy : null
  return preferRetryState(sourceState, legacyState)
}

function isRetryStateForSource(state, source) {
  return state && (state.status === 'invalid' || state.source === source || state.source === 'all')
}

function preferRetryState(primary, fallback) {
  if (!primary) return fallback
  if (primary.status === 'invalid') return primary
  if (!fallback) return primary
  const primaryUpdatedAt = retryStateUpdatedAt(primary)
  const fallbackUpdatedAt = retryStateUpdatedAt(fallback)
  if (primaryUpdatedAt === null) return fallbackUpdatedAt === null ? primary : fallback
  if (fallbackUpdatedAt === null) return primary
  return fallbackUpdatedAt > primaryUpdatedAt ? fallback : primary
}

function retryStateUpdatedAt(state) {
  if (state.status === 'invalid') return null
  const value = Date.parse(state.updatedAt)
  return Number.isFinite(value) ? value : null
}

function readRetryState(statePath) {
  try {
    const value = JSON.parse(readFileSync(statePath, 'utf8'))
    return isScheduledRetryState(value) ? value : { status: 'invalid' }
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    if (!(error instanceof SyntaxError)) throw error
    return { status: 'invalid' }
  }
}

function isScheduledRetryState(value) {
  return (
    value &&
    typeof value === 'object' &&
    value.schemaVersion === 'tokenboard-scheduled-sync-retry/v1' &&
    typeof value.source === 'string' &&
    value.source.trim().length > 0 &&
    scheduledRetryStatuses.has(value.status) &&
    Number.isSafeInteger(value.retryAttempt) &&
    Number.isSafeInteger(value.maxAttempts) &&
    value.retryAttempt >= 0 &&
    value.maxAttempts > 0 &&
    value.retryAttempt <= value.maxAttempts &&
    isIsoTimestamp(value.updatedAt) &&
    (value.nextRetryAt === undefined || isIsoTimestamp(value.nextRetryAt))
  )
}

const scheduledRetryStatuses = new Set(['deferred', 'retrying', 'completed', 'failed', 'exhausted'])

function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}

if (isMainModule(import.meta.url)) {
  try {
    runCli()
  } catch (error) {
    // Node's uncaught-exception handler prints the throwing source line, and for this
    // script that line can be the config file's contents — including the upload token.
    // Printing only the message keeps the diagnosis and the secret apart. The message
    // itself can still carry an absolute path (an fs EACCES names the directory), so it
    // is redacted before it reaches stderr — status output is pasted into issues.
    console.error(redactPath(errorMessage(error)))
    process.exit(1)
  }
}
