export type UsageCardModelSlice = {
  model: string
  totalTokens: number
}

export type AggregatedModelGroup = {
  key: string
  label: string
  tokens: number
  share: number
  isOther: boolean
  otherCount: number
  seriesIndex: number
}

export type SharedLegendEntry = {
  key: string
  label: string
  seriesIndex: number
  isOther: boolean
}

export type AggregateCardModelsOptions = {
  language: 'zh' | 'en'
  /**
   * Optional total token denominator (e.g. `monthTokens`) when `models` only contains top-K rows
   * from SQL and there are additional tail models omitted beyond the LIMIT.
   */
  totalTokens?: number
  /**
   * Optional total distinct model count behind `totalTokens`.
   */
  totalModelCount?: number
  /**
   * Total cells in the matrix grid. Any model whose share is smaller than 1 cell
   * (`share < 1 / totalCells`) is folded into "其他模型" / "Other".
   */
  totalCells?: number
  /**
   * Optional explicit share override (0..1). When omitted, the 1-cell threshold (`1 / totalCells`) applies.
   */
  minShare?: number
  /**
   * Maximum number of legend entries (named models + optional "Other").
   */
  maxLegendItems?: number
  /**
   * Optional explicit cap on named model clusters.
   */
  maxNamedGroups?: number
}

export type DualCardMatrixInput = {
  allTimeModels?: ReadonlyArray<UsageCardModelSlice>
  allTimeTotalTokens?: number
  allTimeModelCount?: number
  monthModels?: ReadonlyArray<UsageCardModelSlice>
  monthTotalTokens?: number
  monthModelCount?: number
  cellsPerHalf: number
  language: 'zh' | 'en'
  maxLegendItems?: number
}

export type DualCardMatrixSummary = {
  allTime: { groups: AggregatedModelGroup[]; totalTokens: number }
  month: { groups: AggregatedModelGroup[]; totalTokens: number }
  legend: SharedLegendEntry[]
  hasAnyData: boolean
}

export type HeatmapCell = {
  col: number
  row: number
  x: number
  y: number
  groupIndex: number
  seriesIndex: number
  isOther: boolean
}

export const DEFAULT_MATRIX_CELLS = 100
export const DEFAULT_MAX_LEGEND_ITEMS = 6

const CELL_THRESHOLD_EPSILON = 1e-12

type NormalizedHalf = {
  items: Array<{ model: string; totalTokens: number }>
  tokenByModel: Map<string, number>
  extraTokens: number
  extraCount: number
  denominator: number
}

function normalizeHalfModels(
  models: ReadonlyArray<UsageCardModelSlice> | undefined,
  totalTokens?: number,
  totalModelCount?: number
): NormalizedHalf {
  const tokenByModel = new Map<string, number>()
  if (models) {
    for (const entry of models) {
      const name = entry.model.trim()
      if (name.length === 0 || !Number.isFinite(entry.totalTokens) || entry.totalTokens <= 0) continue
      tokenByModel.set(name, (tokenByModel.get(name) ?? 0) + entry.totalTokens)
    }
  }

  const items = Array.from(tokenByModel.entries())
    .map(([model, tokens]) => ({ model, totalTokens: tokens }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))

  if (items.length === 0) {
    return { items: [], tokenByModel, extraTokens: 0, extraCount: 0, denominator: 0 }
  }

  const listedSum = items.reduce((sum, item) => sum + item.totalTokens, 0)
  const extraCount = Math.max(0, Math.round(totalModelCount ?? items.length) - items.length)
  const extraTokens =
    extraCount > 0 && totalTokens && Number.isFinite(totalTokens) && totalTokens > listedSum
      ? totalTokens - listedSum
      : 0
  const denominator = listedSum + extraTokens
  if (denominator <= 0) {
    return { items: [], tokenByModel: new Map(), extraTokens: 0, extraCount: 0, denominator: 0 }
  }

  return { items, tokenByModel, extraTokens, extraCount, denominator }
}

export function isBelowOneCell(tokens: number, denominator: number, totalCells: number): boolean {
  if (denominator <= 0 || totalCells <= 0) return true
  return tokens * totalCells < denominator * (1 - CELL_THRESHOLD_EPSILON)
}

function meetsSingleThreshold(
  tokens: number,
  denominator: number,
  totalCells: number,
  minShareOverride?: number
): boolean {
  if (minShareOverride !== undefined) {
    return tokens / denominator >= minShareOverride - CELL_THRESHOLD_EPSILON
  }
  return !isBelowOneCell(tokens, denominator, totalCells)
}

export function aggregateCardModels(
  models: ReadonlyArray<UsageCardModelSlice> | undefined,
  options: AggregateCardModelsOptions
): { groups: AggregatedModelGroup[]; totalTokens: number; totalModelCount: number } {
  const normalized = normalizeHalfModels(models, options.totalTokens, options.totalModelCount)
  if (normalized.items.length === 0) {
    return { groups: [], totalTokens: 0, totalModelCount: 0 }
  }

  const totalCells = Math.max(1, Math.round(options.totalCells ?? DEFAULT_MATRIX_CELLS))
  const maxLegendItems = Math.max(2, Math.round(options.maxLegendItems ?? DEFAULT_MAX_LEGEND_ITEMS))

  const qualifying = normalized.items.filter(
    (item, idx) =>
      idx === 0 || meetsSingleThreshold(item.totalTokens, normalized.denominator, totalCells, options.minShare)
  )
  const hasInitialOther = normalized.extraTokens > 0 || qualifying.length < normalized.items.length
  const maxNamed =
    options.maxNamedGroups !== undefined
      ? Math.max(1, options.maxNamedGroups)
      : !hasInitialOther && qualifying.length <= maxLegendItems
        ? maxLegendItems
        : Math.max(1, maxLegendItems - 1)

  const namedSet = new Set(qualifying.slice(0, maxNamed).map((item) => item.model))
  const groups: AggregatedModelGroup[] = []
  let otherTokens = normalized.extraTokens
  let otherCount = normalized.extraCount

  for (const item of normalized.items) {
    if (namedSet.has(item.model)) {
      groups.push({
        key: item.model,
        label: item.model,
        tokens: item.totalTokens,
        share: item.totalTokens / normalized.denominator,
        isOther: false,
        otherCount: 0,
        seriesIndex: groups.length
      })
    } else {
      otherTokens += item.totalTokens
      otherCount += 1
    }
  }

  if (otherTokens > 0) {
    groups.push({
      key: '__other__',
      label: formatOtherModelsLabel(options.language),
      tokens: otherTokens,
      share: otherTokens / normalized.denominator,
      isOther: true,
      otherCount,
      seriesIndex: -1
    })
  }

  return {
    groups,
    totalTokens: normalized.denominator,
    totalModelCount: normalized.items.length + normalized.extraCount
  }
}

/**
 * Aggregates all-time and current-month model slices into two paired matrices that share a single
 * deterministic color palette and legend.
 *
 * Within each half, any model whose share is strictly smaller than one square (`< 1 / cellsPerHalf`)
 * is folded into "其他模型" / "Other" (while preserving at least the largest model in any non-empty half).
 * Qualifying models from both halves share colors by combined visual weight so the same model always
 * renders in the exact same color across both halves.
 */
export function aggregateDualCardModels(input: DualCardMatrixInput): DualCardMatrixSummary {
  const cellsPerHalf = Math.max(1, Math.round(input.cellsPerHalf))
  const maxLegendItems = Math.max(2, Math.round(input.maxLegendItems ?? DEFAULT_MAX_LEGEND_ITEMS))

  const allTime = normalizeHalfModels(input.allTimeModels, input.allTimeTotalTokens, input.allTimeModelCount)
  const month = normalizeHalfModels(input.monthModels, input.monthTotalTokens, input.monthModelCount)

  if (allTime.items.length === 0 && month.items.length === 0) {
    return {
      allTime: { groups: [], totalTokens: 0 },
      month: { groups: [], totalTokens: 0 },
      legend: [],
      hasAnyData: false
    }
  }

  const allTimeQualifying = new Set(
    allTime.items
      .filter((item, idx) => idx === 0 || !isBelowOneCell(item.totalTokens, allTime.denominator, cellsPerHalf))
      .map((item) => item.model)
  )
  const monthQualifying = new Set(
    month.items
      .filter((item, idx) => idx === 0 || !isBelowOneCell(item.totalTokens, month.denominator, cellsPerHalf))
      .map((item) => item.model)
  )

  const allTimeHasInitialOther = allTime.extraTokens > 0 || allTimeQualifying.size < allTime.items.length
  const monthHasInitialOther = month.extraTokens > 0 || monthQualifying.size < month.items.length
  const hasInitialOther = allTimeHasInitialOther || monthHasInitialOther

  const candidateNames = Array.from(new Set([...allTimeQualifying, ...monthQualifying]))
  const candidateScore = (model: string) => {
    const allShare = allTime.denominator > 0 ? (allTime.tokenByModel.get(model) ?? 0) / allTime.denominator : 0
    const monthShare = month.denominator > 0 ? (month.tokenByModel.get(model) ?? 0) / month.denominator : 0
    return { model, score: allShare + monthShare, allShare, monthShare }
  }

  const rankedCandidates = candidateNames
    .map(candidateScore)
    .sort(
      (a, b) =>
        b.score - a.score || b.allShare - a.allShare || b.monthShare - a.monthShare || a.model.localeCompare(b.model)
    )

  let chosenModels: string[]
  if (!hasInitialOther && rankedCandidates.length <= maxLegendItems) {
    chosenModels = rankedCandidates.map((entry) => entry.model)
  } else {
    const maxNamed = Math.max(1, maxLegendItems - 1)
    const selected = new Set<string>()
    // Guarantee the top model of each non-empty half keeps its own swatch.
    if (allTime.items[0]) selected.add(allTime.items[0].model)
    if (month.items[0] && selected.size < maxNamed) selected.add(month.items[0].model)
    for (const candidate of rankedCandidates) {
      if (selected.size >= maxNamed) break
      selected.add(candidate.model)
    }
    chosenModels = rankedCandidates.filter((entry) => selected.has(entry.model)).map((entry) => entry.model)
  }

  const sharedSeriesIndex = new Map<string, number>()
  chosenModels.forEach((model, idx) => sharedSeriesIndex.set(model, idx))

  const buildHalfGroups = (half: NormalizedHalf, qualifying: Set<string>): AggregatedModelGroup[] => {
    if (half.items.length === 0) return []
    const groups: AggregatedModelGroup[] = []
    let otherTokens = half.extraTokens
    let otherCount = half.extraCount

    for (const item of half.items) {
      const seriesIndex = sharedSeriesIndex.get(item.model)
      if (seriesIndex !== undefined && qualifying.has(item.model)) {
        groups.push({
          key: item.model,
          label: item.model,
          tokens: item.totalTokens,
          share: item.totalTokens / half.denominator,
          isOther: false,
          otherCount: 0,
          seriesIndex
        })
      } else {
        otherTokens += item.totalTokens
        otherCount += 1
      }
    }

    if (otherTokens > 0) {
      groups.push({
        key: '__other__',
        label: formatOtherModelsLabel(input.language),
        tokens: otherTokens,
        share: otherTokens / half.denominator,
        isOther: true,
        otherCount,
        seriesIndex: -1
      })
    }

    return groups
  }

  const allTimeGroups = buildHalfGroups(allTime, allTimeQualifying)
  const monthGroups = buildHalfGroups(month, monthQualifying)

  const usedNamedModels = new Set<string>()
  for (const group of allTimeGroups) {
    if (!group.isOther) usedNamedModels.add(group.key)
  }
  for (const group of monthGroups) {
    if (!group.isOther) usedNamedModels.add(group.key)
  }

  const legend: SharedLegendEntry[] = chosenModels
    .filter((model) => usedNamedModels.has(model))
    .map((model) => ({
      key: model,
      label: model,
      seriesIndex: sharedSeriesIndex.get(model)!,
      isOther: false
    }))

  const hasOtherInEitherHalf = allTimeGroups.some((g) => g.isOther) || monthGroups.some((g) => g.isOther)
  if (hasOtherInEitherHalf) {
    legend.push({
      key: '__other__',
      label: formatOtherModelsLabel(input.language),
      seriesIndex: -1,
      isOther: true
    })
  }

  return {
    allTime: { groups: allTimeGroups, totalTokens: allTime.denominator },
    month: { groups: monthGroups, totalTokens: month.denominator },
    legend,
    hasAnyData: true
  }
}

export function formatOtherModelsLabel(language: 'zh' | 'en') {
  return language === 'en' ? 'Other' : '其他模型'
}

/**
 * Largest-remainder (Hamilton) integer cell allocation across model groups.
 * Guarantees exact sum === totalCells and at least 1 cell for every non-empty group
 * whenever totalCells >= groups.length.
 */
export function allocateUnitCells(groups: ReadonlyArray<{ share: number }>, totalCells: number): number[] {
  if (groups.length === 0 || totalCells <= 0) return []
  if (groups.length === 1) return [totalCells]

  const totalShare = groups.reduce((sum, group) => sum + Math.max(0, group.share), 0)
  if (totalShare <= 0) return groups.map(() => 0)

  const exact = groups.map((group) => (Math.max(0, group.share) / totalShare) * totalCells)
  const counts = exact.map((val) => Math.floor(val))

  // Ensure every represented group gets at least 1 visible square when grid capacity permits.
  if (totalCells >= groups.length) {
    for (let i = 0; i < counts.length; i += 1) {
      if (counts[i] === 0 && groups[i].share > 0) {
        counts[i] = 1
      }
    }
  }

  let assigned = counts.reduce((sum, count) => sum + count, 0)

  if (assigned < totalCells) {
    const remainders = exact
      .map((val, idx) => ({ idx, rem: val - counts[idx] }))
      .sort((a, b) => b.rem - a.rem || a.idx - b.idx)
    let cursor = 0
    while (assigned < totalCells) {
      counts[remainders[cursor % remainders.length].idx] += 1
      assigned += 1
      cursor += 1
    }
  } else if (assigned > totalCells) {
    // Trim from the largest buckets with smallest fractional remainder without zeroing any 1-cell group.
    const trimOrder = exact
      .map((val, idx) => ({ idx, rem: val - Math.floor(val) }))
      .sort((a, b) => a.rem - b.rem || counts[b.idx] - counts[a.idx])
    let guard = 0
    while (assigned > totalCells && guard < totalCells * 2) {
      for (const item of trimOrder) {
        if (assigned <= totalCells) break
        if (counts[item.idx] > 1) {
          counts[item.idx] -= 1
          assigned -= 1
        }
      }
      guard += 1
    }
  }

  return counts
}

/**
 * Generates column-first heatmap cell coordinates (top-to-bottom within each column, advancing left-to-right),
 * matching GitHub's contribution heatmap flow so model shares read naturally as crisp color bands.
 */
export function buildHeatmapCells(input: {
  groups: ReadonlyArray<AggregatedModelGroup>
  cols: number
  rows: number
  startX: number
  startY: number
  cellSize: number
  gap: number
}): HeatmapCell[] {
  const totalCells = input.cols * input.rows
  const allocation = allocateUnitCells(input.groups, totalCells)
  const cells: HeatmapCell[] = []
  const pitch = input.cellSize + input.gap

  let cellIndex = 0
  for (let groupIndex = 0; groupIndex < input.groups.length; groupIndex += 1) {
    const group = input.groups[groupIndex]
    const count = allocation[groupIndex] ?? 0
    for (let k = 0; k < count && cellIndex < totalCells; k += 1) {
      const col = Math.floor(cellIndex / input.rows)
      const row = cellIndex % input.rows
      cells.push({
        col,
        row,
        x: Number((input.startX + col * pitch).toFixed(1)),
        y: Number((input.startY + row * pitch).toFixed(1)),
        groupIndex,
        seriesIndex: group.seriesIndex,
        isOther: group.isOther
      })
      cellIndex += 1
    }
  }

  return cells
}

/**
 * Editorial big-number formatter for SVG KPI strips:
 * - Below 1,000,000: keeps exact comma-separated integer (`128,420`, `345,678`, `1,200`)
 * - 1,000,000 and above: formats as crisp Swiss compact telemetry (`1.55B`, `482.9M`, `12.8M`)
 */
export function formatEditorialTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000_000_000) {
    const scaled = value / 1_000_000_000_000
    return `${scaled >= 100 ? scaled.toFixed(0) : scaled >= 10 ? scaled.toFixed(1) : scaled.toFixed(2)}T`
  }
  if (value >= 1_000_000_000) {
    const scaled = value / 1_000_000_000
    return `${scaled >= 100 ? scaled.toFixed(0) : scaled >= 10 ? scaled.toFixed(1) : scaled.toFixed(2)}B`
  }
  if (value >= 1_000_000) {
    const scaled = value / 1_000_000
    return `${scaled >= 100 ? scaled.toFixed(1) : scaled >= 10 ? scaled.toFixed(1) : scaled.toFixed(2)}M`
  }
  return new Intl.NumberFormat('en-US').format(Math.round(value))
}

export function formatSharePercent(share: number): string {
  const pct = Math.max(0, Math.min(100, share * 100))
  return pct >= 10 || Math.abs(pct - Math.round(pct)) < 0.05
    ? `${pct.toFixed(1).replace(/\.0$/, '')}%`
    : `${pct.toFixed(1)}%`
}

export function truncateModelLabel(label: string, maxChars = 17): string {
  if (label.length <= maxChars) return label
  return `${label.slice(0, Math.max(1, maxChars - 1))}…`
}
