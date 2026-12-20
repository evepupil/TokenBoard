import { cacheHitRate, cacheReadRateFromTotals } from '../../lib/usage-metrics'
import { costUnavailableSourcesSql } from '../../lib/usage-cost'
import { effectiveDailyUsageSummaryWith, usageSummaryScopeSql, usageSummaryValue } from '../usage/deduped-daily-usage'
import type { DailyTokenReport } from './adapters'

type ReportTotalsRow = {
  totalTokens: number | null
  totalTokensWithoutCacheRead: number | null
  inputTokens: number | null
  cacheReadTokens: number | null
  costUsd: number | null
  sessionCount: number | null
  unpriced: number | null
  sourceSplit: unknown
  topModels: unknown
}

export async function getDailyTokenReport(input: {
  db: D1Database
  userId: string
  displayName: string
  reportDate: string
  timezone: string
  dashboardUrl: string
  summaryStrict?: boolean
}): Promise<DailyTokenReport> {
  const totals = await readReportTotals(input)
  const sourceSplit = parseReportArray(totals?.sourceSplit, 'sourceSplit', parseSourceSplitItem)
  const topModels = parseReportArray(totals?.topModels, 'topModels', parseTopModelItem)

  return {
    displayName: input.displayName,
    reportDate: input.reportDate,
    timezone: input.timezone,
    dashboardUrl: input.dashboardUrl,
    totalTokens: Number(totals?.totalTokens ?? 0),
    totalTokensWithoutCacheRead: Number(totals?.totalTokensWithoutCacheRead ?? 0),
    cacheHitRate: cacheHitRate({
      inputTokens: Number(totals?.inputTokens ?? 0),
      cacheReadTokens: Number(totals?.cacheReadTokens ?? 0)
    }),
    cacheReadRate: cacheReadRateFromTotals({
      totalTokens: Number(totals?.totalTokens ?? 0),
      totalTokensWithoutCacheRead: Number(totals?.totalTokensWithoutCacheRead ?? 0)
    }),
    costUsd: Number(totals?.costUsd ?? 0),
    unpriced: Number(totals?.unpriced ?? 0) !== 0,
    sessionCount: Number(totals?.sessionCount ?? 0),
    sourceSplit: sourceSplit.map((row) => ({
      source: row.source,
      totalTokens: row.totalTokens,
      totalTokensWithoutCacheRead: row.totalTokensWithoutCacheRead,
      inputTokens: row.inputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheHitRate: cacheHitRate({
        inputTokens: Number(row.inputTokens ?? 0),
        cacheReadTokens: Number(row.cacheReadTokens ?? 0)
      }),
      cacheReadRate: cacheReadRateFromTotals({
        totalTokens: row.totalTokens,
        totalTokensWithoutCacheRead: row.totalTokensWithoutCacheRead
      })
    })),
    topModels: topModels.map((row) => ({
      model: row.model,
      totalTokens: row.totalTokens,
      totalTokensWithoutCacheRead: row.totalTokensWithoutCacheRead,
      inputTokens: row.inputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheHitRate: cacheHitRate({
        inputTokens: Number(row.inputTokens ?? 0),
        cacheReadTokens: Number(row.cacheReadTokens ?? 0)
      }),
      cacheReadRate: cacheReadRateFromTotals({
        totalTokens: row.totalTokens,
        totalTokensWithoutCacheRead: row.totalTokensWithoutCacheRead
      }),
      costUsd: row.costUsd,
      sourceSplit: row.sourceSplit,
      unpriced: row.unpriced
    }))
  }
}

function readReportTotals(input: { db: D1Database; userId: string; reportDate: string; summaryStrict?: boolean }) {
  return input.db
    .prepare(
      `
        WITH ${effectiveDailyUsageSummaryWith({
          filter: usageSummaryScopeSql({
            userId: usageSummaryValue.bind(),
            usageDate: usageSummaryValue.bind()
          }),
          summaryStrict: input.summaryStrict
        })},
        aggregate_usage AS (
          SELECT
            source,
            model,
            COALESCE(SUM(total_tokens), 0) as total_tokens,
            COALESCE(SUM(total_tokens_without_cache_read), 0) as total_tokens_without_cache_read,
            COALESCE(SUM(input_tokens), 0) as input_tokens,
            COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens,
            COALESCE(SUM(CASE
              WHEN source IN (${costUnavailableSourcesSql}) THEN 0
              ELSE cost_usd
            END), 0) as cost_usd,
            COALESCE(SUM(session_count), 0) as session_count,
            COALESCE(MAX(unpriced), 0) as unpriced
          FROM effective_daily_usage_summary
          GROUP BY source, model
        ),
        source_usage AS (
          SELECT
            source,
            COALESCE(SUM(total_tokens), 0) as total_tokens,
            COALESCE(SUM(total_tokens_without_cache_read), 0) as total_tokens_without_cache_read,
            COALESCE(SUM(input_tokens), 0) as input_tokens,
            COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens
          FROM aggregate_usage
          GROUP BY source
        ),
        model_usage AS (
          SELECT
            model_totals.model,
            model_totals.total_tokens,
            model_totals.total_tokens_without_cache_read,
            model_totals.input_tokens,
            model_totals.cache_read_tokens,
            model_totals.cost_usd,
            model_totals.unpriced,
            (
              SELECT json_group_array(json_object('source', ordered_model_sources.source))
              FROM (
                SELECT source
                FROM aggregate_usage AS model_sources
                WHERE model_sources.model = model_totals.model
                ORDER BY source ASC
              ) AS ordered_model_sources
            ) as source_split
          FROM (
            SELECT
              model,
              COALESCE(SUM(total_tokens), 0) as total_tokens,
              COALESCE(SUM(total_tokens_without_cache_read), 0) as total_tokens_without_cache_read,
              COALESCE(SUM(input_tokens), 0) as input_tokens,
              COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens,
              COALESCE(SUM(cost_usd), 0) as cost_usd,
              COALESCE(MAX(unpriced), 0) as unpriced
            FROM aggregate_usage
            GROUP BY model
          ) AS model_totals
        )
        SELECT
          COALESCE(SUM(aggregate_usage.total_tokens), 0) as totalTokens,
          COALESCE(SUM(aggregate_usage.total_tokens_without_cache_read), 0) as totalTokensWithoutCacheRead,
          COALESCE(SUM(aggregate_usage.input_tokens), 0) as inputTokens,
          COALESCE(SUM(aggregate_usage.cache_read_tokens), 0) as cacheReadTokens,
          COALESCE(SUM(aggregate_usage.cost_usd), 0) as costUsd,
          COALESCE(SUM(aggregate_usage.session_count), 0) as sessionCount,
          COALESCE(MAX(aggregate_usage.unpriced), 0) as unpriced,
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
          ) as sourceSplit,
          (
            SELECT COALESCE(json_group_array(json_object(
              'model', ordered_models.model,
              'totalTokens', ordered_models.total_tokens,
              'totalTokensWithoutCacheRead', ordered_models.total_tokens_without_cache_read,
              'inputTokens', ordered_models.input_tokens,
              'cacheReadTokens', ordered_models.cache_read_tokens,
              'costUsd', ordered_models.cost_usd,
              'unpriced', ordered_models.unpriced,
              'sourceSplit', json(ordered_models.source_split)
            )), '[]')
            FROM (
              SELECT
                model,
                total_tokens,
                total_tokens_without_cache_read,
                input_tokens,
                cache_read_tokens,
                cost_usd,
                unpriced,
                source_split
              FROM model_usage
              ORDER BY total_tokens_without_cache_read DESC, total_tokens DESC
              LIMIT 5
            ) AS ordered_models
          ) as topModels
        FROM aggregate_usage
      `
    )
    .bind(...reportBindings(input))
    .first<ReportTotalsRow>()
}

function reportBindings(input: { userId: string; reportDate: string; summaryStrict?: boolean }) {
  return input.summaryStrict
    ? [input.userId, input.reportDate]
    : [input.userId, input.reportDate, input.userId, input.reportDate]
}

function parseReportArray<T>(value: unknown, column: string, parseItem: (value: unknown, column: string) => T) {
  if (!value) return []
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      throw new Error(`Invalid daily token report ${column}`)
    }
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid daily token report ${column}`)
  }
  return parsed.map((item) => parseItem(item, column))
}

function parseSourceSplitItem(value: unknown, column: string) {
  const item = reportRecord(value, column)
  return {
    source: reportString(item.source, column),
    totalTokens: reportNumber(item.totalTokens, column),
    totalTokensWithoutCacheRead: reportNumber(item.totalTokensWithoutCacheRead, column),
    inputTokens: reportOptionalNumber(item.inputTokens, column),
    cacheReadTokens: reportOptionalNumber(item.cacheReadTokens, column)
  }
}

function parseTopModelItem(value: unknown, column: string) {
  const item = reportRecord(value, column)
  return {
    model: reportString(item.model, column),
    totalTokens: reportNumber(item.totalTokens, column),
    totalTokensWithoutCacheRead: reportNumber(item.totalTokensWithoutCacheRead, column),
    inputTokens: reportOptionalNumber(item.inputTokens, column),
    cacheReadTokens: reportOptionalNumber(item.cacheReadTokens, column),
    costUsd: reportNumber(item.costUsd, column),
    sourceSplit: reportModelSourceSplit(item.sourceSplit, column),
    unpriced: item.unpriced === 1 || item.unpriced === true
  }
}

function reportModelSourceSplit(value: unknown, column: string) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`Invalid daily token report ${column}`)
  return value.map((source) => ({
    source: reportString(reportRecord(source, column).source, column)
  }))
}

function reportRecord(value: unknown, column: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid daily token report ${column}`)
  }
  return value as Record<string, unknown>
}

function reportString(value: unknown, column: string) {
  if (typeof value !== 'string') {
    throw new Error(`Invalid daily token report ${column}`)
  }
  return value
}

function reportNumber(value: unknown, column: string) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid daily token report ${column}`)
  }
  return value
}

// 旧历史行没有 input/cacheRead 字段；缺失时由下游回落到 undefined，
// 存在但不是数字仍然报错。
function reportOptionalNumber(value: unknown, column: string) {
  if (value === undefined) return undefined
  return reportNumber(value, column)
}
