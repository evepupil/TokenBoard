import { listLeaderboard, type LeaderboardEntry, type LeaderboardQuery } from './queries'
import { leaderboardMetricSchema, leaderboardPeriodSchema } from './schema'
import { usageSummaryStrictMode } from '../usage/deduped-daily-usage'
import { sha256Hex } from '../../lib/crypto'
import { localIsoDate, timezoneOffsetLabel } from '../../lib/time'
import { defaultTimezone } from '../../lib/timezone'
import type { Bindings } from '../../lib/db'

/**
 * How many ranked rows a page asks for. The board is a snapshot of the top of the ranking, not
 * a paginated listing, so the panel states the cap when it is reached rather than letting a
 * viewer below the cut wonder where they landed.
 */
export const leaderboardRowLimit = 50

export type LeaderboardOptions = {
  period?: unknown
  metric?: unknown
  /**
   * The signed-in viewer's user id, used only to flag their own row. It is resolved to a
   * boolean inside the query and never carried into the view, so no internal id reaches a
   * response. `null`/omitted for an anonymous viewer, which flags nobody.
   */
  viewerUserId?: string | null
}

/**
 * A ranked page plus the window it was ranked over.
 *
 * The board spans users, and `daily_usage.usage_date` is stamped by each collector in its own
 * local zone, so two rows labelled `2026-05-01` cover absolute windows 16 hours apart. The
 * ranking still has to choose a boundary; what it must not do is leave the viewer to guess
 * which one it chose. `rangeLabel` and `timezoneLabel` are computed from the same `today` the
 * query is built from, so the caption cannot describe a different window than the one ranked.
 */
export type LeaderboardView = {
  entries: LeaderboardEntry[]
  period: LeaderboardQuery['period']
  metric: LeaderboardQuery['metric']
  /** `2026-05-01` for a daily board, `2026-05` for a monthly one. */
  rangeLabel: string
  timezone: string
  /** `UTC+8`, `UTC-7`, `UTC+5:30` — the offset at this instant, not a fixed one. */
  timezoneLabel: string
  /** The row cap this page was ranked under, so the panel can say when it may be truncated. */
  limit: number
}

export async function getLeaderboard(
  db: D1Database,
  options: LeaderboardOptions = {},
  now = new Date(),
  env: Pick<Bindings, 'TOKENBOARD_USAGE_SUMMARY_STRICT'> = {},
  timezone = defaultTimezone
) {
  const period = leaderboardPeriodSchema.catch('daily').parse(options.period)
  const metric = leaderboardMetricSchema.catch('tokens').parse(options.metric)
  // The board spans users, so it has no single owner timezone; the day boundary follows the
  // *viewer's* zone instead. `daily_usage.usage_date` is stamped by each collector in its own
  // local zone, so a UTC boundary put the whole evening in the Americas on the wrong board and
  // dropped a UTC+ offset's first hours of the month out of "this month" entirely.
  const today = localIsoDate(now, timezone)
  const range =
    period === 'monthly' ? currentMonthRange(today) : { startDate: today, endDateExclusive: addUtcDaysIso(today, 1) }
  const summaryStrict = usageSummaryStrictMode(env)
  const viewerUserId = options.viewerUserId ?? null
  const cache = leaderboardCache()
  const cacheRequest = cache
    ? await leaderboardCacheRequest({ period, metric, timezone, rangeDate: today, summaryStrict, viewerUserId })
    : null
  if (cache && cacheRequest) {
    try {
      const cached = await cache.match(cacheRequest)
      if (cached) return (await cached.json()) as LeaderboardView
    } catch {
      // A cache fault falls through to the database; the board must still render.
    }
  }

  const entries = await listLeaderboard(db, {
    period,
    metric,
    startDate: range.startDate,
    endDateExclusive: range.endDateExclusive,
    limit: leaderboardRowLimit,
    summaryStrict,
    viewerUserId
  })

  const view = {
    entries,
    period,
    metric,
    rangeLabel: period === 'monthly' ? today.slice(0, 7) : today,
    timezone,
    timezoneLabel: timezoneOffsetLabel(timezone, now),
    limit: leaderboardRowLimit
  } satisfies LeaderboardView

  if (cache && cacheRequest) {
    try {
      await cache.put(cacheRequest, leaderboardCacheResponse(view))
    } catch {
      // Storing is best effort; the rendered board above is already the answer.
    }
  }
  return view
}

/**
 * A shared board only moves when someone uploads, yet the pages that render it are `no-store`
 * and recompute the whole aggregate per request — every visitor and every tab click pays the
 * same query. The Worker cache keeps one copy per (window, viewer) for a short window: the
 * board stays live within that window, and the entries are the same object the database path
 * returns, so a cached answer is indistinguishable from a fresh one except for its age.
 *
 * That age is also the privacy window: this is the one public surface whose cached copy is not
 * re-checked per request, so a user who goes private keeps appearing for at most the TTL.
 * Thirty seconds bounds it to what a page load can expose anyway; checking visibility per hit
 * would put the D1 read the cache exists to remove back on every hit.
 */
const leaderboardCacheTtlSeconds = 30

async function leaderboardCacheRequest(input: {
  period: LeaderboardQuery['period']
  metric: LeaderboardQuery['metric']
  timezone: string
  rangeDate: string
  summaryStrict: boolean
  viewerUserId: string | null
}) {
  const url = new URL('https://cache.tokenboard.internal/leaderboard')
  url.searchParams.set('period', input.period)
  url.searchParams.set('metric', input.metric)
  url.searchParams.set('timezone', input.timezone)
  // The ranked window is derived from this date, so crossing midnight has to miss the entry
  // instead of serving yesterday's board until the TTL runs out.
  url.searchParams.set('date', input.rangeDate)
  url.searchParams.set('strict', input.summaryStrict ? '1' : '0')
  // The viewer highlight is the only per-viewer field; hashing keeps the id out of the key.
  if (input.viewerUserId) {
    url.searchParams.set('viewer', (await sha256Hex(input.viewerUserId)).slice(0, 32))
  }
  return new Request(url.toString())
}

function leaderboardCacheResponse(view: LeaderboardView) {
  return new Response(JSON.stringify(view), {
    headers: {
      'content-type': 'application/json',
      'cache-control': `public, max-age=${leaderboardCacheTtlSeconds}`
    }
  })
}

function leaderboardCache() {
  const workerCaches = typeof caches === 'undefined' ? null : (caches as unknown as { default?: Cache })
  return workerCaches?.default ?? null
}

// Plain calendar arithmetic on the viewer's local date string, so the month boundaries are the
// ones that date is in.
function currentMonthRange(today: string) {
  const [year, month] = today.split('-').map(Number)
  const startDate = `${today.slice(0, 8)}01`
  const end = new Date(Date.UTC(year, month, 1))
  return {
    startDate,
    endDateExclusive: end.toISOString().slice(0, 10)
  }
}

function addUtcDaysIso(date: string, days: number) {
  const value = new Date(`${date}T00:00:00.000Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}
