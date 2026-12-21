import { costUnavailableSources, isAntigravityUsageSource, type UsageSource } from '@tokenboard/usage-core'
import { formatUsd } from '../../lib/money'

const costUnavailableLabels: Record<string, string> = {
  'antigravity-cli': 'Antigravity CLI 费用不可用',
  antigravity: 'Antigravity 费用不可用',
  'antigravity-ide': 'Antigravity IDE 费用不可用',
  'grok-build': 'Grok Build 费用不可用',
  'deepseek-harness': 'DeepSeek Harness 费用不可用'
}
const costUnavailableSourceSet = new Set<string>(costUnavailableSources)
const antigravityCollectiveLabel = 'Antigravity 费用不可用'
const mixedCollectiveLabel = '部分来源费用不可用'

const sourceLabels: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'antigravity-cli': 'Antigravity CLI (agy)',
  antigravity: 'Antigravity',
  'antigravity-ide': 'Antigravity IDE',
  opencode: 'OpenCode',
  pi: 'Pi',
  'grok-build': 'Grok Build',
  'deepseek-harness': 'DeepSeek Harness',
  amp: 'Amp',
  droid: 'Droid',
  codebuff: 'Codebuff',
  hermes: 'Hermes',
  goose: 'Goose',
  kilo: 'Kilo',
  copilot: 'GitHub Copilot CLI',
  'gemini-cli': 'Gemini CLI',
  kimi: 'Kimi',
  qwen: 'Qwen Code',
  openclaw: 'OpenClaw',
  zcode: 'ZCode',
  all: '全部来源'
}

export type SourceSplitItem = {
  source: string
}

// Sources reach this module as plain strings read back from stored rows, so a key like
// `constructor` or `toString` would resolve to an inherited member instead of the fallback.
// Upload validation rejects those, but the lookup stays owned-only to match the other label
// tables in the app rather than relying on a check made somewhere else.
export function formatSource(source: string) {
  return Object.prototype.hasOwnProperty.call(sourceLabels, source) ? sourceLabels[source] : source
}

export function hasUnavailableCostSource(sourceSplit: SourceSplitItem[]) {
  return sourceSplit.some((item) => costUnavailableSourceSet.has(item.source))
}

/**
 * The notice to show beside an aggregate cost, naming the single unavailable
 * source when there is only one and staying generic when several disagree.
 * Returns an empty string when every source in the split reports cost.
 */
export function formatUnavailableCostLabel(sourceSplit: SourceSplitItem[]) {
  const sources = unavailableCostSources(sourceSplit)
  if (sources.length === 0) return ''
  if (sources.length === 1) return costUnavailableLabel(sources[0])
  return sources.every(isAntigravitySource) ? antigravityCollectiveLabel : mixedCollectiveLabel
}

/**
 * The marker a cost cell shows instead of a dollar figure when the model found no price.
 * Distinct from `费用不可用`: the source can report cost, this particular model has none.
 */
export const unpricedCostMarker = '未定价'

/**
 * Notice for an aggregate whose cost figure excludes usage from models with no price.
 * The figure stays useful (it is the priced part), so the notice explains the gap
 * instead of replacing the number.
 */
export const unpricedCostNotice = '含未定价模型，未计入费用'

/**
 * A model cell whose row carries both a priced part and unpriced usage: the number is real
 * but incomplete, so it keeps its figure and says what is missing.
 */
export const unpricedPartialCostLabel = '部分用量未计入'

/**
 * One notice for an aggregate cost, joining the source-level and model-level reasons it
 * may be incomplete. Empty when the figure is complete. Uses the collective wording the
 * metric cards already show for unavailable sources; inline cells use the per-source form.
 */
export function formatCostIncompleteNotice(sourceSplit: SourceSplitItem[], unpriced = false) {
  return [formatCostUnavailableNotice(sourceSplit), unpriced ? unpricedCostNotice : ''].filter(Boolean).join(' · ')
}

export function formatCostWithAvailability(costUsd: number, sourceSplit: SourceSplitItem[], unpriced = false) {
  const formatted = formatUsd(costUsd)
  const label = [formatUnavailableCostLabel(sourceSplit), unpriced ? unpricedCostNotice : '']
    .filter(Boolean)
    .join(' · ')
  return label ? `${formatted} (${label})` : formatted
}

export function formatModelCostWithAvailability(
  costUsd: number,
  modelSourceSplit: SourceSplitItem[] | undefined,
  reportSourceSplit: SourceSplitItem[],
  unpriced = false
) {
  if (modelSourceSplit?.length) return formatCostWithAvailability(costUsd, modelSourceSplit, unpriced)
  const formatted = formatUsd(costUsd)
  if (unpriced) return `${formatted} (${unpricedCostNotice})`
  return hasUnavailableCostSource(reportSourceSplit) ? `${formatted} (费用可用性未知)` : formatted
}

export function formatSourceCostNote(source: string) {
  return costUnavailableSourceSet.has(source) ? costUnavailableLabel(source) : ''
}

/**
 * The collective notice for card details and page prose, where naming every
 * unavailable source would be too long. Keeps reading as
 * `Antigravity 费用不可用` while Antigravity is the only unavailable family, so
 * existing surfaces are unchanged for users who only run Antigravity.
 */
export function formatCostUnavailableNotice(sourceSplit: SourceSplitItem[]) {
  const sources = unavailableCostSources(sourceSplit)
  if (sources.length === 0) return ''
  if (sources.every(isAntigravitySource)) return antigravityCollectiveLabel
  if (sources.length === 1) return costUnavailableLabel(sources[0])
  return mixedCollectiveLabel
}

/**
 * Short name of the unavailable-cost source family, for labels that already
 * carry their own wording (`范围费用(不含 …)`). Reads `Antigravity` while
 * Antigravity is the only unavailable family.
 */
export function formatCostUnavailableSourceName(sourceSplit: SourceSplitItem[]) {
  const sources = unavailableCostSources(sourceSplit)
  if (sources.length === 0) return ''
  if (sources.every(isAntigravitySource)) return 'Antigravity'
  if (sources.length === 1) return formatSource(sources[0])
  return '无费用来源'
}

/** Every source whose cost is unavailable, named for platform-wide notices. */
export function costUnavailableSourceNames() {
  return [
    ...new Set(
      costUnavailableSources.map((source) => (isAntigravitySource(source) ? 'Antigravity' : formatSource(source)))
    )
  ]
}

function unavailableCostSources(sourceSplit: SourceSplitItem[]) {
  return [...new Set(sourceSplit.map((item) => item.source).filter((source) => costUnavailableSourceSet.has(source)))]
}

function costUnavailableLabel(source: string) {
  return costUnavailableLabels[source] ?? `${formatSource(source)} 费用不可用`
}

// Sources reach this module as plain strings (they are read back from stored split rows), so the
// shared predicate is handed a cast rather than keeping a second, string-typed copy of the same
// membership check. A new Antigravity variant is declared once, in `usage-core`.
function isAntigravitySource(source: string) {
  return isAntigravityUsageSource(source as UsageSource)
}
