export function cacheReadRate(input: { cacheReadTokens: number; totalTokens: number }) {
  if (input.totalTokens <= 0) return 0
  return input.cacheReadTokens / input.totalTokens
}

// 缓存命中率：缓存读占输入侧（新输入 + 缓存读）的比例，与上游网关控制台的
// 口径一致。没有任何输入时返回 undefined，让展示层跳过这一项。
export function cacheHitRate(input: { inputTokens: number; cacheReadTokens: number }) {
  const denominator = input.inputTokens + input.cacheReadTokens
  if (denominator <= 0) return undefined
  return input.cacheReadTokens / denominator
}

export function cacheReadRateFromTotals(input: { totalTokens: number; totalTokensWithoutCacheRead: number }) {
  return cacheReadRate({
    cacheReadTokens: Math.max(0, input.totalTokens - input.totalTokensWithoutCacheRead),
    totalTokens: input.totalTokens
  })
}

export function formatPercentRate(value: number) {
  return new Intl.NumberFormat('zh-CN', {
    style: 'percent',
    maximumFractionDigits: value > 0 && value < 0.01 ? 1 : 0
  }).format(value)
}

// 命中率常落在 97–99.97%，整数百分比会把 99.6% 显示成 100%：两位小数保留这个
// 尾差；已经贴到 99.95% 以上时再加一位，免得 99.99% 一类值仍被四舍五入成
// 「全部命中」。
export function formatHitRatePercent(value: number) {
  return new Intl.NumberFormat('zh-CN', {
    style: 'percent',
    maximumFractionDigits: value >= 0.9995 && value < 1 ? 3 : 2
  }).format(value)
}
