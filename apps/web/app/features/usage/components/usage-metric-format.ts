import { formatUsd } from '../../../lib/money'
import {
  formatCostIncompleteNotice,
  formatCostUnavailableNotice,
  hasUnavailableCostSource,
  type SourceSplitItem
} from '../source-format'

const compactThreshold = 1_000_000
const defaultCostUnavailableNotice = 'Antigravity 费用不可用'

const compactUnits = [
  { value: 1_000_000_000_000_000, suffix: 'P' },
  { value: 1_000_000_000_000, suffix: 'T' },
  { value: 1_000_000_000, suffix: 'B' },
  { value: 1_000_000, suffix: 'M' }
] as const
const smallestCompactUnit = compactUnits[compactUnits.length - 1]
const compactMaximumUnitValue = 1_000
const compactFractionDigits = 2
const compactRoundingFactor = 10 ** compactFractionDigits

export type UsageMetricValue = {
  value: string
  exactValue: string
  detail?: string
}

export function formatUsageMetricInteger(value: number): UsageMetricValue {
  const exactValue = formatInteger(value)
  if (Math.abs(value) < compactThreshold) return { value: exactValue, exactValue }

  return {
    value: compactNumber(value),
    exactValue
  }
}

export function formatUsageMetricUsd(value: number): UsageMetricValue {
  const exactValue = formatUsd(value)
  if (Math.abs(value) < compactThreshold) return { value: exactValue, exactValue }

  return {
    value: compactUsd(value),
    exactValue
  }
}

/**
 * `unpriced` names the other reason a cost figure can be incomplete: individual models
 * with no price. It adds its notice and withholds the "available" claim so the detail line
 * renders, exactly like a cost-unavailable source does.
 */
export function formatUsageMetricUsdWithAvailability(
  value: number,
  sourceSplit: SourceSplitItem[],
  unpriced = false
): UsageMetricValue {
  return formatUsageMetricUsdWithCostAvailability(
    value,
    !hasUnavailableCostSource(sourceSplit) && !unpriced,
    formatCostIncompleteNotice(sourceSplit, unpriced)
  )
}

/**
 * `notice` names the unavailable source family. It defaults to Antigravity for
 * callers that only carry a boolean, because Antigravity was the first source
 * without cost; pass a notice whenever the source split is known.
 */
export function formatUsageMetricUsdWithCostAvailability(
  value: number,
  costAvailable: boolean,
  notice = defaultCostUnavailableNotice
): UsageMetricValue {
  const metric = formatUsageMetricUsd(value)
  if (costAvailable) return metric
  // formatUsageMetricUsd carries no detail anymore (the magnitude line is gone), so the
  // unavailable-cost notice is always the sole detail.
  return {
    ...metric,
    detail: notice || defaultCostUnavailableNotice
  }
}

function compactUsd(value: number) {
  return value < 0 ? `-$${compactNumber(Math.abs(value))}` : `$${compactNumber(value)}`
}

function compactNumber(value: number) {
  const absValue = Math.abs(value)
  const unit = compactUnitForRoundedValue(absValue)
  const prefix = value < 0 ? '-' : ''
  return `${prefix}${formatDecimal(absValue / unit.value)}${unit.suffix}`
}

function compactUnitForRoundedValue(absValue: number) {
  let unitIndex = compactUnits.findIndex((item) => absValue >= item.value)
  if (unitIndex < 0) unitIndex = compactUnits.length - 1

  while (unitIndex > 0 && roundCompactValue(absValue / compactUnits[unitIndex].value) >= compactMaximumUnitValue) {
    unitIndex -= 1
  }

  return compactUnits[unitIndex] ?? smallestCompactUnit
}

function roundCompactValue(value: number) {
  return Math.round(value * compactRoundingFactor) / compactRoundingFactor
}

function formatInteger(value: number) {
  return new Intl.NumberFormat('en-US').format(value)
}

function formatDecimal(value: number) {
  return new Intl.NumberFormat('en-US', {
    maximumFractionDigits: 2
  }).format(value)
}
