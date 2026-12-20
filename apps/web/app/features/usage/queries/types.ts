import type { UsageSource } from '@tokenboard/usage-core'

export type UsageSummaryInput = {
  userId: string
  today: string
  monthStart: string
  summaryStrict?: boolean
}

export type UsageSummary = {
  todayTokens: number
  todayTokensWithoutCacheRead: number
  todayCacheReadRate: number
  todayCacheHitRate?: number
  todayCostUsd: number
  todayCostAvailable: boolean
  /**
   * True when the window contains usage whose model found no price, so `costUsd` is the
   * priced part only. Distinct from `costAvailable`: that one is about sources that cannot
   * report cost at all, this one about individual unpriced models.
   */
  todayUnpriced: boolean
  monthTokens: number
  monthTokensWithoutCacheRead: number
  monthCacheReadRate: number
  monthCacheHitRate?: number
  monthCostUsd: number
  monthCostAvailable: boolean
  monthUnpriced: boolean
  lastSyncedAt: string | null
  deviceCount: number
  sourceSplit: Array<{
    source: UsageSource
    totalTokens: number
    totalTokensWithoutCacheRead: number
    cacheReadRate: number
    cacheHitRate?: number
  }>
}

export type DailyUsageTrendInput = {
  userId: string
  startDate: string
  endDate: string
  summaryStrict?: boolean
}

export type DailyUsageTrendItem = {
  usageDate: string
  totalTokens: number
  totalTokensWithoutCacheRead: number
  cacheReadRate: number
  costUsd: number
  costAvailable: boolean
  /** True when that day's cost excludes usage from models with no price. */
  unpriced: boolean
}

export type UsageDetailsInput = {
  userId: string
  startDate: string
  endDate: string
  source: UsageSource | 'all'
  deviceId?: string
  modelQuery?: string
}

export type UsageDetailsDailyRow = {
  usageDate: string
  totalTokens: number
  totalTokensWithoutCacheRead: number
  cacheReadRate: number
  costUsd: number
  sessionCount: number
  /** True when this day contains usage from models with no price; costUsd is priced-only. */
  unpriced: boolean
  sourceSplit: Array<{
    source: UsageSource
    totalTokens: number
    totalTokensWithoutCacheRead: number
    cacheReadRate: number
  }>
  modelRows: UsageDetailsModelRow[]
}

export type UsageDetailsModelRow = {
  usageDate: string
  source: UsageSource
  model: string
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  totalTokens: number
  totalTokensWithoutCacheRead: number
  cacheReadRate: number
  costUsd: number
  sessionCount: number
  /** True when the pricing tables had no row for this model; costUsd is the priced part (possibly zero). */
  unpriced: boolean
}

export type UsageDetails = {
  summary: {
    totalTokens: number
    totalTokensWithoutCacheRead: number
    cacheReadRate: number
    costUsd: number
    sessionCount: number
    activeDays: number
    /** True when any row in the window is unpriced; costUsd is priced-only. */
    unpriced: boolean
  }
  dailyRows: UsageDetailsDailyRow[]
  modelRows: UsageDetailsModelRow[]
}
