import { describe, expect, test } from 'vitest'
import {
  cacheHitRate,
  cacheReadRate,
  cacheReadRateFromTotals,
  formatHitRatePercent,
  formatPercentRate
} from './usage-metrics'

describe('usage metrics', () => {
  test('calculates cache read rate from cache reads and totals', () => {
    expect(cacheReadRate({ cacheReadTokens: 25, totalTokens: 100 })).toBe(0.25)
    expect(cacheReadRate({ cacheReadTokens: 0, totalTokens: 0 })).toBe(0)
  })

  test('calculates the cache hit rate over the input side only', () => {
    expect(cacheHitRate({ inputTokens: 750, cacheReadTokens: 250 })).toBe(0.25)
    expect(cacheHitRate({ inputTokens: 0, cacheReadTokens: 0 })).toBeUndefined()
  })

  test('calculates cache read rate from total and no-cache-read totals', () => {
    expect(
      cacheReadRateFromTotals({
        totalTokens: 1000,
        totalTokensWithoutCacheRead: 750
      })
    ).toBe(0.25)
    expect(
      cacheReadRateFromTotals({
        totalTokens: 0,
        totalTokensWithoutCacheRead: 0
      })
    ).toBe(0)
  })

  test('clamps invalid derived cache reads to zero', () => {
    expect(
      cacheReadRateFromTotals({
        totalTokens: 100,
        totalTokensWithoutCacheRead: 120
      })
    ).toBe(0)
  })

  test('formats whole and sub-one-percent rates', () => {
    expect(formatPercentRate(0.25)).toBe('25%')
    expect(formatPercentRate(0.004)).toBe('0.4%')
    // Near-total values keep their tail instead of rounding up to 100%.
    expect(formatPercentRate(0.996)).toBe('99.6%')
    expect(formatPercentRate(0.9996)).toBe('99.96%')
    expect(formatPercentRate(0.99999)).toBe('99.999%')
    expect(formatPercentRate(1)).toBe('100%')
  })

  test('keeps two decimals so a near-total hit rate never rounds to 100%', () => {
    expect(formatHitRatePercent(0.3)).toBe('30%')
    expect(formatHitRatePercent(0.996)).toBe('99.6%')
    expect(formatHitRatePercent(0.9996)).toBe('99.96%')
    expect(formatHitRatePercent(0.99999)).toBe('99.999%')
    expect(formatHitRatePercent(1)).toBe('100%')
  })
})
