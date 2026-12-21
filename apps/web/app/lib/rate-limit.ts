import { sha256Hex } from './crypto'
import type { Bindings, RateLimiterBinding } from './db'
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
  // The devices form rotates upload tokens (each rotation inserts a token row and its
  // own audit row, and the audit trail is retained for 365 days) and every action
  // writes D1. Ordinary use is a manual submission or two per session, so the ceiling
  // still tests far above that while a scripted loop cannot grow the tables without
  // bound or churn the shared D1 write quota.
  devicesForm: { id: 'devices-form', maxRequests: 30, windowSeconds: 60 },
  // The profile form writes D1 on every save and revalidates the public slug; a person
  // saves it a handful of times per session, so a tight per-user ceiling costs nothing
  // in practice and bounds a scripted loop the same way.
  profileForm: { id: 'profile-form', maxRequests: 20, windowSeconds: 60 },
  // The public-card preview renders a full SVG after a session lookup, and the settings
  // page fires one for each edit. The client debounces typing at 180ms, so a sustained
  // edit burst can approach ~330 requests/min; 240/min leaves headroom for realistic
  // editing while still bounding a scripted loop over the session read and the renderer.
  publicCardPreview: { id: 'public-card-preview', maxRequests: 240, windowSeconds: 60 },
  modelPricingSyncInvalidIp: { id: 'model-pricing-sync-invalid-ip', maxRequests: 30, windowSeconds: 15 * 60 },
  modelPricingSyncToken: { id: 'model-pricing-sync-token', maxRequests: 5, windowSeconds: 15 * 60 }
} satisfies Record<string, RateLimitPolicy>

// Read-side policies for the unauthenticated GETs. A cache hit still pays the
// one constant-cost slug-visibility read the cache key is built from, but no
// counter or aggregate work; a cache miss — and every 404/private-slug lookup, which is
// `no-store` by policy and so never cached — reaches D1. Without a ceiling anyone
// can turn anonymous traffic into unbounded aggregate D1 reads; the ceiling bounds
// those aggregate queries and the responses. Past it, a policy backed by an edge
// rate-limit binding refuses at the edge with no D1 work at all; the D1 fallback
// pays the counter statements (a refused upsert plus one read) per refused request.
// It deliberately does not bound the
// constant per-request point lookup some routes make before the ceiling runs:
// deciding the cache key needs it, and charging cache hits would 429 camo's shared
// egress IP.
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
  // The leaderboard page and the fragment that swaps in its panel are both public. A miss
  // renders by aggregating the whole summary table for the ranked window — the heaviest read
  // on the site — and the 30-second cache hit cannot be decided until the viewer's session is
  // read (the viewer id is part of the key). The ceiling charges every request, hit or miss,
  // so an anonymous visitor cannot drive either path unbounded.
  publicLeaderboardRead: { id: 'public-leaderboard-read', maxRequests: 120, windowSeconds: 60 },
  // Health answers with the live schema probe, which is two D1 reads per request, and the
  // endpoint is anonymous. The ceiling sits far above any real monitoring rate; without it
  // the probe would turn health checks into an unbounded read path.
  healthRead: { id: 'health-read', maxRequests: 120, windowSeconds: 60 }
} satisfies Record<string, RateLimitPolicy>

// A stored `reset_at` has to look like the `toISOString()` values this module writes; anything
// else is a damaged row and is repaired by starting a fresh window. The check is not cosmetic:
// `julianday('2040')` reads a bare year as the Julian day number 2040 (roughly 4700 BC), so a
// corrupted future-stamped row would otherwise count as long expired and hand out a free
// reset, while `Date.parse('2040')` reads it as 2040-01-01. The shape is matched exactly — the
// milliseconds and `Z` included — because SQLite's parser tolerates trailing whitespace while
// `Date.parse` rejects it, and a future value carrying that whitespace must not be a live
// window to one side and a damaged row to the other. The clock fields are bounded to the
// ranges `toISOString()` emits because SQLite normalizes hour 24 into the next day: a
// corrupted `T24:00:01` would parse as a live future instant and lock the key out, while V8
// rejects it. Values that are digit-shaped but calendar-invalid split in two: month 13, day 32
// and month or day 00 yield a NULL comparison, which would skip the guarded update and lock
// the key out until the daily prune — so NULL is its own repair branch, as it was before the
// shape check; days that exist in the digit range but not in their month (`Feb 30`, `Apr 31`)
// are normalized to a nearby date by both parsers instead, so both sides would agree the row is
// a live window if the value were never echoed back — the canonical round-trip comparison
// catches those. Trailing garbage and out-of-range clock fields miss the GLOB instead and are
// repaired by the shape branch. SQLite's text functions stop at an embedded NUL byte, so a
// value like `'…000Z\u0000junk'` would pass the GLOB on its prefix and parse as a live window;
// every `toISOString()` value is exactly 24 ASCII bytes for years 0000–9999, the only range
// that renders four-digit years, so the byte length is checked through a BLOB cast (a TEXT
// `length()` truncates at the NUL too). A clock outside 0000–9999, or a window end that
// crosses the boundary (the last minute of 9999), writes 27-byte values that this branch
// treats as damaged on every request — a limiter reset per request rather than a lockout.
// Both require the system clock to sit at or past the end of the four-digit range and are
// accepted. Finally, the value must be stored with TEXT storage class — every writer relies
// on the column's TEXT affinity — because SQLite would still treat a BLOB of ISO bytes as a
// live window while the probe receives raw bytes.
const resetAtIsoShape = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/
// Exported so the other consumer of `api_rate_limits` — the Better Auth limiter storage in
// `features/auth/rate-limit-storage.ts` — repairs damaged rows by the same rule instead of
// treating a corrupted future-stamped value as a live window. The shape is checked with short
// GLOBs over `substr` windows rather than one 24-character pattern: D1 rejects LIKE/GLOB
// patterns longer than 50 bytes ("pattern too complex"), a limit the node:sqlite test engine
// does not enforce, and GLOB has no alternation, so the 00–23 hour range is spelled as two
// patterns.
export const windowExpiredSql = `api_rate_limits.reset_at IS NULL
          OR typeof(api_rate_limits.reset_at) <> 'text'
          OR length(CAST(api_rate_limits.reset_at AS BLOB)) <> 24
          OR NOT (
            substr(api_rate_limits.reset_at, 1, 11) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T'
            AND (
              substr(api_rate_limits.reset_at, 12, 5) GLOB '[01][0-9]:[0-5][0-9]'
              OR substr(api_rate_limits.reset_at, 12, 5) GLOB '2[0-3]:[0-5][0-9]'
            )
            AND substr(api_rate_limits.reset_at, 17, 8) GLOB ':[0-5][0-9].[0-9][0-9][0-9]Z'
          )
          OR strftime('%Y-%m-%dT%H:%M:%fZ', api_rate_limits.reset_at) <> api_rate_limits.reset_at
          OR julianday(api_rate_limits.reset_at) IS NULL
          OR julianday(api_rate_limits.reset_at) <= julianday(?)`

// Policies that may be counted at the edge. The binding counts per Cloudflare location and
// approximately, so only the ceilings whose purpose is cost — bounding what one location can
// drive into D1 — live there: the anonymous read paths and the two anonymous IP shields.
// The token/user-scoped write ceilings (ingest, ingest check, the notifications webhook
// amplifier) are first-line abuse guards, not read-quota guards, and keep the exact, global
// D1 counter. The 15-minute windows cannot be expressed by the binding at all.
export const edgeRateLimitedPolicyIds = new Set([
  readRateLimitPolicies.modelPricingRead.id,
  readRateLimitPolicies.publicModelPricingRead.id,
  readRateLimitPolicies.publicCardRead.id,
  readRateLimitPolicies.publicReportRead.id,
  readRateLimitPolicies.publicLeaderboardRead.id,
  readRateLimitPolicies.healthRead.id,
  writeRateLimitPolicies.ingestIp.id,
  writeRateLimitPolicies.ingestCheckIp.id
])

// The Workers Rate Limiting binding only offers 10- and 60-second windows. The key names the
// (limit, period) pair: a policy whose ceiling changes stops matching a binding and falls
// back to the D1 counter instead of silently running under someone else's limit.
export const edgeRateLimiterBindings: Record<string, keyof Bindings> = {
  '120/60': 'RATE_LIMIT_120',
  '300/60': 'RATE_LIMIT_300'
}

// Whether every binding the edge policies resolve to is configured. Health surfaces this:
// the D1 fallback is silent by design, so an operator otherwise has no way to see whether a
// deployment is running the edge path or the pre-migration counter it was meant to replace.
export function edgeRateLimitersConfigured(env: Bindings): boolean {
  for (const name of new Set(Object.values(edgeRateLimiterBindings))) {
    const candidate = env[name] as RateLimiterBinding | null | undefined
    if (candidate == null || typeof candidate.limit !== 'function') return false
  }
  return true
}

export function edgeRateLimiter(env: Bindings, policy: RateLimitPolicy): RateLimiterBinding | undefined {
  if (!edgeRateLimitedPolicyIds.has(policy.id) || policy.windowSeconds !== 60) return undefined
  const name = edgeRateLimiterBindings[`${policy.maxRequests}/${policy.windowSeconds}`]
  if (name === undefined) return undefined
  const candidate = env[name] as RateLimiterBinding | null | undefined
  return candidate != null && typeof candidate.limit === 'function' ? candidate : undefined
}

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
      existingResetTimestamp > now.getTime() &&
      // A value that parses but does not round-trip (`Feb 30`, `Apr 31`, …) is normalized to a
      // nearby instant by both parsers; only the canonical echo is a window this module wrote.
      new Date(existingResetTimestamp).toISOString() === existing.resetAt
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

// The request-facing entry point. A policy with a binding is counted at the edge: the count
// is per Cloudflare location and approximate, but a burst reaches one location, and the
// ceiling exists to bound what that location can drive into D1 — the reads the counter
// itself used to cost are gone. A policy without one (the 15-minute windows, or a
// deployment whose config predates its binding) keeps the exact D1 counter, so behaviour
// never degrades to uncapped.
export async function enforceRequestRateLimit(
  env: Bindings,
  input: {
    policy: RateLimitPolicy
    subject: RateLimitSubject
    now?: Date
    /**
     * Keeps the ceiling on the Workers Rate Limiting binding and skips the D1 counter
     * fallback. The health endpoint uses it: the fallback writes to the very database the
     * endpoint reports on, so a database that is down would turn the diagnostic into a 500
     * — the one answer the endpoint exists to give — and a health check would become a
     * write path. Without the binding the route is left uncapped instead: the private
     * target's config is checked by check-production-config.mjs, but the tracked
     * `wrangler.jsonc` that Workers Builds deploys is not, so an upstream config that lost
     * the bindings would leave this route without a ceiling rather than with a writer.
     */
    edgeOnly?: boolean
  }
): Promise<RateLimitResult> {
  const now = input.now ?? new Date()
  const limiter = edgeRateLimiter(env, input.policy)
  if (!limiter) {
    if (input.edgeOnly) {
      return {
        limit: input.policy.maxRequests,
        remaining: input.policy.maxRequests,
        resetAt: new Date(now.getTime() + input.policy.windowSeconds * 1000).toISOString()
      }
    }
    return enforceRateLimit(env.DB, { policy: input.policy, subject: input.subject, now })
  }
  validatePolicy(input.policy)
  const key = await rateLimitKey(input.policy.id, input.subject)
  const { success } = await limiter.limit({ key })
  // The binding does not report counts or a reset instant. A refusal is near the end of the
  // current window, so Retry-After advertises the whole window — the same figure the
  // collector assumes for a bare 429 (60 seconds).
  const resetAt = new Date(now.getTime() + input.policy.windowSeconds * 1000).toISOString()
  if (!success) {
    throw rateLimitExceeded(resetAt, now, input.policy.windowSeconds)
  }
  return { limit: input.policy.maxRequests, remaining: 0, resetAt }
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
