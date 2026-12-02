import { sha256Hex } from './crypto'
import { ApiError } from './errors'

export type RateLimitPolicy = {
  id: string
  maxRequests: number
  windowSeconds: number
}

export type RateLimitSubject = {
  kind: 'ip' | 'upload-token' | 'user' | 'sync-token'
  value: string
}

export type RateLimitResult = {
  limit: number
  remaining: number
  resetAt: string
}

export const writeRateLimitPolicies = {
  ingest: { id: 'ingest', maxRequests: 120, windowSeconds: 60 },
  ingestIp: { id: 'ingest-ip', maxRequests: 300, windowSeconds: 60 },
  ingestCheck: { id: 'ingest-check', maxRequests: 240, windowSeconds: 60 },
  ingestCheckIp: { id: 'ingest-check-ip', maxRequests: 300, windowSeconds: 60 },
  devicePair: { id: 'device-pair', maxRequests: 20, windowSeconds: 15 * 60 },
  pairingCode: { id: 'pairing-code', maxRequests: 30, windowSeconds: 15 * 60 },
  // The notifications form can send a webhook test, which is an outbound request to a
  // user-supplied URL per POST. Ordinary use is a handful of saves per session, so the ceiling
  // is far above that while still bounding a scripted loop that would otherwise turn this form
  // into an outbound request amplifier.
  notificationsForm: { id: 'notifications-form', maxRequests: 60, windowSeconds: 60 },
  modelPricingSyncInvalidIp: { id: 'model-pricing-sync-invalid-ip', maxRequests: 30, windowSeconds: 15 * 60 },
  modelPricingSyncToken: { id: 'model-pricing-sync-token', maxRequests: 5, windowSeconds: 15 * 60 }
} satisfies Record<string, RateLimitPolicy>

// Read-side policies for the unauthenticated GETs. A cached public response costs
// nothing to serve, but a cache miss — and every 404/private-slug lookup, which is
// `no-store` by policy and so never cached — reaches D1. Without a ceiling anyone
// can turn anonymous traffic into D1 reads; past the ceiling the counter statements
// (a refused upsert plus one read) are the only queries the request makes.
export const readRateLimitPolicies = {
  modelPricingRead: { id: 'model-pricing-read', maxRequests: 120, windowSeconds: 60 },
  // The public alias of the same catalogue. It answers from the Worker cache when it
  // can, and a hit is served before the ceiling on purpose — it costs no D1 read, so
  // there is nothing to bound (the same placement the public card route uses). The
  // ceiling charges every miss: a novel `?cursor=` is a guaranteed miss that reads D1,
  // and a rejected query shape is a guaranteed miss that fails before reading — both
  // are charged, since bounding the path is cheaper than deciding per query.
  // Separate id so the two counters do not spend each other's budget.
  publicModelPricingRead: { id: 'public-model-pricing-read', maxRequests: 120, windowSeconds: 60 },
  publicCardRead: { id: 'public-card-read', maxRequests: 120, windowSeconds: 60 },
  // The shared daily-report page is anonymous by design (the `drr_` id is the capability) and
  // `no-store`, so every request — including one for a well-formed but unknown id — reaches D1.
  // Without a ceiling anyone can turn random ids into unbounded reads, the same hazard the
  // public card and pricing endpoints are capped for.
  publicReportRead: { id: 'public-report-read', maxRequests: 120, windowSeconds: 60 },
  // The leaderboard page and the fragment that swaps in its panel are both public and both
  // `no-store`, and each renders by aggregating the whole summary table for the ranked window.
  // Nothing is cached between requests, so an anonymous visitor can drive that aggregate at
  // will; the board is the heaviest read on the site, so it gets the same ceiling as the other
  // anonymous read paths.
  publicLeaderboardRead: { id: 'public-leaderboard-read', maxRequests: 120, windowSeconds: 60 }
} satisfies Record<string, RateLimitPolicy>

// A stored `reset_at` has to look like the `toISOString()` values this module writes; anything
// else is a damaged row and is repaired by starting a fresh window. The check is not cosmetic:
// `julianday('2040')` reads a bare year as the Julian day number 2040 (roughly 4700 BC), so a
// corrupted future-stamped row would otherwise count as long expired and hand out a free
// reset, while `Date.parse('2040')` reads it as 2040-01-01. The shape is matched exactly — the
// milliseconds and `Z` included — because SQLite's parser tolerates trailing whitespace and
// garbage while `Date.parse` rejects them, and the two sides must not disagree about the same
// stored value. A value that passes the shape but fails `julianday`'s calendar validation
// (month 13, minute 60) yields a NULL comparison, which would skip the guarded update and lock
// the key out until the daily prune — so NULL is its own repair branch, as it was before the
// shape check.
const resetAtIsoShape = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const windowExpiredSql = `api_rate_limits.reset_at IS NULL
          OR NOT (api_rate_limits.reset_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
          OR julianday(api_rate_limits.reset_at) IS NULL
          OR julianday(api_rate_limits.reset_at) <= julianday(?)`

export async function assertRateLimitAvailable(
  db: D1Database,
  input: {
    policy: RateLimitPolicy
    subject: RateLimitSubject
    now?: Date
  }
): Promise<void> {
  validatePolicy(input.policy)

  const now = input.now ?? new Date()
  const key = await rateLimitKey(input.policy.id, input.subject)
  const existing = await db
    .prepare(
      `SELECT count, reset_at as resetAt
       FROM api_rate_limits
       WHERE key = ?
       LIMIT 1`
    )
    .bind(key)
    .first<{ count: number; resetAt: string }>()
  if (existing && Number(existing.count) >= input.policy.maxRequests) {
    const existingResetTimestamp = Date.parse(existing.resetAt)
    if (
      resetAtIsoShape.test(existing.resetAt) &&
      Number.isFinite(existingResetTimestamp) &&
      existingResetTimestamp > now.getTime()
    ) {
      throw rateLimitExceeded(existing.resetAt, now, input.policy.windowSeconds)
    }
  }
}

export async function enforceRateLimit(
  db: D1Database,
  input: {
    policy: RateLimitPolicy
    subject: RateLimitSubject
    now?: Date
  }
): Promise<RateLimitResult> {
  validatePolicy(input.policy)

  const now = input.now ?? new Date()
  const nowIso = now.toISOString()
  const resetAt = new Date(now.getTime() + input.policy.windowSeconds * 1000).toISOString()
  const key = await rateLimitKey(input.policy.id, input.subject)
  // One statement both charges and decides: the `WHERE` on `DO UPDATE` refuses the write once
  // the window holds `maxRequests`, and an upsert whose update is skipped returns no row — so
  // a rejected request costs no write, and an accepted one costs a single round trip. The
  // statement this replaced read the row first and then upserted: two round trips for every
  // accepted request, one read for a rejection. The guard keeps rejections read-only and drops
  // the read from the accepted path; a rejection now pays the refused upsert plus one read,
  // which is what its accurate `Retry-After` costs. The `CASE` windows reset the budget when
  // the stored window has expired, and repair a stored timestamp that is not parseable or not
  // shaped like the ISO strings written here (see `windowExpiredSql`).
  const row = await db
    .prepare(
      `
        INSERT INTO api_rate_limits (key, count, reset_at, updated_at)
        VALUES (?, 1, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          count = CASE
            WHEN ${windowExpiredSql} THEN 1
            ELSE api_rate_limits.count + 1
          END,
          reset_at = CASE
            WHEN ${windowExpiredSql} THEN excluded.reset_at
            ELSE api_rate_limits.reset_at
          END,
          updated_at = excluded.updated_at
        WHERE ${windowExpiredSql}
          OR api_rate_limits.count < ?
        RETURNING count, reset_at as resetAt
      `
    )
    .bind(key, resetAt, nowIso, nowIso, nowIso, nowIso, input.policy.maxRequests)
    .first<{ count: number; resetAt: string }>()

  if (!row) {
    // The guard refused the write, so the stored window is the truth about when the budget
    // returns. One follow-up read buys an accurate `Retry-After` and does not write either.
    const existing = await db
      .prepare(
        `SELECT reset_at as resetAt
         FROM api_rate_limits
         WHERE key = ?
         LIMIT 1`
      )
      .bind(key)
      .first<{ resetAt: string }>()
    throw rateLimitExceeded(existing?.resetAt ?? resetAt, now, input.policy.windowSeconds)
  }

  const count = Number(row.count)
  if (!Number.isFinite(count) || count > input.policy.maxRequests) {
    // Unreachable through the statement above (an accepted upsert writes at most `maxRequests`),
    // but a driver that answers something unexpected must fail closed, not wave the request on.
    throw rateLimitExceeded(row.resetAt ?? resetAt, now, input.policy.windowSeconds)
  }

  return {
    limit: input.policy.maxRequests,
    remaining: input.policy.maxRequests - count,
    resetAt: row.resetAt ?? resetAt
  }
}

function rateLimitExceeded(resetAt: string, now: Date, windowSeconds: number) {
  const resetTimestamp = Date.parse(resetAt)
  const retryAfterSeconds = Number.isFinite(resetTimestamp)
    ? Math.max(1, Math.ceil((resetTimestamp - now.getTime()) / 1000))
    : windowSeconds
  return new ApiError('RATE_LIMITED', `Too many requests. Try again after ${resetAt}.`, 429, {
    'Retry-After': String(retryAfterSeconds)
  })
}

export async function pruneExpiredRateLimits(db: D1Database, now = new Date()) {
  const nowIso = now.toISOString()
  await db
    .prepare(
      `DELETE FROM api_rate_limits
       WHERE julianday(reset_at) IS NULL OR julianday(reset_at) <= julianday(?)`
    )
    .bind(nowIso)
    .run()
}

export function clientIpRateLimitSubject(headers: Headers): RateLimitSubject {
  // Cloudflare overwrites this header at the edge. Do not trust forwarded
  // headers from other proxies; the shared fallback is intentionally fail-safe.
  const cfIp = headers.get('cf-connecting-ip')?.trim()
  if (cfIp) return { kind: 'ip', value: cfIp }

  return { kind: 'ip', value: 'unknown' }
}

async function rateLimitKey(policyId: string, subject: RateLimitSubject) {
  const hash = await sha256Hex(subject.value)
  return `rl:v1:${policyId}:${subject.kind}:${hash}`
}

function validatePolicy(policy: RateLimitPolicy) {
  if (!policy.id || policy.maxRequests < 1 || policy.windowSeconds < 1) {
    throw new Error('Invalid rate limit policy')
  }
}
