import { describe, expect, test } from 'vitest'
import {
  aggregateCardModels,
  aggregateDualCardModels,
  allocateUnitCells,
  buildHeatmapCells,
  formatEditorialTokens,
  isBelowOneCell,
  truncateModelLabel
} from './model-matrix'

describe('public card model matrix aggregation', () => {
  test('folds only models below 1 square (< 1% on a 100-cell grid) into 其他模型 / Other', () => {
    const models = [
      { model: 'gemini-4-hydrogen', totalTokens: 960 },
      { model: 'gpt-5.4-codex', totalTokens: 33 }, // 3.3% >= 1 cell => stays named!
      { model: 'deepseek-r1', totalTokens: 5 }, // 0.5% < 1 cell => folded
      { model: 'o3-mini', totalTokens: 2 } // 0.2% < 1 cell => folded
    ]

    const zh = aggregateCardModels(models, { language: 'zh', totalCells: 100 })
    expect(zh.totalModelCount).toBe(4)
    expect(zh.groups.map((g) => g.label)).toEqual(['gemini-4-hydrogen', 'gpt-5.4-codex', '其他模型'])
    expect(zh.groups[2]).toMatchObject({
      isOther: true,
      otherCount: 2,
      tokens: 7
    })

    const en = aggregateCardModels(models, { language: 'en', totalCells: 100 })
    expect(en.groups.map((g) => g.label)).toEqual(['gemini-4-hydrogen', 'gpt-5.4-codex', 'Other'])
  })

  test('keeps a model at the exact 1-square boundary named without floating-point drift', () => {
    // 1/49 * 49 evaluates to 0.9999999999999999 in IEEE-754; exact 1-cell must not fold.
    expect(isBelowOneCell(1, 49, 49)).toBe(false)
    expect(isBelowOneCell(1, 100, 100)).toBe(false)
    expect(isBelowOneCell(0.99, 100, 100)).toBe(true)

    const result = aggregateCardModels(
      [
        { model: 'gemini-4-hydrogen', totalTokens: 99 },
        { model: 'gpt-5.4-codex', totalTokens: 1 }
      ],
      { language: 'zh', totalCells: 100 }
    )
    expect(result.groups.map((g) => g.label)).toEqual(['gemini-4-hydrogen', 'gpt-5.4-codex'])
  })

  test('incorporates omitted tail models beyond SQL top-K into the folded Other group', () => {
    const topFive = [
      { model: 'claude-sonnet-4-6', totalTokens: 500 },
      { model: 'gpt-5.4-codex', totalTokens: 300 },
      { model: 'gemini-2.5-pro', totalTokens: 120 },
      { model: 'o3-mini', totalTokens: 45 },
      { model: 'haiku-4', totalTokens: 5 }
    ]

    const result = aggregateCardModels(topFive, {
      language: 'zh',
      totalTokens: 1000,
      totalModelCount: 8,
      totalCells: 100
    })

    // Top 4 meet >= 1%; haiku-4 (0.5%) plus 3 unlisted models (30 tokens) => folded into 其他模型
    expect(result.groups.map((g) => g.label)).toEqual([
      'claude-sonnet-4-6',
      'gpt-5.4-codex',
      'gemini-2.5-pro',
      'o3-mini',
      '其他模型'
    ])
    expect(result.groups[4]).toMatchObject({
      isOther: true,
      otherCount: 4,
      tokens: 35
    })
  })

  test('keeps the top model named even when every model is below 1 square', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({
      model: `model-${i + 1}`,
      totalTokens: 300 - i
    }))
    const result = aggregateCardModels(many, { language: 'en', totalCells: 100 })
    expect(result.groups).toHaveLength(2)
    expect(result.groups[0].label).toBe('model-1')
    expect(result.groups[1].label).toBe('Other')
  })

  test('shares deterministic colors across all-time and monthly halves even when rankings invert', () => {
    const summary = aggregateDualCardModels({
      allTimeModels: [
        { model: 'claude-sonnet-4-6', totalTokens: 700 },
        { model: 'gpt-5.4-codex', totalTokens: 200 },
        { model: 'gemini-4-hydrogen', totalTokens: 100 }
      ],
      monthModels: [
        { model: 'gemini-4-hydrogen', totalTokens: 800 },
        { model: 'claude-sonnet-4-6', totalTokens: 150 },
        { model: 'deepseek-r1', totalTokens: 45 },
        { model: 'tiny-model', totalTokens: 5 }
      ],
      cellsPerHalf: 100,
      language: 'zh'
    })

    expect(summary.hasAnyData).toBe(true)
    const legendIndex = new Map(summary.legend.map((entry) => [entry.key, entry.seriesIndex]))

    const allClaude = summary.allTime.groups.find((g) => g.key === 'claude-sonnet-4-6')
    const monthClaude = summary.month.groups.find((g) => g.key === 'claude-sonnet-4-6')
    expect(allClaude?.seriesIndex).toBe(monthClaude?.seriesIndex)
    expect(allClaude?.seriesIndex).toBe(legendIndex.get('claude-sonnet-4-6'))

    const allGemini = summary.allTime.groups.find((g) => g.key === 'gemini-4-hydrogen')
    const monthGemini = summary.month.groups.find((g) => g.key === 'gemini-4-hydrogen')
    expect(allGemini?.seriesIndex).toBe(monthGemini?.seriesIndex)
    expect(allGemini?.seriesIndex).toBe(legendIndex.get('gemini-4-hydrogen'))

    // All-time has no <1% models so no Other; month has tiny-model (0.5%) folded into 其他模型.
    expect(summary.allTime.groups.some((g) => g.isOther)).toBe(false)
    expect(summary.month.groups.find((g) => g.isOther)).toMatchObject({
      label: '其他模型',
      tokens: 5,
      otherCount: 1
    })
    expect(summary.legend.at(-1)).toMatchObject({ key: '__other__', label: '其他模型', isOther: true })
  })

  test('folds a model into Other in the half where it is below 1 square while keeping it named in the other half', () => {
    const summary = aggregateDualCardModels({
      allTimeModels: [
        { model: 'claude-sonnet-4-6', totalTokens: 900 },
        { model: 'gpt-5.4-codex', totalTokens: 100 }
      ],
      monthModels: [
        { model: 'claude-sonnet-4-6', totalTokens: 995 },
        { model: 'gpt-5.4-codex', totalTokens: 5 } // 0.5% < 1 cell in month
      ],
      cellsPerHalf: 100,
      language: 'zh'
    })

    expect(summary.allTime.groups.map((g) => g.key)).toEqual(['claude-sonnet-4-6', 'gpt-5.4-codex'])
    expect(summary.month.groups.map((g) => g.key)).toEqual(['claude-sonnet-4-6', '__other__'])
    expect(summary.legend.map((entry) => entry.key)).toEqual(['claude-sonnet-4-6', 'gpt-5.4-codex', '__other__'])
  })

  test('handles empty month half cleanly while preserving all-time matrix and legend', () => {
    const summary = aggregateDualCardModels({
      allTimeModels: [
        { model: 'gemini-4-hydrogen', totalTokens: 967 },
        { model: 'gpt-5.4-codex', totalTokens: 33 }
      ],
      monthModels: [],
      cellsPerHalf: 100,
      language: 'en'
    })

    expect(summary.hasAnyData).toBe(true)
    expect(summary.allTime.groups.map((g) => g.label)).toEqual(['gemini-4-hydrogen', 'gpt-5.4-codex'])
    expect(summary.month.groups).toEqual([])
    expect(summary.legend.map((entry) => entry.label)).toEqual(['gemini-4-hydrogen', 'gpt-5.4-codex'])
  })

  test('caps shared legend at 6 items while guaranteeing each non-empty half keeps its top model named', () => {
    const summary = aggregateDualCardModels({
      allTimeModels: [
        { model: 'all-1', totalTokens: 200 },
        { model: 'all-2', totalTokens: 200 },
        { model: 'all-3', totalTokens: 200 },
        { model: 'all-4', totalTokens: 200 },
        { model: 'all-5', totalTokens: 200 }
      ],
      monthModels: Array.from({ length: 10 }, (_, idx) => ({
        model: `month-${idx + 1}`,
        totalTokens: 100 - idx
      })),
      cellsPerHalf: 100,
      language: 'zh'
    })

    expect(summary.legend).toHaveLength(6)
    expect(summary.legend.some((entry) => entry.key === 'all-1')).toBe(true)
    expect(summary.legend.some((entry) => entry.key === 'month-1')).toBe(true)
    expect(summary.legend.at(-1)?.isOther).toBe(true)
    expect(summary.month.groups.some((g) => g.key === 'month-1' && !g.isOther)).toBe(true)
  })

  test('allocates exact cell totals with Hamilton rounding and preserves at least 1 cell per group', () => {
    const allocation = allocateUnitCells(
      [{ share: 0.72 }, { share: 0.2 }, { share: 0.06 }, { share: 0.018 }, { share: 0.002 }],
      100
    )
    expect(allocation.reduce((sum, n) => sum + n, 0)).toBe(100)
    expect(allocation.every((n) => n >= 1)).toBe(true)
  })

  test('builds column-first heatmap cell coordinates covering the entire grid', () => {
    const { groups } = aggregateCardModels(
      [
        { model: 'claude-sonnet-4-6', totalTokens: 60 },
        { model: 'gpt-5.4-codex', totalTokens: 40 }
      ],
      { language: 'zh', totalCells: 50 }
    )
    const cells = buildHeatmapCells({
      groups,
      cols: 10,
      rows: 5,
      startX: 18,
      startY: 120,
      cellSize: 8,
      gap: 2
    })
    expect(cells).toHaveLength(50)
    // Column-first: index 0 is (col 0, row 0), index 1 is (col 0, row 1), index 5 is (col 1, row 0)
    expect(cells[0]).toMatchObject({ col: 0, row: 0, x: 18, y: 120, seriesIndex: 0 })
    expect(cells[1]).toMatchObject({ col: 0, row: 1, x: 18, y: 130, seriesIndex: 0 })
    expect(cells[5]).toMatchObject({ col: 1, row: 0, x: 28, y: 120, seriesIndex: 0 })
    expect(cells[30]).toMatchObject({ col: 6, row: 0, seriesIndex: 1 })
  })

  test('formats editorial tokens with exact commas below 1M and Swiss compact units at 1M+', () => {
    expect(formatEditorialTokens(0)).toBe('0')
    expect(formatEditorialTokens(860)).toBe('860')
    expect(formatEditorialTokens(1200)).toBe('1,200')
    expect(formatEditorialTokens(345678)).toBe('345,678')
    expect(formatEditorialTokens(1_234_567)).toBe('1.23M')
    expect(formatEditorialTokens(12_842_000)).toBe('12.8M')
    expect(formatEditorialTokens(482_910_000)).toBe('482.9M')
    expect(formatEditorialTokens(1_550_420_000)).toBe('1.55B')
  })

  test('truncates overly long model identifiers gracefully', () => {
    expect(truncateModelLabel('claude-sonnet-4-6', 18)).toBe('claude-sonnet-4-6')
    expect(truncateModelLabel('claude-3-7-sonnet-20250219', 17)).toBe('claude-3-7-sonne…')
  })
})
