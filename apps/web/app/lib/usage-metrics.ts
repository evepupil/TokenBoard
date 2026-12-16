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

// Intl.NumberFormat 的构造成本不低，而看板、排行榜与日报每次渲染都会按行调用
// 这些格式化函数；按小数位数各留一个实例复用。
const percentFormatters = {
  integer: new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 0 }),
  one: new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 }),
  two: new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 }),
  three: new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 3 })
} as const

// 一般比率按整数百分比显示；接近满值时提高精度，99.6% 不再被写成「100%」，
// 99.99% 也不会被四舍五入成满值，避免看起来像全部命中。
export function formatPercentRate(value: number) {
  if (value > 0 && value < 0.01) return percentFormatters.one.format(value)
  if (value >= 0.9995 && value < 1) return percentFormatters.three.format(value)
  if (value >= 0.995 && value < 1) return percentFormatters.two.format(value)
  return percentFormatters.integer.format(value)
}

// 命中率常落在 97–99.97%，两位小数保留这个尾差；已经贴到 99.95% 以上时再加
// 一位，免得 99.99% 一类值仍被四舍五入成「全部命中」。
export function formatHitRatePercent(value: number) {
  return value >= 0.9995 && value < 1 ? percentFormatters.three.format(value) : percentFormatters.two.format(value)
}
