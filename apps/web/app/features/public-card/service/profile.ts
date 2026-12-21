import { ApiError } from '../../../lib/errors'
import { cacheReadRateFromTotals } from '../../../lib/usage-metrics'
import { normalizeTimezone } from '../../../lib/timezone'
import { localIsoDate } from '../../../lib/time'
import { canShowPublicProfile } from '../../settings/service'
import { parsePublicCardConfig } from '../config'
import type { UsageCardModelSlice } from '../model-matrix'
import { parseCardModels, parseSourceSplit, parseTopModels } from './parse'
import { getPublicTotals } from './totals'
import type { ProfileRow, PublicUsageProfile, PublicUsageProfileCore } from './types'

/**
 * What the entrypoint learns from the slug lookup that keys the public cache. The row is
 * selected once and carries both halves of what a miss then needs: the freshness stamps the
 * cache key hashes, and the profile fields the JSON/SVG builders would otherwise re-read.
 *
 * Structurally a `ProfileRow` plus the stamps, so the visibility row can be handed to the
 * builders as their preloaded profile without a hand-copied field list, and a new required
 * `ProfileRow` field makes the returned literal cover it. The SQL projection is still written
 * by hand and asserted with `first<…>()`, so a new field also has to be added to the SELECT —
 * the type alone cannot check that.
 */
export type PublicUsageVisibility = ProfileRow & {
  updatedAt: string
  usageUpdatedAt: string
  summaryUpdatedAt: string
}

export async function getPublicUsageProfile(
  db: D1Database,
  slug: string,
  now = new Date(),
  summaryStrict = false,
  preloadedProfile?: ProfileRow
): Promise<PublicUsageProfile> {
  // The core carries `userId` so its own queries can bind it; spreading it here would copy
  // that field into the public-facing profile object. Nothing reads it today — the JSON and
  // SVG builders both construct their responses field by field — but TypeScript's excess
  // property checks do not police spreads, so the field would ride along unnoticed until
  // someone serialised the object directly. Strip it at the boundary where "core" ends and
  // "public" begins.
  const {
    userId: _userId,
    modelCount: _modelCount,
    cardAllTimeModels: _cardAllTimeModels,
    cardMonthModels: _cardMonthModels,
    allTimeModelCount: _allTimeModelCount,
    monthModelCount: _monthModelCount,
    ...core
  } = await getPublicUsageProfileCore(db, slug, now, summaryStrict, true, true, false, preloadedProfile)

  return core
}

export async function getPublicUsageProfileCore(
  db: D1Database,
  slug: string,
  now: Date,
  summaryStrict: boolean,
  includeBreakdown = true,
  includeSourceSplit = includeBreakdown,
  includeCardModels = false,
  preloadedProfile?: ProfileRow
): Promise<
  PublicUsageProfileCore &
    Pick<PublicUsageProfile, 'sourceSplit' | 'topModels'> & {
      userId: string
      modelCount: number
      cardAllTimeModels: UsageCardModelSlice[]
      cardMonthModels: UsageCardModelSlice[]
      allTimeModelCount: number
      monthModelCount: number
    }
> {
  // The entrypoint already read this row to decide visibility and key the cache; passing it
  // here skips a second serial round trip on every cache miss. The visible/private check still
  // runs on whichever row was used, so a caller that forgets to pre-check cannot render a
  // private profile. A row for another slug is ignored — the service is a boundary of its own,
  // not just the response layer that normally guards this.
  const profile =
    preloadedProfile && preloadedProfile.slug === slug
      ? preloadedProfile
      : await db
          .prepare(
            `
        SELECT
          user_id as userId,
          slug,
          display_name as displayName,
          timezone,
          public_card_config as publicCardConfig,
          is_public as isPublic
        FROM profiles
        WHERE slug = ?
        LIMIT 1
      `
          )
          .bind(slug)
          .first<ProfileRow>()

  if (!profile || !canShowPublicProfile(Boolean(profile.isPublic))) {
    throw new ApiError('NOT_FOUND', 'Public profile not found', 404)
  }

  const timezone = normalizeTimezone(profile.timezone)
  const today = localIsoDate(now, timezone)
  const monthStart = `${today.slice(0, 8)}01`
  const totals = await getPublicTotals({
    db,
    userId: profile.userId,
    today,
    monthStart,
    summaryStrict,
    includeBreakdown,
    includeSourceSplit,
    includeCardModels
  })

  return {
    userId: profile.userId,
    slug: profile.slug,
    displayName: profile.displayName,
    timezone,
    totalTokens: Number(totals?.totalTokens ?? 0),
    totalTokensWithoutCacheRead: Number(totals?.totalTokensWithoutCacheRead ?? 0),
    totalCacheReadRate: cacheReadRateFromTotals({
      totalTokens: Number(totals?.totalTokens ?? 0),
      totalTokensWithoutCacheRead: Number(totals?.totalTokensWithoutCacheRead ?? 0)
    }),
    totalCostUsd: Number(totals?.totalCostUsd ?? 0),
    todayTokens: Number(totals?.todayTokens ?? 0),
    todayTokensWithoutCacheRead: Number(totals?.todayTokensWithoutCacheRead ?? 0),
    todayCacheReadRate: cacheReadRateFromTotals({
      totalTokens: Number(totals?.todayTokens ?? 0),
      totalTokensWithoutCacheRead: Number(totals?.todayTokensWithoutCacheRead ?? 0)
    }),
    todayCostUsd: Number(totals?.todayCostUsd ?? 0),
    monthTokens: Number(totals?.monthTokens ?? 0),
    monthTokensWithoutCacheRead: Number(totals?.monthTokensWithoutCacheRead ?? 0),
    monthCacheReadRate: cacheReadRateFromTotals({
      totalTokens: Number(totals?.monthTokens ?? 0),
      totalTokensWithoutCacheRead: Number(totals?.monthTokensWithoutCacheRead ?? 0)
    }),
    monthCostUsd: Number(totals?.monthCostUsd ?? 0),
    totalCostAvailable: Boolean(Number(totals?.totalCostAvailable ?? 1)),
    todayCostAvailable: Boolean(Number(totals?.todayCostAvailable ?? 1)),
    monthCostAvailable: Boolean(Number(totals?.monthCostAvailable ?? 1)),
    totalUnpriced: Boolean(Number(totals?.totalUnpriced ?? 0)),
    todayUnpriced: Boolean(Number(totals?.todayUnpriced ?? 0)),
    monthUnpriced: Boolean(Number(totals?.monthUnpriced ?? 0)),
    dataUpdatedAt: totals?.dataUpdatedAt ?? null,
    publicCardConfig: parsePublicCardConfig(profile.publicCardConfig),
    sourceSplit: parseSourceSplit(totals?.sourceSplit),
    topModels: parseTopModels(totals?.topModels),
    modelCount: Number(totals?.modelCount ?? 0),
    cardAllTimeModels: parseCardModels(totals?.cardAllTimeModels, 'cardAllTimeModels'),
    cardMonthModels: parseCardModels(totals?.cardMonthModels, 'cardMonthModels'),
    allTimeModelCount: Number(totals?.allTimeModelCount ?? 0),
    monthModelCount: Number(totals?.monthModelCount ?? 0)
  }
}

export async function assertPublicUsageVisible(db: D1Database, slug: string): Promise<PublicUsageVisibility> {
  const profile = await db
    .prepare(
      `
        SELECT
          profiles.user_id as userId,
          profiles.slug as slug,
          profiles.display_name as displayName,
          profiles.timezone as timezone,
          profiles.public_card_config as publicCardConfig,
          profiles.is_public as isPublic,
          profiles.updated_at as updatedAt,
          user_usage_totals.updated_at as usageUpdatedAt,
          (
            SELECT MAX(daily_usage_summary.updated_at)
            FROM daily_usage_summary
            WHERE daily_usage_summary.user_id = profiles.user_id
          ) as summaryUpdatedAt
        FROM profiles
        LEFT JOIN user_usage_totals ON user_usage_totals.user_id = profiles.user_id
        WHERE slug = ?
        LIMIT 1
      `
    )
    .bind(slug)
    .first<
      Omit<PublicUsageVisibility, 'usageUpdatedAt' | 'summaryUpdatedAt'> & {
        usageUpdatedAt: string | null
        summaryUpdatedAt: string | null
      }
    >()

  if (!profile || !canShowPublicProfile(Boolean(profile.isPublic))) {
    throw new ApiError('NOT_FOUND', 'Public profile not found', 404)
  }

  return {
    userId: profile.userId,
    slug: profile.slug,
    displayName: profile.displayName,
    timezone: profile.timezone,
    publicCardConfig: profile.publicCardConfig ?? null,
    isPublic: profile.isPublic,
    updatedAt: profile.updatedAt,
    usageUpdatedAt: profile.usageUpdatedAt ?? '',
    summaryUpdatedAt: profile.summaryUpdatedAt ?? ''
  }
}
