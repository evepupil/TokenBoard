import {
  maxUsageModelNameLength,
  snapshotHashPayload,
  snapshotKey,
  uploadIsoDateIssue,
  usageSourceSchema,
  type UsageSnapshot,
  type UsageSnapshotKey
} from '@tokenboard/usage-core'
import type { CollectorConfig } from './config'

type Fetcher = (url: string, init: RequestInit) => Promise<Response>

// 200 snapshots per request (batch C3). The server accepts up to 500 and re-chunks
// internally at 30 records per D1 transaction (plus one derived-aggregate transaction
// per chunk), so the request size changes only the number of round trips: 200-row
// batches were measured on the private Worker (all-changed 1.7 s, all-identical 1.1 s,
// 100-mixed 2.1 s wall, far below the 30 s request timeout).
// Row isolation absorbs a full batch's worth of named rejects: the server names up
// to 32 rows per 400 (maxIngestErrorDetails) and the round budget below covers
// ceil(200/32) rounds, so a pathological source blocks its own rows instead of
// throwing mid-loop — a throw aborts every later batch in the run (other sources'
// data) and feeds the 24h upload pause.
export const snapshotBatchSize = 200
// The server names at most this many rows per 400 response
// (apps/web/app/features/ingest/error-details.ts `maxIngestErrorDetails`).
// Keep in step with that constant: the round budget below is derived from it, and both
// are pinned by literal on the server side too, so a change anywhich way fails a test.
export const maxServerNamedRejects = 32
// Rounds needed to drain one full batch of server-named rows. Beyond this the server is
// misbehaving and the batch fails loudly (rows stay pending either way).
export const maxIsolationRounds = Math.ceil(snapshotBatchSize / maxServerNamedRejects)
const transientFetchAttempts = 3
const defaultRetryDelayMs = 250
const maxRetryDelayMs = 5_000
const defaultRequestTimeoutMs = 30_000
const maxRequestTimeoutMs = 120_000
// The server's `Retry-After` is honoured in-process only up to maxRetryDelayMs; the rest
// travels on the thrown error (see uploadRetryAfterSymbol) so the scheduled runner can
// wait it out across runs. A rate-limited response with no header still names a rate
// window, so it defaults to one minute instead of none.
const defaultRateLimitDeferralMs = 60_000
// Sanity cap on the carried floor. The value rides in a state file and the scheduler
// honours it up to a few minutes; anything past a day is a broken server clock, not an
// instruction, and must not keep the retry chain deferring forever.
export const maxDeferralRetryAfterMs = 24 * 60 * 60 * 1000
const usageDatePattern = /^\d{4}-\d{2}-\d{2}$/
const snapshotHashPattern = /^[a-f0-9]{64}$/
const positiveIntegerPattern = /^[1-9]\d*$/

export type ExistingSnapshotHash = UsageSnapshotKey & {
  snapshotHash: string
}

/**
 * The subset of the input an upload actually delivered (posted, or already
 * present server-side). The cursor acknowledgement reads this instead of the
 * collection: a row dropped for an out-of-window usageDate never reached the
 * server, and clearing its pending entry would lose it for good instead of
 * retrying it once the clock is right.
 *
 * An injected test double that returns a plain object carries no delivery set;
 * the caller then falls back to acknowledging the whole collection, which is
 * what those stubs have always exercised.
 */
export const uploadDeliveredSymbol = Symbol('tokenboard.uploadDelivered')

export function readUploadDelivered(value: unknown): UsageSnapshot[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const delivered = (value as { [uploadDeliveredSymbol]?: UsageSnapshot[] })[uploadDeliveredSymbol]
  return Array.isArray(delivered) ? delivered : undefined
}

// The rows the upload dropped, with the reason. The cursor acknowledgement reads
// this to tell a row that can never be uploaded (an invalid or before-window
// usageDate) from one that is merely too far in the future and will become
// uploadable once the clock catches up: the first may be acknowledged away so it
// is not rescanned forever, the second must stay pending so it is retried.
export const uploadRejectedSymbol = Symbol('tokenboard.uploadRejected')

export type RejectedUploadSnapshot = { snapshot: UsageSnapshot; issue: string }

export function readUploadRejected(value: unknown): RejectedUploadSnapshot[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const rejected = (value as { [uploadRejectedSymbol]?: RejectedUploadSnapshot[] })[uploadRejectedSymbol]
  return Array.isArray(rejected) ? rejected : undefined
}

// The rows the server rejected with a validation detail (`error.details`). They are
// neither delivered nor permanently rejected: they stay pending in the cursor so a
// later run retries them, exactly like a row that never left the machine.
export const uploadBlockedSymbol = Symbol('tokenboard.uploadBlocked')

export type BlockedUploadSnapshot = { snapshot: UsageSnapshot; code: string }

export function readUploadBlocked(value: unknown): BlockedUploadSnapshot[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const blocked = (value as { [uploadBlockedSymbol]?: BlockedUploadSnapshot[] })[uploadBlockedSymbol]
  return Array.isArray(blocked) ? blocked : undefined
}

// The rows the server reported but did not write, with the reason. `stale` means the
// server holds a *newer* measurement for the key (usually this machine's clock went
// backwards) and `unknown` means no explanation at all — an unrecognized future status is
// kept here too, because acknowledging a row the server did not write would discard its
// measurement for good. Like blocked rows they stay pending in the cursor for a later run.
export const uploadWithheldSymbol = Symbol('tokenboard.uploadWithheld')

export type WithheldUploadSnapshot = { snapshot: UsageSnapshot; status: string }

export function readUploadWithheld(value: unknown): WithheldUploadSnapshot[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const withheld = (value as { [uploadWithheldSymbol]?: WithheldUploadSnapshot[] })[uploadWithheldSymbol]
  return Array.isArray(withheld) ? withheld : undefined
}

// The server's own floor between attempts, carried on the thrown error when a run ends on
// a retryable response — or on a transport error that ended a run which saw one earlier.
// The in-process retry cap (5s) is far below the rate-limit windows the server advertises,
// so without this the scheduled runner would keep re-collecting on its own 60s cadence
// regardless of what the server asked for.
export const uploadRetryAfterSymbol = Symbol('tokenboard.uploadRetryAfter')

export function attachUploadRetryAfter<T extends Error>(error: T, retryAfterMs: number | undefined): T {
  // A zero floor means "retry now" and has nothing to defer; the Go client reads it the
  // same way, so neither side records a useless immediate-expiry entry.
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return error
  // The terminal-error path attaches to an error this module did not construct, so the
  // property write must never be able to replace that error: a frozen object or a second
  // attach leaves it unmarked, which only loses the deferral hint, not the failure.
  if (Object.prototype.hasOwnProperty.call(error, uploadRetryAfterSymbol)) return error
  try {
    Object.defineProperty(error, uploadRetryAfterSymbol, {
      configurable: false,
      enumerable: false,
      value: retryAfterMs,
      writable: false
    })
  } catch {
    // Keep the original error as thrown.
  }
  return error
}

export function readUploadRetryAfter(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const value = (error as { [uploadRetryAfterSymbol]?: unknown })[uploadRetryAfterSymbol]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function withDelivered<T extends object>(
  payload: T,
  delivered: UsageSnapshot[],
  rejected: RejectedUploadSnapshot[],
  blocked: BlockedUploadSnapshot[],
  withheld: WithheldUploadSnapshot[]
): T {
  Object.defineProperty(payload, uploadDeliveredSymbol, {
    configurable: false,
    enumerable: false,
    value: delivered,
    writable: false
  })
  Object.defineProperty(payload, uploadRejectedSymbol, {
    configurable: false,
    enumerable: false,
    value: rejected,
    writable: false
  })
  Object.defineProperty(payload, uploadBlockedSymbol, {
    configurable: false,
    enumerable: false,
    value: blocked,
    writable: false
  })
  Object.defineProperty(payload, uploadWithheldSymbol, {
    configurable: false,
    enumerable: false,
    value: withheld,
    writable: false
  })
  return payload
}

export async function uploadSnapshots(
  config: CollectorConfig,
  snapshots: UsageSnapshot[],
  fetcher: Fetcher = fetch,
  options: { now?: Date; stderr?: (line: string) => void; skipSnapshotCheck?: boolean } = {}
): Promise<unknown> {
  // The server rejects a whole batch when any snapshot's usageDate falls outside
  // [minUploadIsoDate, today + 1], and the client cannot retry its way out of that: the
  // date is a property of the row, not of the request. Left in, one such row fails the
  // batch it lands in on every run, and five consecutive non-transient failures pause
  // uploads for 24 hours — a single bad date taking the whole machine offline.
  //
  // Dropping it here is not a silent downgrade: the caller gets the count and the
  // offending dates back through `stderr`, and a snapshot that can never be accepted is
  // not data this run could have delivered.
  const now = options.now ?? new Date()
  const uploadable: UsageSnapshot[] = []
  const rejected: Array<{ snapshot: UsageSnapshot; issue: string }> = []
  for (const snapshot of snapshots) {
    const issue = uploadIsoDateIssue(snapshot.usageDate, now)
    if (issue === null) uploadable.push(snapshot)
    else rejected.push({ snapshot, issue })
  }
  if (rejected.length > 0) {
    for (const { snapshot, issue } of rejected.slice(0, 10)) {
      options.stderr?.(
        `TokenBoard upload: dropping ${snapshot.source} ${snapshot.model} with usageDate ${snapshot.usageDate} (${issue}); the server rejects any batch containing it`
      )
    }
    if (rejected.length > 10) {
      options.stderr?.(`TokenBoard upload: ${rejected.length - 10} more snapshots dropped for the same reason`)
    }
  }

  if (uploadable.length === 0) {
    // Nothing left to send. An empty batch only goes out when the caller had no snapshots
    // at all, so the server's `upserted:0` keeps answering the same way for a genuinely
    // empty run. A run whose only snapshots were rejected sends no batch: posting an
    // empty one would claim a delivery that did not happen.
    const upserted = snapshots.length === 0 ? (await uploadSnapshotBatch(config, [], fetcher)).upserted : 0
    return withDelivered(withRejectionCount({ upserted, skipped: 0 }, rejected.length), [], rejected, [], [])
  }

  let upserted = 0
  let skipped = 0
  let uploaded = false
  const blocked: BlockedUploadSnapshot[] = []
  const withheld: WithheldUploadSnapshot[] = []

  for (const batch of chunkSnapshots(uploadable, snapshotBatchSize)) {
    // `/check` is a pre-filter, not part of the delivery contract. Skipping it posts every
    // row and lets the ingest response say what was already there: the same rows land as
    // `same` outcomes, no writes happen for them, and one round trip per batch disappears.
    const checked = options.skipSnapshotCheck
      ? { snapshots: batch, skipped: 0 }
      : await filterChangedWithIsolation(config, batch, fetcher)
    skipped += checked.skipped

    if (checked.snapshots.length === 0) {
      continue
    }

    const accepted = await uploadBatchWithIsolation(config, checked.snapshots, fetcher, blocked, withheld)
    upserted += accepted.upserted
    skipped += accepted.same
    uploaded = true
  }

  // The empty batch is the keep-alive the server answers with `upserted: 0`; it is posted
  // when nothing needed uploading, which covers both "every snapshot was already there"
  // and the genuinely-empty run handled above.
  if (!uploaded) {
    upserted += (await uploadSnapshotBatch(config, [], fetcher)).upserted
  }

  // A blocked row never reached the server, and a withheld row reached it but was not
  // written without being already-present: neither may be acknowledged. Everything else in
  // `uploadable` did land (posted, or `same`/`protected` on the server).
  const notDelivered = new Set([...blocked.map((entry) => entry.snapshot), ...withheld.map((entry) => entry.snapshot)])
  const delivered = uploadable.filter((snapshot) => !notDelivered.has(snapshot))
  return withDelivered(
    withRejectionCount({ upserted, skipped }, rejected.length),
    delivered,
    rejected,
    blocked,
    withheld
  )
}

// The server can only reject a key it can name. A rejected key is dropped and the
// remaining keys are checked again; its snapshot stays in the upload list (absent from
// `existing` counts as changed) and the ingest isolation decides whether it is blocked.
async function filterChangedWithIsolation(
  config: CollectorConfig,
  snapshots: UsageSnapshot[],
  fetcher: Fetcher
): Promise<{ snapshots: UsageSnapshot[]; skipped: number }> {
  const excluded = new Set<number>()
  let existing: ExistingSnapshotHash[] = []
  for (let round = 0; ; round += 1) {
    const included = snapshots.map((_, index) => index).filter((index) => !excluded.has(index))
    if (included.length === 0) break
    try {
      existing = (
        await fetchExistingSnapshotHashes(
          config,
          included.map((index) => ({
            source: snapshots[index].source,
            usageDate: snapshots[index].usageDate,
            model: snapshots[index].model
          })),
          fetcher
        )
      ).existing
      break
    } catch (error) {
      if (!(error instanceof ValidationRejection) || error.keys.length === 0 || round >= maxIsolationRounds) {
        throw error
      }
      let added = false
      for (const issue of error.keys) {
        const position = included[issue.index]
        if (position !== undefined && !excluded.has(position)) {
          excluded.add(position)
          added = true
        }
      }
      if (!added) throw error
    }
  }
  const hashes = new Map(existing.map((row) => [snapshotKey(row), row.snapshotHash]))
  const changed: UsageSnapshot[] = []
  let skipped = 0
  for (const [index, snapshot] of snapshots.entries()) {
    if (!excluded.has(index) && hashes.get(snapshotKey(snapshot)) === (await snapshotHash(snapshot))) {
      skipped += 1
      continue
    }
    changed.push(snapshot)
  }
  return { snapshots: changed, skipped }
}

// Posts one batch; when the server names rejected rows, removes exactly those and
// re-sends the rest, at most `maxIsolationRounds` times. Rows the server named land in
// `blockedAcc`; rows it did not write but did not reject (`stale`/`unknown` outcomes) land
// in `withheldAcc`; any other error (no usable details, a non-validation failure, rounds
// exhausted) fails the upload as it would have before.
async function uploadBatchWithIsolation(
  config: CollectorConfig,
  snapshots: UsageSnapshot[],
  fetcher: Fetcher,
  blockedAcc: BlockedUploadSnapshot[],
  withheldAcc: WithheldUploadSnapshot[]
): Promise<{ upserted: number; same: number }> {
  let send = snapshots
  for (let round = 0; ; round += 1) {
    try {
      const accepted = await uploadSnapshotBatch(config, send, fetcher)
      // Outcome indexes referred to the array this round posted (`send`, after any blocked
      // removals); uploadSnapshotBatch already re-keyed them to snapshot objects.
      withheldAcc.push(...accepted.withheld)
      return { upserted: accepted.upserted, same: accepted.same }
    } catch (error) {
      if (!(error instanceof ValidationRejection) || error.snapshots.length === 0 || round >= maxIsolationRounds) {
        throw error
      }
      const removed = new Set<number>()
      for (const issue of error.snapshots) {
        if (issue.index >= 0 && issue.index < send.length && !removed.has(issue.index)) {
          removed.add(issue.index)
          blockedAcc.push({ snapshot: send[issue.index], code: issue.code })
        }
      }
      if (removed.size === 0) throw error
      send = send.filter((_, index) => !removed.has(index))
      if (send.length === 0) return { upserted: 0, same: 0 }
    }
  }
}

const maxValidationBodyBytes = 64 * 1024

type ValidationIssue = { index: number; code: string }

// A 400 whose body named the rejected rows. `kind` keeps the pre-existing failure
// wording ("Upload failed with status 400"), which callers classify by string.
class ValidationRejection extends Error {
  constructor(
    readonly kind: 'Upload' | 'Snapshot check',
    readonly status: number,
    readonly snapshots: ValidationIssue[],
    readonly keys: ValidationIssue[]
  ) {
    super(`${kind} failed with status ${status}`)
  }
}

function parseValidationDetailPath(path: unknown): { root: 'snapshots' | 'keys'; index: number } | null {
  if (typeof path !== 'string') return null
  const match = /^(snapshots|keys)\.(\d+)(?:\.[A-Za-z]+)?$/.exec(path)
  if (!match) return null
  return { root: match[1] as 'snapshots' | 'keys', index: Number(match[2]) }
}

// Reads a bounded 400 body and returns the rejection it describes, or null when the
// body carries no usable details (an old server, a proxy, a non-JSON body).
async function parseValidationRejection(
  kind: 'Upload' | 'Snapshot check',
  response: Response
): Promise<ValidationRejection | null> {
  const text = await readBoundedText(response, maxValidationBodyBytes)
  if (text === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(parsed) || !isRecord(parsed.error) || !Array.isArray(parsed.error.details)) return null
  const snapshots: ValidationIssue[] = []
  const keys: ValidationIssue[] = []
  const seen = new Set<string>()
  for (const detail of parsed.error.details) {
    if (!isRecord(detail)) continue
    const resolved = parseValidationDetailPath(detail.path)
    if (!resolved) continue
    const code = typeof detail.code === 'string' && detail.code !== '' ? detail.code : 'invalid-value'
    const dedupeKey = `${resolved.root}|${resolved.index}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    ;(resolved.root === 'snapshots' ? snapshots : keys).push({ index: resolved.index, code })
  }
  if (snapshots.length === 0 && keys.length === 0) return null
  return new ValidationRejection(kind, response.status, snapshots, keys)
}

async function readBoundedText(response: Response, limit: number): Promise<string | null> {
  const body = response.body
  if (!body) {
    try {
      const text = await response.text()
      return text.length <= limit ? text : null
    } catch {
      return null
    }
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  } catch {
    return null
  }
  const joined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(joined)
}

// Only surfaces the count when something was actually dropped, so a clean run's result
// keeps the shape callers have always seen.
function withRejectionCount(result: { upserted: number; skipped: number }, rejected: number) {
  return rejected > 0 ? { ...result, rejectedUsageDates: rejected } : result
}

export async function filterChangedSnapshots(
  snapshots: UsageSnapshot[],
  readExisting: (keys: UsageSnapshotKey[]) => Promise<{ existing: ExistingSnapshotHash[] }>
) {
  const existing = await readExisting(
    snapshots.map((snapshot) => ({
      source: snapshot.source,
      usageDate: snapshot.usageDate,
      model: snapshot.model
    }))
  )
  const hashes = new Map(existing.existing.map((row) => [snapshotKey(row), row.snapshotHash]))
  const changed: UsageSnapshot[] = []
  let skipped = 0

  for (const snapshot of snapshots) {
    if (hashes.get(snapshotKey(snapshot)) === (await snapshotHash(snapshot))) {
      skipped += 1
      continue
    }
    changed.push(snapshot)
  }

  return {
    snapshots: changed,
    skipped
  }
}

export async function snapshotHash(snapshot: UsageSnapshot) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshotHashPayload(snapshot)))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function fetchExistingSnapshotHashes(config: CollectorConfig, keys: UsageSnapshotKey[], fetcher: Fetcher) {
  if (keys.length === 0) {
    return { existing: [] }
  }

  const { response, value, retryAfterMs } = await fetchWithRetries(
    fetcher,
    `${config.endpoint}/check`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.uploadToken}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ keys })
    },
    async (candidate) => {
      if (candidate.status === 400) {
        const rejection = await parseValidationRejection('Snapshot check', candidate)
        if (rejection) throw rejection
      }
      if (isUnsupportedSnapshotCheckResponse(candidate) || !candidate.ok) return undefined
      return parseExistingSnapshotHashResponse(await candidate.json())
    }
  )

  if (isUnsupportedSnapshotCheckResponse(response)) {
    return { existing: [] }
  }

  if (!response.ok) {
    throw attachUploadRetryAfter(new Error(`Snapshot check failed with status ${response.status}`), retryAfterMs)
  }

  return value as { existing: ExistingSnapshotHash[] }
}

function isUnsupportedSnapshotCheckResponse(response: Response) {
  return response.status === 404 || response.status === 405 || response.status === 501
}

async function uploadSnapshotBatch(config: CollectorConfig, snapshots: UsageSnapshot[], fetcher: Fetcher) {
  const { response, value, retryAfterMs } = await fetchWithRetries(
    fetcher,
    config.endpoint,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.uploadToken}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ snapshots })
    },
    async (candidate) => {
      if (candidate.status === 400) {
        const rejection = await parseValidationRejection('Upload', candidate)
        if (rejection) throw rejection
      }
      if (!candidate.ok) return undefined
      return parseUploadResponse(await candidate.json())
    }
  )

  if (!response.ok) {
    throw attachUploadRetryAfter(new Error(`Upload failed with status ${response.status}`), retryAfterMs)
  }

  const parsed = value as ParsedUploadResponse
  if (parsed.outcomes === undefined) {
    // A server writes at most one row per posted one, so a count above the batch is a
    // response the server cannot have produced — and an old-server reply must still
    // leave every row acknowledged only if the count is plausible.
    if (parsed.upserted > snapshots.length) throw new Error('Upload returned invalid response')
    // A server that omits `outcomes` still has to make its counts agree with the batch
    // (the Go client enforces the same rule); only an absent `counts` is skipped over.
    // Without outcomes no row can be named, so a tally of stale/unknown rows cannot be
    // withheld precisely — acknowledging them would discard those measurements, and the
    // only fail-closed answer is to refuse the response and retry the batch. For the same
    // reason a sum short of `received` is refused here even for a status this client does
    // not know (the outcomes branch tolerates that, because there the rows are named).
    if (parsed.counts !== undefined) {
      const counts = parsed.counts
      if (
        counts.received !== snapshots.length ||
        counts.written !== parsed.upserted ||
        counts.written + counts.same + counts.protected + counts.stale + counts.unknown !== counts.received ||
        counts.stale > 0 ||
        counts.unknown > 0
      ) {
        throw new Error('Upload returned invalid response')
      }
      return { upserted: parsed.upserted, withheld: [], same: counts.same }
    }
    return { upserted: parsed.upserted, withheld: [], same: 0 }
  }
  // The outcomes array names every row this batch did not write, so — against a server
  // that emits it — every posted row is accounted for exactly once. Enforcing that
  // closes the one path where a contradictory response could ack a row nobody vouched
  // for: an in-range outcome for one row plus a bogus index for another.
  if (parsed.upserted + parsed.outcomes.length !== snapshots.length) {
    throw new Error('Upload returned invalid response')
  }
  const seen = new Set<number>()
  const withheld: WithheldUploadSnapshot[] = []
  for (const entry of parsed.outcomes) {
    const snapshot = snapshots[entry.index]
    if (snapshot === undefined || seen.has(entry.index)) throw new Error('Upload returned invalid response')
    seen.add(entry.index)
    if (deliveredOutcomeStatuses.has(entry.status)) continue
    withheld.push({ snapshot, status: entry.status })
  }
  // `counts`, when present, must describe the batch this call posted and agree with the
  // row-level outcomes — a tally that is self-consistent but names other statuses than
  // the outcomes would let one row count both as withheld and as skipped. The known
  // statuses may sum to less than `received` when a newer server reports a status this
  // client does not know yet: those rows are still named by `outcomes`, withheld below,
  // and retried, so only an over-count is contradictory here. (The counts-only branch
  // above stays strict: without outcomes no row can be named, so a tally the client
  // cannot account for must refuse the response.)
  let same = 0
  if (parsed.counts !== undefined) {
    const counts = parsed.counts
    if (
      counts.received !== snapshots.length ||
      counts.written !== parsed.upserted ||
      counts.written + counts.same + counts.protected + counts.stale + counts.unknown > counts.received
    ) {
      throw new Error('Upload returned invalid response')
    }
    const tallies = { same: 0, protected: 0, stale: 0, unknown: 0 }
    for (const entry of parsed.outcomes) {
      if (entry.status in tallies) tallies[entry.status as keyof typeof tallies] += 1
    }
    if (
      counts.same !== tallies.same ||
      counts.protected !== tallies.protected ||
      counts.stale !== tallies.stale ||
      counts.unknown !== tallies.unknown
    ) {
      throw new Error('Upload returned invalid response')
    }
    same = counts.same
  }
  return { upserted: parsed.upserted, withheld, same }
}

function chunkSnapshots(snapshots: UsageSnapshot[], size: number) {
  const batches: UsageSnapshot[][] = []
  for (let index = 0; index < snapshots.length; index += size) {
    batches.push(snapshots.slice(index, index + size))
  }
  return batches
}

async function fetchWithRetries<T>(
  fetcher: Fetcher,
  url: string,
  init: RequestInit,
  parseResponse: (response: Response) => Promise<T>
) {
  let lastError: unknown
  let retryAfterFloorMs: number | undefined
  for (let attempt = 0; attempt < transientFetchAttempts; attempt += 1) {
    try {
      const result = await runWithinRequestDeadline(fetcher, url, init, async (response) => {
        if (isRetryableResponse(response)) {
          return { response, parsed: false as const }
        }
        try {
          return {
            response,
            parsed: true as const,
            value: await parseResponse(response)
          }
        } catch (error) {
          if (error instanceof RequestTimeoutError) throw error
          throw new ResponseParsingError(error)
        }
      })
      if (!result.parsed) {
        // Across attempts the strictest report wins (the maximum): the server's recovery
        // instant can move forward but must not be pulled back by a smaller header.
        const floor = readRetryAfterFloorMs(result.response)
        if (floor !== undefined) retryAfterFloorMs = Math.max(floor, retryAfterFloorMs ?? 0)
      }
      if (result.parsed || attempt === transientFetchAttempts - 1) {
        return { ...result, retryAfterMs: result.parsed ? undefined : retryAfterFloorMs }
      }
      await wait(readRetryDelayMs(result.response, attempt))
    } catch (error) {
      if (error instanceof ResponseParsingError) throw error.cause
      lastError = error
      if (attempt < transientFetchAttempts - 1) {
        await wait(readRetryDelayMs(undefined, attempt))
      }
    }
  }
  // A run that ended on a transport error still learned a floor from an earlier
  // rate-limited attempt; dropping it would let the scheduled chain retry before the
  // server asked. The message and type stay the transport error's — only the symbol is
  // added, so transient classification is unchanged.
  if (lastError instanceof Error) attachUploadRetryAfter(lastError, retryAfterFloorMs)
  throw lastError
}

class RequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`TokenBoard request timed out after ${timeoutMs}ms`)
  }
}

class ResponseParsingError extends Error {
  constructor(readonly cause: unknown) {
    super('TokenBoard response parsing failed')
  }
}

async function runWithinRequestDeadline<T>(
  fetcher: Fetcher,
  url: string,
  init: RequestInit,
  consumeResponse: (response: Response) => Promise<T>
) {
  const timeoutMs = readRequestTimeoutMs()
  const controller = new AbortController()
  const detachCallerAbort = forwardAbort(init.signal, controller)
  const timeoutError = new RequestTimeoutError(timeoutMs)
  const timeout = setTimeout(() => controller.abort(timeoutError), timeoutMs)

  try {
    const response = await awaitWithAbort(
      // The upload carries the bearer token. `redirect: 'manual'` stops fetch from
      // replaying the request — and the header — at a Location the server chose; the
      // pricing fetch already refuses redirects the same way. A 3xx then reaches
      // isRetryableResponse as a non-retryable status and surfaces as an error.
      fetcher.call(globalThis, url, { ...init, signal: controller.signal, redirect: 'manual' }),
      controller.signal
    )
    return await awaitWithAbort(consumeResponse(response), controller.signal)
  } finally {
    clearTimeout(timeout)
    detachCallerAbort()
  }
}

function forwardAbort(signal: AbortSignal | null | undefined, controller: AbortController) {
  if (!signal) return () => undefined
  const abort = () => controller.abort(signal.reason)
  if (signal.aborted) {
    abort()
    return () => undefined
  }
  signal.addEventListener('abort', abort, { once: true })
  return () => signal.removeEventListener('abort', abort)
}

function awaitWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    operation.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      }
    )
  })
}

function parseExistingSnapshotHashResponse(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.existing)) {
    throw new Error('Snapshot check returned invalid response')
  }
  const existing = value.existing
  if (!existing.every(isExistingSnapshotHash)) {
    throw new Error('Snapshot check returned invalid response')
  }
  return { existing }
}

function isExistingSnapshotHash(value: unknown): value is ExistingSnapshotHash {
  if (!isRecord(value)) return false
  return (
    isUsageSource(value.source) &&
    isUsageDate(value.usageDate) &&
    isModelName(value.model) &&
    isSnapshotHash(value.snapshotHash)
  )
}

export type UploadCounts = {
  received: number
  written: number
  same: number
  protected: number
  stale: number
  unknown: number
}

type ParsedUploadResponse = {
  upserted: number
  // Every row the server reported as not written, addressed by its index in the posted
  // array — or undefined from an old server that does not emit `outcomes` at all.
  outcomes: Array<{ index: number; status: string }> | undefined
  // Per-status tallies (never `skipped`: that word is the client-side /check pre-filter).
  // Undefined from a server that predates them.
  counts: UploadCounts | undefined
}

// The outcomes that mean "the server already holds this measurement": `same` — the row's
// hash matches the stored one; `protected` — the stored row is a superset (Codex guard).
// Everything else — stale, unknown, a status a newer server adds — keeps the row pending.
const deliveredOutcomeStatuses = new Set(['same', 'protected'])

function parseUploadResponse(value: unknown): ParsedUploadResponse {
  if (!isRecord(value) || !isNonNegativeInteger(value.upserted)) {
    throw new Error('Upload returned invalid response')
  }
  const counts = parseUploadCounts(value.counts)
  // Old servers omit `outcomes` entirely; that is not a contract breakage. Our field
  // shape checks happen here; the index checks need the posted array and live in
  // uploadSnapshotBatch.
  if (value.outcomes === undefined) return { upserted: value.upserted, outcomes: undefined, counts }
  if (!Array.isArray(value.outcomes)) throw new Error('Upload returned invalid response')
  const outcomes: Array<{ index: number; status: string }> = []
  for (const outcome of value.outcomes) {
    if (
      !isRecord(outcome) ||
      !isNonNegativeInteger(outcome.index) ||
      typeof outcome.status !== 'string' ||
      outcome.status === ''
    ) {
      throw new Error('Upload returned invalid response')
    }
    outcomes.push({ index: outcome.index, status: outcome.status })
  }
  return { upserted: value.upserted, outcomes, counts }
}

// `counts` is optional: absent from old servers, and its agreement with the posted batch
// is checked in uploadSnapshotBatch, where the array is known.
function parseUploadCounts(value: unknown): UploadCounts | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error('Upload returned invalid response')
  const fields = ['received', 'written', 'same', 'protected', 'stale', 'unknown'] as const
  const counts = {} as UploadCounts
  for (const field of fields) {
    if (!isNonNegativeInteger(value[field])) throw new Error('Upload returned invalid response')
    counts[field] = value[field]
  }
  return counts
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isUsageSource(value: unknown): value is ExistingSnapshotHash['source'] {
  return usageSourceSchema.safeParse(value).success
}

function isUsageDate(value: unknown): value is string {
  return typeof value === 'string' && usageDatePattern.test(value)
}

function isModelName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxUsageModelNameLength
}

function isSnapshotHash(value: unknown): value is string {
  return typeof value === 'string' && snapshotHashPattern.test(value)
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isRetryableResponse(response: Response) {
  return (
    response.status === 408 ||
    response.status === 429 ||
    response.status === 500 ||
    response.status === 502 ||
    response.status === 503 ||
    response.status === 504
  )
}

function readRetryDelayMs(response: Response | undefined, attempt: number) {
  return readRetryAfterMs(response) ?? readDefaultRetryDelayMs(attempt)
}

function readRetryAfterMs(response: Response | undefined) {
  const header = response?.headers?.get?.('retry-after')
  if (!header) return null
  const seconds = Number.parseFloat(header)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxRetryDelayMs, seconds * 1000)
  }
  const dateMs = Date.parse(header)
  if (!Number.isNaN(dateMs)) {
    return Math.min(maxRetryDelayMs, Math.max(0, dateMs - Date.now()))
  }
  return null
}

// The same header, uncapped (within the sanity cap): what the server asked for, not what
// the in-process retry is willing to sleep.
function readRetryAfterFloorMs(response: Response | undefined) {
  const header = response?.headers?.get?.('retry-after')
  if (header) {
    const seconds = Number.parseFloat(header)
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxDeferralRetryAfterMs, seconds * 1000)
    }
    const dateMs = Date.parse(header)
    if (!Number.isNaN(dateMs)) {
      return Math.min(maxDeferralRetryAfterMs, Math.max(0, dateMs - Date.now()))
    }
  }
  // A rate-limit response without the header still names a window: the server's own
  // ingest limiter advertises one, so a bare 429 is the quota case the retry chain has
  // to back off from, not retry at once.
  if (response?.status === 429) return defaultRateLimitDeferralMs
  return undefined
}

function readDefaultRetryDelayMs(attempt: number) {
  const configured = Number.parseInt(process.env.TOKENBOARD_FETCH_RETRY_DELAY_MS || '', 10)
  const base = Number.isFinite(configured) && configured >= 0 ? configured : defaultRetryDelayMs
  return Math.min(maxRetryDelayMs, base * 2 ** attempt)
}

function readRequestTimeoutMs() {
  const value = process.env.TOKENBOARD_FETCH_TIMEOUT_MS || ''
  if (!positiveIntegerPattern.test(value)) return defaultRequestTimeoutMs
  const configured = Number(value)
  if (!Number.isSafeInteger(configured)) return defaultRequestTimeoutMs
  return Math.min(maxRequestTimeoutMs, configured)
}

function wait(delayMs: number) {
  if (delayMs <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, delayMs))
}
