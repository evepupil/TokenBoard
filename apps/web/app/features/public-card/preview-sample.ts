import type { UsageCardInput } from './svg-types'

export function buildPublicCardPreviewInput(input: { displayName: string; publicUrl: string }): UsageCardInput {
  return {
    displayName: input.displayName,
    publicUrl: input.publicUrl,
    totalTokens: 1_234_567,
    totalTokensWithoutCacheRead: 345_678,
    totalCostUsd: 42.5,
    monthTokens: 89_012,
    monthTokensWithoutCacheRead: 45_678,
    monthCostUsd: 6.78,
    todayTokens: 1_200,
    todayTokensWithoutCacheRead: 860,
    todayCostUsd: 0.2,
    allTimeModels: [
      { model: 'claude-sonnet-4-6', totalTokens: 540_000 },
      { model: 'gemini-4-hydrogen', totalTokens: 340_000 },
      { model: 'gpt-5.4-codex', totalTokens: 270_000 },
      { model: 'gemini-2.5-pro', totalTokens: 74_000 },
      { model: 'o3-mini', totalTokens: 6_500 },
      { model: 'deepseek-r1', totalTokens: 4_067 }
    ],
    allTimeModelCount: 6,
    monthModels: [
      { model: 'gemini-4-hydrogen', totalTokens: 52_000 },
      { model: 'claude-sonnet-4-6', totalTokens: 24_000 },
      { model: 'gpt-5.4-codex', totalTokens: 12_200 },
      { model: 'o3-mini', totalTokens: 812 }
    ],
    monthModelCount: 4
  }
}
