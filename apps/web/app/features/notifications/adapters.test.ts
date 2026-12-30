import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import {
  buildWebhookPayload,
  formatDailyReport,
  formatDingTalkDailyReport,
  formatFeishuDailyReport,
  formatWeComDailyReport,
  type DailyTokenReport
} from './adapters'

const report: DailyTokenReport = {
  displayName: 'Example',
  reportDate: '2026-04-29',
  timezone: 'Asia/Shanghai',
  dashboardUrl: 'https://tokenboard.example.com/leaderboards',
  totalTokens: 1200,
  totalTokensWithoutCacheRead: 900,
  costUsd: 1.23,
  sessionCount: 4,
  reportUrl: 'https://tokenboard.example.com/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  sourceSplit: [
    { source: 'codex', totalTokens: 800, totalTokensWithoutCacheRead: 620 },
    { source: 'claude-code', totalTokens: 400, totalTokensWithoutCacheRead: 280 }
  ],
  topModels: [{ model: 'gpt-5', totalTokens: 800, totalTokensWithoutCacheRead: 620, costUsd: 0.8 }]
}

// The label the whole product already uses for `totalTokensWithoutCacheRead`, everywhere except the
// chat templates that briefly invented a second name for it, and the public card caption that
// abbreviated it. The lookahead matches the abbreviation without matching the canonical term, so
// `总量不含缓存读` passes and `不含缓存 9,850` does not.
const canonicalMeasureName = '不含缓存读'
const forbiddenMeasureName = '去缓存读'
const truncatedMeasureNamePattern = /不含缓存(?!读)/

describe('notification adapters', () => {
  // The webhook text is the report a user reads in chat; it must not present a
  // priced-only sum as the day's full cost, and a model with no price must not show
  // its fallback zero as a dollar figure.
  test('marks unpriced usage in the chat report', () => {
    const unpricedReport: DailyTokenReport = {
      ...report,
      unpriced: true,
      topModels: [
        { ...report.topModels[0], unpriced: false },
        { model: 'glm_for_coding', totalTokens: 200, totalTokensWithoutCacheRead: 200, costUsd: 0, unpriced: true },
        { model: 'partial-model', totalTokens: 100, totalTokensWithoutCacheRead: 100, costUsd: 5, unpriced: true }
      ]
    }
    const text = formatWeComDailyReport(unpricedReport)

    expect(text).toContain('含未定价模型，未计入费用')
    expect(text).toContain('- **glm_for_coding**：200 token / <font color="warning">未定价</font>')
    expect(text).toContain(
      '- **partial-model**：100 token / <font color="warning">$5.00 (含未定价模型，未计入费用)</font>'
    )
  })

  // One card, one meaning for "token". The header's 总消耗 is `totalTokens` (cache reads included)
  // while the source and model rows printed `totalTokensWithoutCacheRead` under that same bare
  // label, so the rows summed to the *other* header line and the card did not add up against its
  // own total. Measured on a real daily card: the three source rows came to 103,921,095 against a
  // 总消耗 of 1,154,886,325 — a reader comparing the card to a bill would conclude the data was
  // off by ten times. Every template has to be self-consistent: the rows under a header add up to
  // that header, and each row's headline figure is the same measure the header uses.
  test('the rows under a token header add up to that header, on every template', () => {
    const templates = [
      { name: 'wecom', text: formatWeComDailyReport(report), header: /总消耗：[^0-9]*([\d,]+) token/ },
      { name: 'dingtalk', text: formatDingTalkDailyReport(report), header: /\*\*总消耗\*\*：([\d,]+) token/ },
      { name: 'feishu', text: formatFeishuDailyReport(report), header: /\*\*总消耗\*\*：([\d,]+) token/ },
      { name: 'text', text: formatDailyReport(report), header: /共消耗 ([\d,]+) token/ }
    ]

    for (const template of templates) {
      const headerTotal = Number(template.header.exec(template.text)?.[1]?.replace(/,/g, '') ?? Number.NaN)
      expect(headerTotal, `${template.name} header total`).toBe(report.totalTokens)

      // The source rows are the parts of the header total, so they have to add back up to it.
      const sourceRows = rowTotals(template.text, '主要来源', '主要模型')
      expect(sourceRows, template.name).toEqual(report.sourceSplit.map((item) => item.totalTokens))
      expect(
        sourceRows.reduce((total, value) => total + value, 0),
        template.name
      ).toBe(headerTotal)

      // The model rows carry no total of their own, so they are pinned row by row against the
      // same measure: the headline figure is the with-cache-read total.
      const modelRows = rowTotals(template.text, '主要模型', null)
      expect(modelRows, template.name).toEqual(report.topModels.map((item) => item.totalTokens))
    }
  })

  test('names the without-cache-read figure as such on the secondary line', () => {
    const templates = [
      formatWeComDailyReport(report),
      formatDingTalkDailyReport(report),
      formatFeishuDailyReport(report),
      formatDailyReport(report)
    ]

    for (const text of templates) {
      // Both figures stay on the card; they just cannot both be called "token" without a label.
      expect(text).toContain(`${canonicalMeasureName} 620`)
      expect(text).toContain(`${canonicalMeasureName} 280`)
    }
  })

  // One Chinese name for one metric across every surface. The web dashboard, the leaderboard, the
  // public card's own label table and the report page all call this column 不含缓存读; the chat
  // templates had invented 去缓存读 for it, and the public card caption abbreviated it to 不含缓存 next to
  // a label reading 今日不含缓存读. Either way a reader comparing surfaces sees two names for one number
  // and reasonably asks whether they are two measures — the same failure class as printing two measures
  // under the word "token".
  //
  // Scope is the Chinese text only, deliberately. The English side of the same card still has two
  // spellings for this metric — the label table says `No Cache Read` / `Today No Cache Read`
  // (`svg.ts:593/597/601`) while the sub-caption says `Fresh <number>` (`:652/701`) — and unifying that
  // is a separate ticket with a render check, not something this guard claims. The reason is mechanical:
  // `metricSubCaption` output is painted at a fixed `font-size` (`svg.ts:185`) inside columns of
  // `totalWidth / count` (`:168`), and the only sizing logic in the card is `fitBigNumberSize` (`:566`),
  // which applies to the big value (`:177`) and never to a caption. Nothing adapts or clips a caption,
  // so turning `Fresh 9,850` (12 chars) into `No cache read 9,850` (19 chars) can run into the
  // neighbouring column unless someone measures the rendered card. An earlier version of this note
  // justified keeping `Fresh` by calling it the card's English idiom family and citing `Fresh Input 42%`
  // at `:342` — that label is the cache matrix's *percentage* of fresh input (`新增输入`), a different
  // measure, so it was not the argument it was made out to be. The decision stands on the width facts
  // above; the English rename waits for a ticket that can verify it.
  //
  // Scanned the same way `lib/security-headers.test.ts` scans for inline `style=`: walk the source
  // tree, collect offenders, no file list to keep in sync. The truncated form is caught by a lookahead,
  // so the canonical term itself (and 总量不含缓存读, which ends in it) stays untouched. Test files are out
  // of scope because they assert against rendered output — a stale expectation there fails on its own;
  // this guard is for the name surviving in shipped text and comments.
  test('the app never gives this measure a second Chinese name', async () => {
    const { readdir, readFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    // `fileURLToPath`, not `URL#pathname`: on win32 the pathname of `file:///C:/...` is `/C:/...`,
    // and `readdir` reads that as the current drive's root, so the walk would silently find nothing.
    // The other tests that locate fixtures from `import.meta.url` in this package do the same
    // (`lib/version.test.ts`, `db/worker-schema.sqlite.test.ts`).
    const root = fileURLToPath(new URL('../../', import.meta.url))

    async function walk(dir: string): Promise<string[]> {
      const entries = await readdir(dir, { withFileTypes: true })
      const files: string[] = []
      for (const entry of entries) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) files.push(...(await walk(path)))
        else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) files.push(path)
      }
      return files
    }

    const offenders: string[] = []
    const scanned = await walk(root)
    // A walk that found nothing would make the assertion below vacuously true, and "found nothing" is
    // exactly the failure this guard had on win32 before the path was built with `fileURLToPath`.
    // The number is a floor, not a target: `app/` has far more sources than this today.
    expect(scanned.length, `scanned ${scanned.length} files under ${root}`).toBeGreaterThan(100)
    for (const file of scanned) {
      const source = await readFile(file, 'utf8')
      if (source.includes(forbiddenMeasureName) || truncatedMeasureNamePattern.test(source)) {
        offenders.push(file.slice(root.length))
      }
    }

    expect(offenders).toEqual([])
  })

  // The add-up property is a property of what the card actually prints, and three of the four
  // templates do not print everything: `wecomListLimit` and `dingtalkListLimit` both cap the list at
  // three rows. So with a fourth source the card shows a subset plus a 「其余 1 项」note, and the
  // rows that DO appear still have to carry the header's measure — their sum is the subset's total,
  // not the day's. Without this case the truncation branch was never exercised at all, and a row
  // that switched measure only past the cap would have sailed through.
  test('keeps one measure when the list is truncated', () => {
    const truncatedReport: DailyTokenReport = {
      ...report,
      totalTokens: 1500,
      totalTokensWithoutCacheRead: 1120,
      sourceSplit: [
        { source: 'codex', totalTokens: 800, totalTokensWithoutCacheRead: 620 },
        { source: 'claude-code', totalTokens: 400, totalTokensWithoutCacheRead: 280 },
        { source: 'opencode', totalTokens: 200, totalTokensWithoutCacheRead: 150 },
        { source: 'pi', totalTokens: 100, totalTokensWithoutCacheRead: 70 }
      ],
      topModels: [
        { model: 'gpt-5', totalTokens: 800, totalTokensWithoutCacheRead: 620, costUsd: 0.8 },
        { model: 'claude-sonnet-4-5', totalTokens: 400, totalTokensWithoutCacheRead: 280, costUsd: 0.4 },
        { model: 'gpt-5-mini', totalTokens: 200, totalTokensWithoutCacheRead: 150, costUsd: 0.2 },
        { model: 'kimi', totalTokens: 100, totalTokensWithoutCacheRead: 70, costUsd: 0.1 }
      ]
    }
    const shownSources = truncatedReport.sourceSplit.slice(0, 3)
    const shownModels = truncatedReport.topModels.slice(0, 3)

    for (const format of [formatWeComDailyReport, formatDingTalkDailyReport, formatFeishuDailyReport]) {
      const text = format(truncatedReport)
      const sourceRows = rowTotals(text, '主要来源', '主要模型')
      const modelRows = rowTotals(text, '主要模型', null)

      expect(sourceRows).toEqual(shownSources.map((item) => item.totalTokens))
      expect(modelRows).toEqual(shownModels.map((item) => item.totalTokens))
      expect(text).toContain('其余 1 项请打开 TokenBoard 查看。')

      const shownTotal = sourceRows.reduce((total, value) => total + value, 0)
      // The subset adds up to itself, and is honestly smaller than the day: the gap is the row that
      // got cut, not a different measure creeping back in.
      expect(shownTotal).toBe(1400)
      expect(shownTotal).toBeLessThan(truncatedReport.totalTokens)
    }

    // The plain-text template lists every row, so there the whole-day property still holds.
    const text = formatDailyReport(truncatedReport)
    expect(rowTotals(text, '主要来源', '主要模型')).toEqual(truncatedReport.sourceSplit.map((item) => item.totalTokens))
    expect(rowTotals(text, '主要模型', null)).toEqual(truncatedReport.topModels.map((item) => item.totalTokens))
    expect(text).not.toContain('其余')
  })

  test('formats the daily token report without raw usage content', () => {
    const text = formatDailyReport(report)

    expect(text).toContain('Example token 日报 2026-04-29')
    expect(text).toContain('Example 在 2026-04-29 共消耗 1,200 token')
    expect(text).toContain('不含缓存读 900 token')
    expect(text).toContain('缓存率 25%')
    expect(text).toContain('Codex：800 token，不含缓存读 620 token，缓存率 23%')
    expect(text).toContain('gpt-5：800 token，不含缓存读 620 token，缓存率 23%')
    expect(text).toContain(
      '[查看本次日报](https://tokenboard.example.com/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)'
    )
    expect(text).not.toContain('[查看排行榜](https://tokenboard.example.com/leaderboards)')
    // A legacy report without input/cache-read totals must not print a
    // fabricated hit rate.
    expect(text).not.toContain('命中率')
  })

  test('adds the gateway cache hit rate to all four templates', () => {
    const hitRateReport: DailyTokenReport = {
      ...report,
      inputTokens: 700,
      cacheReadTokens: 300,
      cacheHitRate: 0.3,
      sourceSplit: [
        {
          source: 'codex',
          totalTokens: 800,
          totalTokensWithoutCacheRead: 620,
          inputTokens: 220,
          cacheReadTokens: 180,
          cacheHitRate: 0.45
        },
        {
          source: 'claude-code',
          totalTokens: 400,
          totalTokensWithoutCacheRead: 280,
          inputTokens: 480,
          cacheReadTokens: 120,
          cacheHitRate: 0.2
        }
      ],
      topModels: [
        {
          model: 'gpt-5',
          totalTokens: 800,
          totalTokensWithoutCacheRead: 620,
          inputTokens: 220,
          cacheReadTokens: 180,
          cacheHitRate: 0.45,
          costUsd: 0.8
        }
      ]
    }

    const text = formatDailyReport(hitRateReport)
    expect(text).toContain('缓存率 25% / 命中率 30%。')
    expect(text).toContain('Codex：800 token，不含缓存读 620 token，缓存率 23% / 命中率 45%')
    expect(text).toContain('Claude Code：400 token，不含缓存读 280 token，缓存率 30% / 命中率 20%')
    expect(text).toContain('gpt-5：800 token，不含缓存读 620 token，缓存率 23% / 命中率 45%，$0.80')

    const wecomText = formatWeComDailyReport(hitRateReport)
    expect(wecomText).toContain('> 缓存率：<font color="comment">25% / 命中率 30%</font>')
    expect(wecomText).toContain('不含缓存读 620 / 缓存率 23% / 命中率 45%</font>')

    const dingtalkText = formatDingTalkDailyReport(hitRateReport)
    expect(dingtalkText).toContain('**缓存率**：25% / 命中率 30%')
    expect(dingtalkText).toContain('不含缓存读 620 token / 缓存率 23% / 命中率 45%')

    const feishuText = formatFeishuDailyReport(hitRateReport)
    expect(feishuText).toContain('> **缓存率**：25% / 命中率 30%')
    expect(feishuText).toContain('不含缓存读 620 token / 缓存率 23% / 命中率 45%')
  })

  test('derives the hit rate from stored input totals when only those exist', () => {
    const text = formatDailyReport({
      ...report,
      sourceSplit: [
        { source: 'codex', totalTokens: 800, totalTokensWithoutCacheRead: 620, inputTokens: 220, cacheReadTokens: 180 }
      ],
      topModels: [{ model: 'gpt-5', totalTokens: 800, totalTokensWithoutCacheRead: 620, costUsd: 0.8 }]
    })

    expect(text).toContain('Codex：800 token，不含缓存读 620 token，缓存率 23% / 命中率 45%')
    // The model row has neither a rate nor input totals, so it stays bare.
    expect(text).toContain('gpt-5：800 token，不含缓存读 620 token，缓存率 23%，$0.80')
  })

  test('omits the hit rate when only one input-side total is stored', () => {
    // Filling the missing total with 0 would print a fabricated 0% or 100%.
    const text = formatDailyReport({
      ...report,
      sourceSplit: [{ source: 'codex', totalTokens: 800, totalTokensWithoutCacheRead: 620, inputTokens: 220 }]
    })

    expect(text).toContain('Codex：800 token，不含缓存读 620 token，缓存率 23%')
    expect(text).not.toContain('命中率')
  })

  test('labels Antigravity CLI cost as unavailable in daily reports', () => {
    const text = formatDailyReport({
      ...report,
      costUsd: 0.8,
      sourceSplit: [
        ...report.sourceSplit,
        { source: 'antigravity-cli', totalTokens: 300, totalTokensWithoutCacheRead: 260 }
      ],
      topModels: [
        ...report.topModels,
        {
          model: 'Gemini 3.5 Flash (Medium)',
          totalTokens: 300,
          totalTokensWithoutCacheRead: 260,
          costUsd: 0,
          sourceSplit: [{ source: 'antigravity-cli' }]
        }
      ]
    })

    expect(text).toContain('Antigravity CLI (agy)：300 token')
    expect(text).toContain('Antigravity CLI 费用不可用')
    expect(text).toContain('预估费用 $0.80 (Antigravity CLI 费用不可用)')
    expect(text).toContain(
      'Gemini 3.5 Flash (Medium)：300 token，不含缓存读 260 token，缓存率 13%，$0.00 (Antigravity CLI 费用不可用)'
    )
  })

  test('keeps Antigravity cost-unavailable labels in webhook top model summaries', async () => {
    const antigravityReport = {
      ...report,
      costUsd: 0.8,
      sourceSplit: [{ source: 'antigravity-cli', totalTokens: 300, totalTokensWithoutCacheRead: 260 }],
      topModels: [
        {
          model: 'Gemini 3.5 Flash (Medium)',
          totalTokens: 300,
          totalTokensWithoutCacheRead: 260,
          costUsd: 0,
          sourceSplit: [{ source: 'antigravity-cli' }]
        }
      ]
    }
    const wecomText = formatWeComDailyReport(antigravityReport)
    const dingtalkText = formatDingTalkDailyReport(antigravityReport)
    const feishuPayload = await buildWebhookPayload({
      provider: 'feishu',
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
      report: antigravityReport,
      now: new Date('2026-04-29T01:00:00.000Z')
    })
    const feishuText = (
      feishuPayload.body as {
        card: { body: { elements: Array<{ tag: string; content?: string }> } }
      }
    ).card.body.elements[0].content

    expect(wecomText).toContain('$0.00 (Antigravity CLI 费用不可用)')
    expect(dingtalkText).toContain('$0.00 (Antigravity CLI 费用不可用)')
    expect(feishuText).toContain('$0.00 (Antigravity CLI 费用不可用)')
  })

  test('keeps valid model costs available in mixed-source reports', async () => {
    const mixedReport: DailyTokenReport = {
      ...report,
      sourceSplit: [
        ...report.sourceSplit,
        { source: 'antigravity-cli', totalTokens: 300, totalTokensWithoutCacheRead: 260 }
      ],
      topModels: [
        { ...report.topModels[0], sourceSplit: [{ source: 'codex' }] },
        {
          model: 'Gemini 3.5 Flash (Medium)',
          totalTokens: 300,
          totalTokensWithoutCacheRead: 260,
          costUsd: 0,
          sourceSplit: [{ source: 'antigravity-cli' }]
        }
      ]
    }

    const text = formatDailyReport(mixedReport)
    const wecomText = formatWeComDailyReport(mixedReport)
    const dingtalkText = formatDingTalkDailyReport(mixedReport)

    expect(text).toContain('gpt-5：800 token，不含缓存读 620 token，缓存率 23%，$0.80')
    expect(text).not.toContain('gpt-5：800 token，不含缓存读 620 token，缓存率 23%，$0.80 (Antigravity')
    expect(text).toContain(
      'Gemini 3.5 Flash (Medium)：300 token，不含缓存读 260 token，缓存率 13%，$0.00 (Antigravity CLI 费用不可用)'
    )
    expect(wecomText).toContain('**gpt-5**：800 token / <font color="warning">$0.80</font>')
    expect(dingtalkText).toContain('**gpt\\-5**：800 token / $0.80')
  })

  test('marks a model shared by billable and Antigravity sources as unavailable', async () => {
    const mixedModelReport: DailyTokenReport = {
      ...report,
      sourceSplit: [
        { source: 'codex', totalTokens: 800, totalTokensWithoutCacheRead: 620 },
        { source: 'antigravity-cli', totalTokens: 300, totalTokensWithoutCacheRead: 260 }
      ],
      topModels: [
        {
          model: 'gpt-5',
          totalTokens: 1100,
          totalTokensWithoutCacheRead: 880,
          costUsd: 0.8,
          sourceSplit: [{ source: 'codex' }, { source: 'antigravity-cli' }]
        }
      ]
    }

    const text = formatDailyReport(mixedModelReport)
    const wecomText = formatWeComDailyReport(mixedModelReport)
    const dingtalkText = formatDingTalkDailyReport(mixedModelReport)
    const feishuPayload = await buildWebhookPayload({
      provider: 'feishu',
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
      report: mixedModelReport,
      now: new Date('2026-04-29T01:00:00.000Z')
    })
    const feishuText =
      (
        feishuPayload.body as {
          card: { body: { elements: Array<{ content?: string }> } }
        }
      ).card.body.elements[0]?.content ?? ''

    expect(text).toContain('$0.80 (Antigravity CLI 费用不可用)')
    expect(wecomText).toContain('$0.80 (Antigravity CLI 费用不可用)')
    expect(dingtalkText).toContain('$0.80 (Antigravity CLI 费用不可用)')
    expect(feishuText).toContain('$0.80 (Antigravity CLI 费用不可用)')
  })

  test('marks legacy model cost availability as unknown instead of using report-wide sources', () => {
    const text = formatDailyReport({
      ...report,
      sourceSplit: [
        ...report.sourceSplit,
        { source: 'antigravity-cli', totalTokens: 300, totalTokensWithoutCacheRead: 260 }
      ],
      topModels: [{ ...report.topModels[0], sourceSplit: undefined }]
    })

    expect(text).toContain('gpt-5：800 token，不含缓存读 620 token，缓存率 23%，$0.80 (费用可用性未知)')
    expect(text).not.toContain('gpt-5：800 token，不含缓存读 620 token，缓存率 23%，$0.80 (Antigravity')
  })

  test('treats an empty model source split as unavailable history metadata', () => {
    const text = formatDailyReport({
      ...report,
      sourceSplit: [
        ...report.sourceSplit,
        { source: 'antigravity-cli', totalTokens: 300, totalTokensWithoutCacheRead: 260 }
      ],
      topModels: [{ ...report.topModels[0], sourceSplit: [] }]
    })

    expect(text).toContain('gpt-5：800 token，不含缓存读 620 token，缓存率 23%，$0.80 (费用可用性未知)')
  })

  test('falls back to the public leaderboards when no shared report URL exists', () => {
    const text = formatDailyReport({ ...report, reportUrl: undefined })
    const wecomText = formatWeComDailyReport({ ...report, reportUrl: undefined })

    expect(text).toContain('[查看排行榜](https://tokenboard.example.com/leaderboards)')
    expect(wecomText).toContain('[查看排行榜](https://tokenboard.example.com/leaderboards)')
    expect(text).not.toContain('/dashboard')
    expect(wecomText).not.toContain('/dashboard')
  })

  test('builds WeCom markdown payload', async () => {
    const payload = await buildWebhookPayload({
      provider: 'wecom',
      webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
      report,
      now: new Date('2026-04-29T01:00:00.000Z')
    })

    expect(payload.url).toBe('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test')
    expect(payload.body).toMatchObject({
      msgtype: 'markdown',
      markdown: {
        content: expect.stringContaining('## Example token 日报')
      }
    })
    const content = (payload.body as { markdown: { content: string } }).markdown.content
    expect(content).toContain('<font color="info">1,200 token</font>')
    expect(content).toContain('<font color="warning">$1.23</font>')
    expect(content).toContain('**主要来源**')
    expect(content).toContain('**Codex**：800 token')
    expect(content).toContain(
      '[打开日报详情](https://tokenboard.example.com/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)'
    )
    expect(new TextEncoder().encode(content).byteLength).toBeLessThanOrEqual(4096)
    expect(content).not.toContain('Example 在 2026-04-29 共消耗')
  })

  test('limits WeCom markdown payloads to the official byte budget', () => {
    const text = formatWeComDailyReport({
      ...report,
      displayName: '<Example>'.repeat(200),
      topModels: [
        {
          model: 'gpt-5'.repeat(1000),
          totalTokens: 1000,
          totalTokensWithoutCacheRead: 900,
          costUsd: 1
        }
      ]
    })

    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(4096)
    expect(text).toContain('内容已截断')
    expect(text).not.toContain('<Example>')
  })

  test('formats DingTalk daily report with supported markdown only', () => {
    const text = formatDingTalkDailyReport({
      ...report,
      displayName: '<Example>',
      topModels: [
        {
          model: 'gpt-5[preview]',
          totalTokens: 800,
          totalTokensWithoutCacheRead: 620,
          costUsd: 0.8
        }
      ]
    })

    expect(text).toContain('## TokenBoard：&lt;Example&gt; token 日报')
    expect(text).toContain('日期：2026\\-04\\-29 / Asia/Shanghai')
    expect(text).toContain('**总消耗**：1,200 token')
    expect(text).toContain('**不含缓存读**：900 token')
    expect(text).toContain('**费用**：$1.23 / 会话：4')
    expect(text).toContain('**主要来源**')
    expect(text).toContain('**Codex**：800 token')
    expect(text).toContain('  - 不含缓存读 620 token / 缓存率 23%')
    expect(text).toContain('**gpt\\-5\\[preview\\]**：800 token / $0.80')
    expect(text).not.toContain('<font')
    expect(text).toContain(
      '[打开日报详情](https://tokenboard.example.com/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)'
    )
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(20_000)
  })

  test('keeps DingTalk item hiding counts based on visible list rows', () => {
    const text = formatDingTalkDailyReport({
      ...report,
      sourceSplit: [
        ...report.sourceSplit,
        { source: 'cursor', totalTokens: 300, totalTokensWithoutCacheRead: 200 },
        { source: 'aider', totalTokens: 200, totalTokensWithoutCacheRead: 100 },
        { source: 'custom', totalTokens: 100, totalTokensWithoutCacheRead: 50 }
      ],
      topModels: [
        ...report.topModels,
        { model: 'deepseek-v4-flash', totalTokens: 700, totalTokensWithoutCacheRead: 500, costUsd: 0.3 },
        { model: 'claude-sonnet', totalTokens: 600, totalTokensWithoutCacheRead: 400, costUsd: 0.2 },
        { model: 'qwen', totalTokens: 500, totalTokensWithoutCacheRead: 300, costUsd: 0.1 }
      ]
    })

    expect(text).toContain('- 其余 2 项请打开 TokenBoard 查看。')
    expect(text).toContain('- 其余 1 项请打开 TokenBoard 查看。')
    expect(text).not.toContain('custom')
    expect(text).not.toContain('qwen')
  })

  test('builds DingTalk signed action card payload', async () => {
    const payload = await buildWebhookPayload({
      provider: 'dingtalk',
      webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=test',
      signingSecret: 'secret',
      report,
      now: new Date('2026-04-29T01:00:00.000Z')
    })
    const url = new URL(payload.url)

    expect(url.searchParams.get('timestamp')).toBe('1777424400000')
    expect(url.searchParams.get('sign')).toBe('271FYrVJTyHSiWISNOt9wkeJS60pGSCXu8bJqFB+Gqw=')
    expect(payload.body).toMatchObject({
      msgtype: 'actionCard',
      actionCard: {
        title: 'TokenBoard：Example token 日报',
        text: expect.stringContaining('## TokenBoard：Example token 日报'),
        btnOrientation: '0',
        singleTitle: '打开日报详情',
        singleURL: 'https://tokenboard.example.com/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      }
    })
    const text = (payload.body as { actionCard: { text: string } }).actionCard.text
    expect(text).toContain(
      '[打开日报详情](https://tokenboard.example.com/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)'
    )
    expect(text).not.toContain('<font')
  })

  test('keeps the DingTalk TokenBoard keyword and fallback link when report sharing is disabled', async () => {
    const text = formatDingTalkDailyReport({ ...report, reportUrl: undefined })
    const payload = await buildWebhookPayload({
      provider: 'dingtalk',
      webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=test',
      report: { ...report, reportUrl: undefined },
      now: new Date('2026-04-29T01:00:00.000Z')
    })

    expect(text).toContain('TokenBoard')
    expect(text).toContain('[查看排行榜](https://tokenboard.example.com/leaderboards)')
    expect(payload.body).toMatchObject({
      msgtype: 'actionCard',
      actionCard: {
        title: 'TokenBoard：Example token 日报',
        singleTitle: '查看排行榜',
        singleURL: 'https://tokenboard.example.com/leaderboards'
      }
    })
  })

  test('uses the public leaderboards button for DingTalk when no shared report URL exists', async () => {
    const payload = await buildWebhookPayload({
      provider: 'dingtalk',
      webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=test',
      report: { ...report, reportUrl: undefined },
      now: new Date('2026-04-29T01:00:00.000Z')
    })

    expect(payload.body).toMatchObject({
      msgtype: 'actionCard',
      actionCard: {
        title: 'TokenBoard：Example token 日报',
        text: expect.stringContaining('[查看排行榜](https://tokenboard.example.com/leaderboards)'),
        singleTitle: '查看排行榜',
        singleURL: 'https://tokenboard.example.com/leaderboards'
      }
    })
  })

  test('keeps DingTalk report links outside truncated markdown text', () => {
    const text = formatDingTalkDailyReport({
      ...report,
      displayName: 'Example'.repeat(1000),
      topModels: [
        {
          model: 'gpt-5'.repeat(5000),
          totalTokens: 1000,
          totalTokensWithoutCacheRead: 900,
          costUsd: 1
        }
      ]
    })

    expect(text).toContain('TokenBoard')
    expect(text).toContain('内容已截断')
    expect(text).toContain(
      '[打开日报详情](https://tokenboard.example.com/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)'
    )
    expect(
      text
        .trimEnd()
        .endsWith('[打开日报详情](https://tokenboard.example.com/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)')
    ).toBe(true)
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(20_000)
  })

  test('builds Feishu signed card payload', async () => {
    const payload = await buildWebhookPayload({
      provider: 'feishu',
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
      signingSecret: 'secret',
      report,
      now: new Date('2026-04-29T01:00:00.000Z')
    })

    expect(payload.url).toBe('https://open.feishu.cn/open-apis/bot/v2/hook/test')
    expect(payload.body).toMatchObject({
      timestamp: '1777424400',
      sign: 'gHYRDlE5oblzGdxSCvKCNHdIetIgJ8BKxQv+yMn4kvU=',
      msg_type: 'interactive',
      card: {
        schema: '2.0',
        header: {
          title: {
            tag: 'plain_text',
            content: 'TokenBoard：Example token 日报'
          }
        },
        body: {
          elements: [
            {
              tag: 'markdown',
              content: expect.stringContaining('> 2026-04-29 / Asia/Shanghai')
            },
            {
              tag: 'button',
              text: {
                tag: 'plain_text',
                content: '打开日报详情'
              },
              type: 'primary',
              behaviors: [
                {
                  type: 'open_url',
                  default_url: 'https://tokenboard.example.com/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
                }
              ]
            }
          ]
        }
      }
    })
    const content = (
      payload.body as {
        card: { body: { elements: Array<{ tag: string; content?: string }> } }
      }
    ).card.body.elements[0].content
    expect(content).not.toContain('[打开日报详情]')
    expect((payload.body as { card: { elements?: unknown } }).card.elements).toBeUndefined()
  })

  test('uses the public leaderboards button for Feishu when no shared report URL exists', async () => {
    const payload = await buildWebhookPayload({
      provider: 'feishu',
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
      report: { ...report, reportUrl: undefined },
      now: new Date('2026-04-29T01:00:00.000Z')
    })

    expect(payload.body).toMatchObject({
      msg_type: 'interactive',
      card: {
        schema: '2.0',
        header: {
          title: {
            content: 'TokenBoard：Example token 日报'
          }
        },
        body: {
          elements: [
            {
              tag: 'markdown',
              content: expect.stringContaining('> 2026-04-29 / Asia/Shanghai')
            },
            {
              tag: 'button',
              text: {
                tag: 'plain_text',
                content: '查看排行榜'
              },
              type: 'primary',
              behaviors: [
                {
                  type: 'open_url',
                  default_url: 'https://tokenboard.example.com/leaderboards'
                }
              ]
            }
          ]
        }
      }
    })
    const content = (
      payload.body as {
        card: { body: { elements: Array<{ tag: string; content?: string }> } }
      }
    ).card.body.elements[0].content
    expect(content).toContain('**主要来源**')
    expect(content).not.toContain('[查看排行榜]')
    expect((payload.body as { card: { elements?: unknown } }).card.elements).toBeUndefined()
  })

  test('limits Feishu interactive card markdown payloads under the webhook body budget', async () => {
    const payload = await buildWebhookPayload({
      provider: 'feishu',
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
      report: {
        ...report,
        displayName: 'Example'.repeat(1000),
        topModels: [
          {
            model: 'gpt-5'.repeat(5000),
            totalTokens: 1000,
            totalTokensWithoutCacheRead: 900,
            costUsd: 1
          }
        ]
      },
      now: new Date('2026-04-29T01:00:00.000Z')
    })
    const content = (
      payload.body as {
        card: { body: { elements: Array<{ content: string }> } }
      }
    ).card.body.elements[0].content
    const title = (
      payload.body as {
        card: { header: { title: { content: string } } }
      }
    ).card.header.title.content

    expect(content).toContain('内容已截断')
    expect(title).toContain('...')
    expect(new TextEncoder().encode(content).byteLength).toBeLessThanOrEqual(14 * 1024)
    expect(new TextEncoder().encode(JSON.stringify(payload.body)).byteLength).toBeLessThanOrEqual(20 * 1024)
  })

  // Feishu cards receive the same user-controlled strings the WeCom and DingTalk paths escape,
  // so they must be escaped too — otherwise a display name or model id carrying markup lands in
  // the card body verbatim. Both providers encode `&`/`<`/`>` and flatten newlines.
  test('escapes user-controlled fields in the Feishu card body', () => {
    const injectionReport: DailyTokenReport = {
      ...report,
      displayName: '<script>alert(1)</script>',
      timezone: 'UTC+8 & <b>x</b>',
      sourceSplit: [{ source: 'codex', totalTokens: 100, totalTokensWithoutCacheRead: 80 }],
      topModels: [
        {
          model: 'gpt-<script>5</script>',
          totalTokens: 100,
          totalTokensWithoutCacheRead: 80,
          costUsd: 0.5,
          sourceSplit: [{ source: 'codex' }]
        }
      ]
    }

    const text = formatFeishuDailyReport(injectionReport)

    expect(text).not.toContain('<script>')
    expect(text).toContain('&lt;script&gt;')
    expect(text).toContain('gpt-&lt;script&gt;5&lt;/script&gt;')
    // The `&` and `<` in the timezone are entity-encoded, not passed through raw.
    expect(text).toContain('UTC+8 &amp; &lt;b&gt;x&lt;/b&gt;')
  })

  // Lark markdown treats a backslash as an escape, so the characters that open emphasis, code
  // spans or links would swallow the card's own markup when a value contains them literally.
  // The timezone and model id both reach the card body; the display name goes to the card title
  // as `plain_text`, which is not parsed as markdown.
  test('escapes the markdown structural characters a Lark value could otherwise trigger', () => {
    const injectionReport: DailyTokenReport = {
      ...report,
      timezone: '**x**',
      sourceSplit: [{ source: 'codex', totalTokens: 100, totalTokensWithoutCacheRead: 80 }],
      topModels: [
        {
          model: 'gpt_5 *flash* `code` [link](https://x) ~strike~',
          totalTokens: 100,
          totalTokensWithoutCacheRead: 80,
          costUsd: 0.5,
          sourceSplit: [{ source: 'codex' }]
        }
      ]
    }

    const text = formatFeishuDailyReport(injectionReport)

    expect(text).toContain('\\*\\*x\\*\\*')
    // Escaping the brackets is what breaks the link syntax; the parentheses alone do not.
    expect(text).toContain('gpt\\_5 \\*flash\\* \\`code\\` \\[link\\](https://x) \\~strike\\~')
    // The raw, unescaped form would let the card render its own emphasis.
    expect(text).not.toContain('**x**')
    expect(text).not.toContain('gpt_5 *flash*')
  })
})

// The headline figure of every list item between two section markers. Each template writes a row as
// `- [**]name[**]：<number> token`, and nothing on the detail line underneath matches (its figure
// has no colon directly in front of it), so this reads exactly the primary numbers.
function rowTotals(text: string, from: string, to: string | null) {
  const start = text.indexOf(from)
  if (start < 0) throw new Error(`missing section: ${from}`)
  const end = to === null ? text.length : text.indexOf(to, start)
  if (end < 0) throw new Error(`missing section: ${to}`)
  const rows = [...text.slice(start, end).matchAll(/：([\d,]+) token/g)]
  return rows.map((match) => Number(match[1].replace(/,/g, '')))
}
