import type { UsageSource } from '@tokenboard/usage-core'
import { cacheHitRate, cacheReadRateFromTotals } from '../../../lib/usage-metrics'
import { billableCostSql } from '../../../lib/usage-cost'
import {
  costUnavailableSourcesSql,
  effectiveDailyUsageSummaryWith,
  usageSummaryParam,
  usageSummaryScopeSql
} from '../deduped-daily-usage'
import type { UsageSummary, UsageSummaryInput } from './types'

type SummaryRow = {
  todayTokens: number | null
  todayTokensWithoutCacheRead: number | null
  todayInputTokens: number | null
  todayCacheReadTokens: number | null
  todayCostUsd: number | null
  todayCostAvailable: number | null
  todayUnpriced: number | null
  monthTokens: number | null
  monthTokensWithoutCacheRead: number | null
  monthInputTokens: number | null
  monthCacheReadTokens: number | null
  monthCostUsd: number | null
  monthCostAvailable: number | null
  monthUnpriced: number | null
  lastSyncedAt: string | null
  deviceCount: number | null
  sourceSplit: unknown
}

export async function getUsageSummary(db: D1Database, input: UsageSummaryInput): Promise<UsageSummary> {
  const summary = await db
    .prepare(
      `
        WITH params(user_id, today, month_start) AS (SELECT ?, ?, ?),
        ${effectiveDailyUsageSummaryWith({
          filter: usageSummaryScopeSql({
            userId: usageSummaryParam('userId'),
            usageDateGte: usageSummaryParam('monthStart')
          }),
          summaryStrict: input.summaryStrict
        })},
        month_usage AS (
          SELECT
            effective_daily_usage_summary.*
          FROM effective_daily_usage_summary
          JOIN params ON params.user_id = effective_daily_usage_summary.user_id
          WHERE effective_daily_usage_summary.usage_date >= params.month_start
            AND effective_daily_usage_summary.usage_date < date(params.month_start, '+1 month')
        ),
        source_usage AS (
          SELECT
            source,
            COALESCE(SUM(total_tokens), 0) as total_tokens,
            COALESCE(SUM(total_tokens_without_cache_read), 0) as total_tokens_without_cache_read,
            COALESCE(SUM(input_tokens), 0) as input_tokens,
            COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens
          FROM month_usage
          GROUP BY source
        ),
        -- Scoped to the signed-in user rather than the whole table: the dashboard renders one
        -- user's row, so materialising every user's device list on each render is work that
        -- scales with the platform rather than with the request. A revoked device keeps its
        -- row (revoke only clears its tokens/installation), so the count follows the live
        -- channel: the label says "connected devices", and a device with no active upload
        -- token is not connected.
        device_stats AS (
          SELECT
            MAX(last_synced_at) as lastSyncedAt,
            COUNT(*) as deviceCount
          FROM devices
          WHERE user_id = (SELECT user_id FROM params)
            AND EXISTS (
              SELECT 1 FROM upload_tokens
              WHERE upload_tokens.device_id = devices.id AND upload_tokens.revoked_at IS NULL
            )
        )
        SELECT
          COALESCE(SUM(CASE WHEN month_usage.usage_date = params.today THEN month_usage.total_tokens ELSE 0 END), 0) as todayTokens,
          COALESCE(SUM(CASE WHEN month_usage.usage_date = params.today THEN month_usage.total_tokens_without_cache_read ELSE 0 END), 0) as todayTokensWithoutCacheRead,
          COALESCE(SUM(CASE WHEN month_usage.usage_date = params.today THEN month_usage.input_tokens ELSE 0 END), 0) as todayInputTokens,
          COALESCE(SUM(CASE WHEN month_usage.usage_date = params.today THEN month_usage.cache_read_tokens ELSE 0 END), 0) as todayCacheReadTokens,
          COALESCE(SUM(CASE WHEN month_usage.usage_date = params.today THEN ${billableCostSql({ sourceColumn: 'month_usage.source', costColumn: 'month_usage.cost_usd' })} ELSE 0 END), 0) as todayCostUsd,
          COALESCE(SUM(CASE WHEN month_usage.usage_date = params.today AND month_usage.source IN (${costUnavailableSourcesSql}) THEN 1 ELSE 0 END), 0) = 0 as todayCostAvailable,
          COALESCE(MAX(CASE WHEN month_usage.usage_date = params.today THEN month_usage.unpriced ELSE 0 END), 0) = 1 as todayUnpriced,
          COALESCE(SUM(month_usage.total_tokens), 0) as monthTokens,
          COALESCE(SUM(month_usage.total_tokens_without_cache_read), 0) as monthTokensWithoutCacheRead,
          COALESCE(SUM(month_usage.input_tokens), 0) as monthInputTokens,
          COALESCE(SUM(month_usage.cache_read_tokens), 0) as monthCacheReadTokens,
          COALESCE(SUM(${billableCostSql({ sourceColumn: 'month_usage.source', costColumn: 'month_usage.cost_usd' })}), 0) as monthCostUsd,
          COALESCE(SUM(CASE WHEN month_usage.source IN (${costUnavailableSourcesSql}) THEN 1 ELSE 0 END), 0) = 0 as monthCostAvailable,
          COALESCE(MAX(month_usage.unpriced), 0) = 1 as monthUnpriced,
          device_stats.lastSyncedAt as lastSyncedAt,
          COALESCE(device_stats.deviceCount, 0) as deviceCount,
          (
            SELECT COALESCE(json_group_array(json_object(
              'source', ordered_sources.source,
              'totalTokens', ordered_sources.total_tokens,
              'totalTokensWithoutCacheRead', ordered_sources.total_tokens_without_cache_read,
              'inputTokens', ordered_sources.input_tokens,
              'cacheReadTokens', ordered_sources.cache_read_tokens
            )), '[]')
            FROM (
              SELECT
                source,
                total_tokens,
                total_tokens_without_cache_read,
                input_tokens,
                cache_read_tokens
              FROM source_usage
              ORDER BY total_tokens_without_cache_read DESC, total_tokens DESC
            ) AS ordered_sources
          ) as sourceSplit
        FROM params
        LEFT JOIN month_usage ON month_usage.user_id = params.user_id
        CROSS JOIN device_stats
      `
    )
    .bind(input.userId, input.today, input.monthStart)
    .first<SummaryRow>()
  const sourceSplit = parseSummarySourceSplit(summary?.sourceSplit)

  return {
    todayTokens: Number(summary?.todayTokens ?? 0),
    todayTokensWithoutCacheRead: Number(summary?.todayTokensWithoutCacheRead ?? 0),
    todayCacheReadRate: cacheReadRateFromTotals({
      totalTokens: Number(summary?.todayTokens ?? 0),
      totalTokensWithoutCacheRead: Number(summary?.todayTokensWithoutCacheRead ?? 0)
    }),
    todayCacheHitRate: cacheHitRate({
      inputTokens: Number(summary?.todayInputTokens ?? 0),
      cacheReadTokens: Number(summary?.todayCacheReadTokens ?? 0)
    }),
    todayCostUsd: Number(summary?.todayCostUsd ?? 0),
    todayCostAvailable: Boolean(summary?.todayCostAvailable ?? 1),
    todayUnpriced: Boolean(summary?.todayUnpriced ?? 0),
    monthTokens: Number(summary?.monthTokens ?? 0),
    monthTokensWithoutCacheRead: Number(summary?.monthTokensWithoutCacheRead ?? 0),
    monthCacheReadRate: cacheReadRateFromTotals({
      totalTokens: Number(summary?.monthTokens ?? 0),
      totalTokensWithoutCacheRead: Number(summary?.monthTokensWithoutCacheRead ?? 0)
    }),
    monthCacheHitRate: cacheHitRate({
      inputTokens: Number(summary?.monthInputTokens ?? 0),
      cacheReadTokens: Number(summary?.monthCacheReadTokens ?? 0)
    }),
    monthCostUsd: Number(summary?.monthCostUsd ?? 0),
    monthCostAvailable: Boolean(summary?.monthCostAvailable ?? 1),
    monthUnpriced: Boolean(summary?.monthUnpriced ?? 0),
    lastSyncedAt: summary?.lastSyncedAt ?? null,
    deviceCount: Number(summary?.deviceCount ?? 0),
    sourceSplit: sourceSplit.map((row) => ({
      source: row.source,
      totalTokens: Number(row.totalTokens),
      totalTokensWithoutCacheRead: Number(row.totalTokensWithoutCacheRead),
      cacheReadRate: cacheReadRateFromTotals({
        totalTokens: Number(row.totalTokens),
        totalTokensWithoutCacheRead: Number(row.totalTokensWithoutCacheRead)
      }),
      cacheHitRate: cacheHitRate({
        inputTokens: Number(row.inputTokens ?? 0),
        cacheReadTokens: Number(row.cacheReadTokens ?? 0)
      })
    }))
  }
}

function parseSummarySourceSplit(value: unknown) {
  if (!value) return []
  const parsed = typeof value === 'string' ? JSON.parse(value) : value
  if (!Array.isArray(parsed)) {
    throw new Error('Invalid dashboard summary sourceSplit')
  }
  return parsed.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Invalid dashboard summary sourceSplit item')
    }
    const row = item as Record<string, unknown>
    if (typeof row.source !== 'string') throw new Error('Invalid dashboard summary sourceSplit source')
    return {
      source: row.source as UsageSource,
      totalTokens: Number(row.totalTokens ?? 0),
      totalTokensWithoutCacheRead: Number(row.totalTokensWithoutCacheRead ?? 0),
      inputTokens: Number(row.inputTokens ?? 0),
      cacheReadTokens: Number(row.cacheReadTokens ?? 0)
    }
  })
}
