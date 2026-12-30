import { listLeaderboard, type LeaderboardEntry, type LeaderboardQuery } from './queries'
import { leaderboardMetricSchema, leaderboardPeriodSchema } from './schema'
import { usageSummaryStrictMode } from '../usage/deduped-daily-usage'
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
   * The signed-in viewer's user id. It is used to look up their own slug so their row can be
   * flagged, and it stays inside this request: the ranked body carries no viewer at all, and the
   * flag that reaches the page is a boolean. `null`/omitted for an anonymous viewer, which flags
   * nobody.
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
    ? leaderboardCacheRequest({ period, metric, timezone, rangeDate: today, summaryStrict })
    : null
  if (cache && cacheRequest) {
    try {
      const cached = await cache.match(cacheRequest)
      if (cached) {
        // The stored body is the same for every visitor; only the highlight below is theirs.
        const view = (await cached.json()) as LeaderboardView
        return decorateForViewer(view, await readViewerSlug(db, viewerUserId))
      }
    } catch {
      // A cache fault falls through to the database; the board must still render.
    }
  }

  // The ranked window and the viewer's own profile row are independent reads, so they run
  // together: the slug only has to be in hand before the highlight is applied, not before the
  // board exists.
  const [entries, viewerSlug] = await Promise.all([
    listLeaderboard(db, {
      period,
      metric,
      startDate: range.startDate,
      endDateExclusive: range.endDateExclusive,
      limit: leaderboardRowLimit,
      summaryStrict
    }),
    readViewerSlug(db, viewerUserId)
  ])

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
      // Written before the decoration, and the decoration copies rather than mutates, so what
      // lands in the shared entry is a board with nobody flagged.
      await cache.put(cacheRequest, leaderboardCacheResponse(view))
    } catch {
      // Storing is best effort; the rendered board above is already the answer.
    }
  }
  return decorateForViewer(view, viewerSlug)
}

/**
 * A shared board only moves when someone uploads, yet the pages that render it are `no-store`
 * and recompute the whole aggregate per request — every visitor and every tab click pays the
 * same query. The Worker cache keeps one copy per (period, metric, viewer timezone, window,
 * summary mode) for a short window: the board stays live within that window, and what it holds is
 * exactly the body the database path returns, so a cached answer is indistinguishable from a
 * fresh one except for its age.
 *
 * The viewer is not part of that key, and that is the whole point of resolving the highlight
 * after the cache instead of inside the ranked statement. A viewer-specific body is a
 * viewer-specific key: each signed-in visitor used to re-aggregate the entire ranked window once
 * per TTL, so the heaviest read on the site scaled with the number of people looking at it
 * rather than with how often the data moves. Flagging the caller's row afterwards costs one
 * primary-key lookup on their own profile, on the hit path as well as the miss path.
 *
 * That age is also the privacy window: this is the one public surface whose cached copy is not
 * re-checked per request, so a user who goes private keeps appearing for at most the TTL. Sharing
 * the entry across viewers does not widen that bound — it has always been the age of the entry a
 * viewer is served, and the lifetime below is unchanged. Thirty seconds bounds it to what a page
 * load can expose anyway; checking visibility per hit would put the D1 read the cache exists to
 * remove back on every hit.
 */
const leaderboardCacheTtlSeconds = 30

function leaderboardCacheRequest(input: {
  period: LeaderboardQuery['period']
  metric: LeaderboardQuery['metric']
  timezone: string
  rangeDate: string
  summaryStrict: boolean
}) {
  const url = new URL('https://cache.tokenboard.internal/leaderboard')
  url.searchParams.set('period', input.period)
  url.searchParams.set('metric', input.metric)
  url.searchParams.set('timezone', input.timezone)
  // The ranked window is derived from this date, so crossing midnight has to miss the entry
  // instead of serving yesterday's board until the TTL runs out.
  url.searchParams.set('date', input.rangeDate)
  url.searchParams.set('strict', input.summaryStrict ? '1' : '0')
  // No viewer: the body this key addresses flags nobody, which is what makes one entry serve
  // every visitor. See the note above on why the highlight moved out of the statement.
  return new Request(url.toString())
}

/**
 * Flags the caller's own row, outside the cache.
 *
 * At any instant a slug names exactly one profile — `profiles.user_id` is the primary key and
 * `profiles.slug` is unique, both pinned against the real schema in
 * `service.viewer.sqlite.test.ts` — so this matches one row, never a set. It is not, however, the
 * same identity the statement used to compare: `slug` is user-editable and the cached body can be
 * a TTL old. Inside that window a rename moves the highlight — the viewer who renamed gets no flag,
 * and whoever claims the released slug gets the flag on the row the body still labels with the old
 * slug. Both are pinned in `service.viewer.sqlite.test.ts`: `a rename loses the highlight for one
 * entry lifetime and no longer` and `a slug claimed inside the window takes the flag on the stale
 * row` show the drift and its end, and the length of that end is held by
 * `keeps the 30 second freshness window on the shared entry` — the rename cases stand in for expiry
 * by clearing the entry, so on their own they do not read `leaderboardCacheTtlSeconds`. Neither case
 * discloses anything the board does not already show publicly. Comparing `user_id` inside the
 * statement was immune to renames; that immunity is the price of the shared entry, taken on purpose.
 *
 * The old statement's answer for every kind of viewer is pinned too, including the ones it flagged
 * nobody for: a private or opted-out profile has no row on a board that only ranks public
 * participants.
 *
 * Returns a copy. The caller hands the undecorated view to the cache, and a shared entry must not
 * be able to pick up the first reader's highlight.
 */
function decorateForViewer(view: LeaderboardView, viewerSlug: string | null): LeaderboardView {
  if (!viewerSlug) return view
  let flagged = false
  const entries = view.entries.map((entry) => {
    if (entry.slug !== viewerSlug) return entry
    flagged = true
    return { ...entry, isCurrentViewer: true }
  })
  return flagged ? { ...view, entries } : view
}

/**
 * The caller's slug, which is all the highlight needs. `null` for an anonymous visitor, who is not
 * flagged and costs no read at all. A signed-in visitor with no profile row gets `null` too: only
 * the authenticated boundaries create one, and this page is public.
 *
 * A failed read is `null` as well, and that is the degradation contract: the flag is decoration, so
 * losing it must not lose the board. Without the catch this one read could take `cache.put` down
 * with it on a miss — the aggregated body was computed and thrown away, and the next viewer
 * re-aggregated it — while on a hit its rejection was swallowed by the cache block, which reads as a
 * cache fault and falls through to the very aggregate the cache exists to avoid.
 *
 * This is a second read of the viewer's own `profiles` row: the routes already read that row for
 * their timezone, through `resolveViewerTimezone`, which delegates to the settings feature's
 * `getProfileTimezoneSettings`. Folding the two into one `SELECT timezone, slug` therefore costs
 * either extending that accessor (outside this wave's files) or replicating here what it owns — the
 * `COALESCE(timezone_source, 'default')` fallback and the NOT_FOUND it throws for a missing profile,
 * which is precisely what lets a signed-in visitor without a profile row still see this page. One
 * indexed single-row read is the cheaper price than a second owner for that query, so it stays
 * separate on purpose.
 */
async function readViewerSlug(db: D1Database, viewerUserId: string | null): Promise<string | null> {
  if (!viewerUserId) return null
  try {
    const row = await db
      .prepare('SELECT slug FROM profiles WHERE user_id = ? LIMIT 1')
      .bind(viewerUserId)
      .first<{ slug: string | null }>()
    return row?.slug ?? null
  } catch (error) {
    // Degraded to no highlight, as the contract above requires — but not silently. At most one read
    // fails per request, so this cannot flood, and the alternative is an invisible permanent loss:
    // if `slug` stops being readable (a migration, a permission gap) every signed-in viewer loses the
    // 「我」marker while the board itself renders and caches normally, and no surface shows that.
    // The viewer's id is deliberately absent: a Worker log is not where it belongs.
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(
      'TokenBoard leaderboard: the viewer profile read failed, showing the board without the ' +
        `own-row highlight: ${reason}`
    )
    return null
  }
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
