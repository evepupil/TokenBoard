import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanStateDirPath } from './config.mjs'
import { usageSources } from './usage-sources.mjs'

export const scheduledSyncStateFileName = 'scheduled-sync-state.json'
export const scheduledSyncStateSchemaVersion = 'tokenboard-scheduled-sync/v1'

const scheduledSyncStatuses = new Set(['running', 'success', 'failed', 'deferred'])
// Why a source was lost this round, in categories only. The collector's own message is never
// stored: it embeds absolute session paths (`…/No Pi sessions found: /Users/dev/.pi/…`), and this
// file is printed by `status.mjs`, which gets pasted into issues.
const degradedSourceReasons = new Set(['scan-timeout', 'source-error'])
// G6 step 2: the pruned-scan column. Its `reason` is a join over the same three words the client
// prints, in the client's canonical order, so the closed set is seven strings rather than free text.
// Kept deliberately separate from `degradedSourceReasons`: the two columns answer different questions
// ("delivered nothing" vs "delivered most of it"), and merging them is what would make a partial
// collection read as a missing one.
const partialCategoryWords = ['depth', 'entries', 'rootcut']
const partialSourceReasons = new Set([
  'depth',
  'entries',
  'rootcut',
  'depth|entries',
  'depth|rootcut',
  'entries|rootcut',
  'depth|entries|rootcut'
])

// The closed usage set, so a hand-edited or corrupted file cannot name an arbitrary string as a
// source and have it echoed back.
const degradedSourceNames = new Set(usageSources)
const collectionCountKeys = ['upserted', 'skipped']

export function scheduledSyncStatePath(stateDir, source = 'all') {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new Error('TokenBoard scheduled sync state directory is required')
  }
  // Clean before joining so the writer's symlink check and this path name the same directory:
  // `link/` makes lstat follow the link, and `link/.` survives a check that only trims
  // separators. Matches Go's filepath.Clean.
  const cleanedStateDir = cleanStateDirPath(stateDir.trim())
  const normalizedSource = readRequiredString(source, 'TokenBoard scheduled sync source is required')
  if (normalizedSource === 'all') return join(cleanedStateDir, scheduledSyncStateFileName)
  return join(cleanedStateDir, `scheduled-sync-state.${encodeURIComponent(normalizedSource)}.json`)
}

export function writeScheduledSyncState(input, providedRuntime) {
  // Cleaned here as well as in the path builder: the symlink check below and the write must
  // inspect the same directory, and a scheduled run is the first writer to create it.
  const stateDir = cleanStateDirPath(
    readRequiredString(input?.stateDir, 'TokenBoard scheduled sync state directory is required')
  )
  const source = readRequiredString(input?.source, 'TokenBoard scheduled sync source is required')
  const status = input?.status
  if (!scheduledSyncStatuses.has(status)) {
    throw new Error(`Invalid TokenBoard scheduled sync status: ${String(status)}`)
  }
  const updatedAt = canonicalTimestamp(input?.updatedAt ?? Date.now(), 'updatedAt')
  const startedAt = canonicalTimestamp(input?.startedAt ?? updatedAt, 'startedAt')
  const completedAt =
    input?.completedAt === undefined ? undefined : canonicalTimestamp(input.completedAt, 'completedAt')
  // `undefined` means the caller knows nothing (the `running` row, or a round whose output was
  // never watched). An empty array is a claim: the round was watched and nothing was skipped.
  // Collapsing the two would make "no failures" and "nobody looked" read the same.
  const degradedSources = canonicalDegradedSources(input?.degradedSources)
  const partialSources = canonicalPartialSources(input?.partialSources)
  const collection = canonicalCollectionSummary(input?.collection)
  const runtime = providedRuntime || productionRuntime()
  const path = scheduledSyncStatePath(stateDir, source)
  const state = {
    schemaVersion: scheduledSyncStateSchemaVersion,
    source,
    status,
    startedAt,
    updatedAt,
    ...(completedAt ? { completedAt } : {}),
    ...(input?.exitCode === undefined ? {} : { exitCode: canonicalExitCode(input.exitCode) }),
    ...(typeof input?.error === 'string' && input.error.trim() ? { error: input.error } : {}),
    ...(degradedSources ? { degradedSources } : {}),
    ...(partialSources ? { partialSources } : {}),
    ...(collection ? { collection } : {})
  }

  ensurePrivateStateDir(runtime, stateDir)
  const temporaryPath = `${path}.tmp-${runtime.pid ?? process.pid}-${randomBytes(8).toString('hex')}`
  try {
    runtime.writeFile(temporaryPath, `${JSON.stringify(state)}\n`, { flag: 'wx', mode: 0o600 })
    runtime.rename(temporaryPath, path)
  } catch (error) {
    try {
      runtime.unlink(temporaryPath)
    } catch (cleanupError) {
      if (cleanupError?.code !== 'ENOENT') {
        throw new AggregateError([error, cleanupError], 'TokenBoard scheduled sync state cleanup failed')
      }
    }
    throw error
  }
  return state
}

export function readScheduledSyncState(path, providedRuntime) {
  const runtime = providedRuntime || productionRuntime()
  let value
  try {
    value = JSON.parse(runtime.readFile(path))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    if (error instanceof SyntaxError) return { status: 'invalid' }
    throw error
  }
  return isScheduledSyncState(value) ? value : { status: 'invalid' }
}

export function isScheduledSyncState(value) {
  return (
    value &&
    typeof value === 'object' &&
    value.schemaVersion === scheduledSyncStateSchemaVersion &&
    typeof value.source === 'string' &&
    value.source.trim().length > 0 &&
    scheduledSyncStatuses.has(value.status) &&
    isIsoTimestamp(value.startedAt) &&
    isIsoTimestamp(value.updatedAt) &&
    (value.completedAt === undefined || isIsoTimestamp(value.completedAt)) &&
    (value.exitCode === undefined || Number.isSafeInteger(value.exitCode)) &&
    (value.error === undefined || (typeof value.error === 'string' && value.error.length > 0)) &&
    (value.degradedSources === undefined || isDegradedSourceList(value.degradedSources)) &&
    (value.partialSources === undefined || isPartialSourceList(value.partialSources)) &&
    (value.collection === undefined || isCollectionSummary(value.collection))
  )
}

function ensurePrivateStateDir(runtime, stateDir) {
  if (typeof runtime.mkdir !== 'function' || typeof runtime.chmod !== 'function') {
    throw new Error('TokenBoard scheduled sync state directory setup requires mkdir and chmod operations')
  }
  if (typeof runtime.lstat === 'function') {
    const before = inspectDirectory(runtime.lstat, stateDir)
    if (before?.isSymbolicLink?.()) {
      throw new Error(`TokenBoard scheduled sync state directory must not be a symbolic link: ${stateDir}`)
    }
  }
  runtime.mkdir(stateDir, { recursive: true, mode: 0o700 })
  if (typeof runtime.lstat === 'function') {
    const after = inspectDirectory(runtime.lstat, stateDir)
    if (after?.isSymbolicLink?.()) {
      throw new Error(`TokenBoard scheduled sync state directory must not be a symbolic link: ${stateDir}`)
    }
    if (after && typeof after.isDirectory === 'function' && !after.isDirectory()) {
      throw new Error(`TokenBoard scheduled sync state path is not a directory: ${stateDir}`)
    }
  }
  runtime.chmod(stateDir, 0o700)
}

function inspectDirectory(lstat, stateDir) {
  try {
    return lstat(stateDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function productionRuntime() {
  return {
    pid: process.pid,
    chmod: chmodSync,
    lstat: lstatSync,
    mkdir: mkdirSync,
    readFile: (path) => readFileSync(path, 'utf8'),
    rename: renameSync,
    unlink: unlinkSync,
    writeFile: writeFileSync
  }
}

// A process exit code is 0-255, which is the range `readExitCode` in scheduled-retry.mjs
// already enforces on the same value as it travels back from the retry loop. Validating it
// here keeps the two sides of that contract consistent, and follows this module's existing
// treatment of `status`: an out-of-contract value throws rather than being written or
// silently dropped. A dropped exit code would read as "no exit code recorded", which is
// indistinguishable from a run that never finished.
function canonicalExitCode(value) {
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new Error(`Invalid TokenBoard scheduled sync exit code: ${String(value)}`)
  }
  return value
}

function canonicalDegradedSources(value) {
  if (value === undefined) return null
  if (!Array.isArray(value)) {
    throw new Error('Invalid TokenBoard scheduled sync degraded sources: an array is required')
  }
  // One entry per source, in first-seen order, and a timeout wins over a plain error: a source
  // can fail twice in a round (a daily and a session report) and the more actionable reason is
  // the one worth showing. Unknown properties are dropped rather than rejected, so the raw
  // collector message can never be persisted even if a caller passes it in.
  const reasons = new Map()
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid TokenBoard scheduled sync degraded source: an entry must be an object')
    }
    const source = entry.source
    if (typeof source !== 'string' || !degradedSourceNames.has(source)) {
      throw new Error('Invalid TokenBoard scheduled sync degraded source: not a usage source')
    }
    const reason = entry.reason
    if (typeof reason !== 'string' || !degradedSourceReasons.has(reason)) {
      throw new Error(`Invalid TokenBoard scheduled sync degraded source reason for ${source}`)
    }
    const previous = reasons.get(source)
    if (previous === undefined || (previous === 'source-error' && reason === 'scan-timeout')) {
      reasons.set(source, reason)
    }
  }
  return [...reasons].map(([source, reason]) => ({ source, reason }))
}

// G6 step 2: same shape as the degraded column, separate meaning. A source pruned under two roots
// unions its categories, always joined in `partialCategoryWords` order, so the persisted value is one
// of the seven canonical strings and the reader can hold it to a closed set.
function canonicalPartialSources(value) {
  if (value === undefined) return null
  if (!Array.isArray(value)) {
    throw new Error('Invalid TokenBoard scheduled sync partial sources: an array is required')
  }
  const words = new Map()
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid TokenBoard scheduled sync partial source: an entry must be an object')
    }
    if (typeof entry.source !== 'string' || !degradedSourceNames.has(entry.source)) {
      throw new Error('Invalid TokenBoard scheduled sync partial source: not a usage source')
    }
    if (typeof entry.reason !== 'string' || !partialSourceReasons.has(entry.reason)) {
      throw new Error(`Invalid TokenBoard scheduled sync partial source reason for ${entry.source}`)
    }
    const seen = words.get(entry.source) || new Set()
    for (const word of entry.reason.split('|')) seen.add(word)
    words.set(entry.source, seen)
  }
  return [...words].map(([source, set]) => ({
    source,
    reason: partialCategoryWords.filter((word) => set.has(word)).join('|')
  }))
}

// The per-round collection surface: what the client's own payload says it delivered. `upserted`
// counts rows the server wrote this round, `skipped` counts rows it already had; neither is
// per-source (the payload does not split them, and this wave adds no client protocol field), so
// the pair is the round-level signal that "this machine has delivered nothing for a week" is
// checkable without reading logs.
function canonicalCollectionSummary(value) {
  if (value === undefined) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid TokenBoard scheduled sync collection summary')
  }
  const summary = {}
  for (const key of collectionCountKeys) {
    const count = value[key]
    if (count === undefined) continue
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Invalid TokenBoard scheduled sync collection ${key}`)
    }
    summary[key] = count
  }
  if (Object.keys(summary).length === 0) {
    throw new Error('Invalid TokenBoard scheduled sync collection summary: no counts given')
  }
  if (Object.keys(value).some((key) => !collectionCountKeys.includes(key))) {
    throw new Error('Invalid TokenBoard scheduled sync collection summary: unknown key')
  }
  return summary
}

function isPartialSourceList(value) {
  // Bounded the same way the degraded list is: at most one entry per usage source, exactly two
  // properties, and a reason from the closed set of canonical joins. `status.mjs` echoes these names
  // into a report that gets pasted into issues, so an unbounded or duplicated list is not merely
  // untidy - it is the shape that previously turned a notice into 60 KB of text.
  if (!Array.isArray(value) || value.length > degradedSourceNames.size) return false
  const seen = new Set()
  return value.every((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    if (Object.keys(entry).length !== 2) return false
    if (typeof entry.source !== 'string' || !degradedSourceNames.has(entry.source)) return false
    if (typeof entry.reason !== 'string' || !partialSourceReasons.has(entry.reason)) return false
    if (seen.has(entry.source)) return false
    seen.add(entry.source)
    return true
  })
}

function isDegradedSourceList(value) {
  // The writer dedupes through a Map, so one entry per usage source is the longest list a scheduled
  // round can produce. Holding that bound on the read side is what keeps the report finite:
  // `status.mjs` echoes this array and joins its names into a one-line notice, and its comment
  // argues that nothing free-text can reach the output *because* this reader refused it — an
  // argument that stops being true the moment the list is unbounded or duplicated.
  // An empty list stays valid: it is the writer's claim that the round was watched and nothing was
  // skipped, which is the distinction this field exists to carry.
  if (!Array.isArray(value) || value.length > degradedSourceNames.size) return false
  const seen = new Set()
  return value.every((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    if (Object.keys(entry).length !== 2) return false
    if (typeof entry.source !== 'string' || !degradedSourceNames.has(entry.source)) return false
    if (typeof entry.reason !== 'string' || !degradedSourceReasons.has(entry.reason)) return false
    if (seen.has(entry.source)) return false
    seen.add(entry.source)
    return true
  })
}

function isCollectionSummary(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value)
  if (keys.length === 0 || keys.some((key) => !collectionCountKeys.includes(key))) return false
  return keys.every((key) => Number.isSafeInteger(value[key]) && value[key] >= 0)
}

function readRequiredString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(label)
  return value.trim()
}

function canonicalTimestamp(value, label) {
  const timestamp =
    typeof value === 'number' ? new Date(value) : value instanceof Date ? new Date(value.getTime()) : new Date(value)
  if (!Number.isFinite(timestamp.getTime())) throw new Error(`Invalid TokenBoard scheduled sync ${label}`)
  return timestamp.toISOString()
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}
