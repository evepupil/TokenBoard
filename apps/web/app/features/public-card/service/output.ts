import { renderUsageCardSvg } from '../svg'
import { localShortDateTime, timezoneOffsetLabel } from '../../../lib/time'
import { getPublicUsageProfile, getPublicUsageProfileCore } from './profile'
import type { ProfileRow } from './types'

export async function getPublicUsageJson(
  db: D1Database,
  slug: string,
  now = new Date(),
  summaryStrict = false,
  preloadedProfile?: ProfileRow
) {
  const profile = await getPublicUsageProfile(db, slug, now, summaryStrict, preloadedProfile)
  return {
    slug: profile.slug,
    displayName: profile.displayName,
    // The full IANA name, unlike the SVG which renders only the offset: a JSON consumer may need
    // to attribute dates itself, and the two surfaces intentionally differ here (see
    // `svg-types.ts`, which explains why the README card keeps the offset only).
    timezone: profile.timezone,
    total: {
      tokens: profile.totalTokens,
      tokensWithoutCacheRead: profile.totalTokensWithoutCacheRead,
      cacheReadRate: profile.totalCacheReadRate,
      costUsd: profile.totalCostUsd,
      costAvailable: profile.totalCostAvailable,
      unpriced: profile.totalUnpriced
    },
    today: {
      tokens: profile.todayTokens,
      tokensWithoutCacheRead: profile.todayTokensWithoutCacheRead,
      cacheReadRate: profile.todayCacheReadRate,
      costUsd: profile.todayCostUsd,
      costAvailable: profile.todayCostAvailable,
      unpriced: profile.todayUnpriced
    },
    month: {
      tokens: profile.monthTokens,
      tokensWithoutCacheRead: profile.monthTokensWithoutCacheRead,
      cacheReadRate: profile.monthCacheReadRate,
      costUsd: profile.monthCostUsd,
      costAvailable: profile.monthCostAvailable,
      unpriced: profile.monthUnpriced
    },
    sourceSplit: profile.sourceSplit,
    topModels: profile.topModels
  }
}

export async function getPublicUsageCard(
  db: D1Database,
  slug: string,
  now = new Date(),
  publicUrl = 'TokenBoard',
  summaryStrict = false,
  preloadedProfile?: ProfileRow
) {
  // The SVG renderer draws configured metrics plus the split all-time / monthly Model Unit Matrix
  // from `cardAllTimeModels` and `cardMonthModels`. Do not compute the JSON-only `sourceSplit` or
  // `topModels` projections on this path.
  const profile = await getPublicUsageProfileCore(db, slug, now, summaryStrict, false, false, true, preloadedProfile)
  return renderUsageCardSvg(
    {
      displayName: profile.displayName,
      publicUrl,
      totalTokens: profile.totalTokens,
      totalTokensWithoutCacheRead: profile.totalTokensWithoutCacheRead,
      totalCacheReadRate: profile.totalCacheReadRate,
      totalCostUsd: profile.totalCostUsd,
      totalCostAvailable: profile.totalCostAvailable,
      totalUnpriced: profile.totalUnpriced,
      monthTokens: profile.monthTokens,
      monthTokensWithoutCacheRead: profile.monthTokensWithoutCacheRead,
      monthCacheReadRate: profile.monthCacheReadRate,
      monthCostUsd: profile.monthCostUsd,
      monthCostAvailable: profile.monthCostAvailable,
      monthUnpriced: profile.monthUnpriced,
      todayTokens: profile.todayTokens,
      todayTokensWithoutCacheRead: profile.todayTokensWithoutCacheRead,
      todayCacheReadRate: profile.todayCacheReadRate,
      todayCostUsd: profile.todayCostUsd,
      todayCostAvailable: profile.todayCostAvailable,
      todayUnpriced: profile.todayUnpriced,
      allTimeModels: profile.cardAllTimeModels,
      allTimeModelCount: profile.allTimeModelCount > 0 ? profile.allTimeModelCount : profile.cardAllTimeModels.length,
      monthModels: profile.cardMonthModels,
      monthModelCount: profile.monthModelCount > 0 ? profile.monthModelCount : profile.cardMonthModels.length,
      // `sourceSplit` is deliberately not passed: `renderUsageCardSvg` never reads it, and the
      // JSON path (`getPublicUsageJson`) is where that data is actually consumed.
      // The card is read from anywhere, so it has to say which day its "今日" covers. Read at
      // the instant of rendering rather than cached, because the offset changes with the season.
      timezoneLabel: timezoneOffsetLabel(profile.timezone, now),
      // The stamp names the aggregates' own instant (when the newest row was read),
      // formatted in the owner's zone — not this render's clock: the numbers above it
      // came from the data, and a stamp that moves every fetch would claim freshness
      // the totals do not have. Preview callers pass no totals at all, so they get no
      // label and the renderer shows nothing.
      updatedAtLabel: localShortDateTime(profile.dataUpdatedAt, profile.timezone)
    },
    profile.publicCardConfig
  )
}
