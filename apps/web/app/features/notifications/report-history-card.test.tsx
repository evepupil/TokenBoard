import { renderToString } from 'hono/jsx/dom/server'
import { describe, expect, test } from 'vitest'
import { DailyReportHistoryCard } from './report-history-card'
import type { DailyReportHistoryItem } from './report-history-item'

describe('DailyReportHistoryCard', () => {
  test('keeps Antigravity cost-unavailable labels in top model details', async () => {
    const html = await renderToString(
      <DailyReportHistoryCard
        dailyReportShareEnabled
        retentionDays={30}
        reportHistory={[
          {
            id: 'drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            displayName: 'Example',
            reportDate: '2026-04-29',
            scheduleSlot: '2026-04-29T18:00',
            timezone: 'Asia/Shanghai',
            dashboardUrl: 'https://tokenboard.example.com/dashboard',
            totalTokens: 300,
            totalTokensWithoutCacheRead: 260,
            cacheReadRate: 0.13,
            costUsd: 0,
            sessionCount: 1,
            reportUrl: '/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            shareRevokedAt: null,
            sourceSplit: [
              {
                source: 'antigravity-cli',
                totalTokens: 300,
                totalTokensWithoutCacheRead: 260,
                cacheReadRate: 0.13
              }
            ],
            topModels: [
              {
                model: 'Gemini 3.5 Flash (Medium)',
                totalTokens: 300,
                totalTokensWithoutCacheRead: 260,
                cacheReadRate: 0.13,
                costUsd: 0
              }
            ],
            generatedAt: '2026-04-29T10:00:00.000Z',
            updatedAt: '2026-04-29T10:00:00.000Z'
          }
        ]}
      />
    )

    expect(html).toContain('$0.00 (Antigravity CLI 费用不可用)')
  })

  test('renders the local time of a zone-prefixed slot, not the timezone name', async () => {
    // `UTC` and `Asia/Tokyo` contain a capital T; slicing from the first T of
    // a prefixed slot would render `C#2026-04-29T09:00` instead of the time.
    const render = (scheduleSlot: string, timezone: string) =>
      renderToString(
        <DailyReportHistoryCard
          dailyReportShareEnabled
          retentionDays={30}
          reportHistory={[
            {
              id: 'drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              displayName: 'Example',
              reportDate: '2026-04-29',
              scheduleSlot,
              timezone,
              dashboardUrl: 'https://tokenboard.example.com/dashboard',
              totalTokens: 300,
              totalTokensWithoutCacheRead: 260,
              cacheReadRate: 0.13,
              costUsd: 0,
              sessionCount: 1,
              reportUrl: '/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              shareRevokedAt: null,
              sourceSplit: [],
              topModels: [],
              generatedAt: '2026-04-29T10:00:00.000Z',
              updatedAt: '2026-04-29T10:00:00.000Z'
            }
          ]}
        />
      )

    const utc = await render('UTC#2026-04-29T09:00', 'UTC')
    expect(utc).toMatch(/09:00\s+·\s+UTC/)
    expect(utc).not.toContain('C#2026-04-29')

    const tokyo = await render('Asia/Tokyo#2026-04-29T18:00', 'Asia/Tokyo')
    expect(tokyo).toMatch(/18:00\s+·\s+Asia\/Tokyo/)
    expect(tokyo).not.toContain('okyo#2026-04-29')
  })

  test('does not display a cached amount when report details are invalid', async () => {
    const html = await renderToString(
      <DailyReportHistoryCard
        dailyReportShareEnabled
        retentionDays={30}
        reportHistory={[
          {
            id: 'drr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            displayName: 'Example',
            reportDate: '2026-04-29',
            scheduleSlot: '2026-04-29T18:00',
            timezone: 'Asia/Shanghai',
            dashboardUrl: 'https://tokenboard.example.com/dashboard',
            totalTokens: 300,
            totalTokensWithoutCacheRead: 260,
            cacheReadRate: 0.13,
            costUsd: 1.23,
            sessionCount: 1,
            reportUrl: '/reports/daily/drr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            shareRevokedAt: null,
            sourceSplit: [],
            topModels: [],
            detailsParseError: 'Invalid daily report history source_split',
            generatedAt: '2026-04-29T10:00:00.000Z',
            updatedAt: '2026-04-29T10:00:00.000Z'
          }
        ]}
      />
    )

    expect(html).toContain('费用不可用（历史明细异常）')
    expect(html).not.toContain('$1.23')
  })

  test('adds the snapshot-basis footnote to the model detail when the history item is unpriced', async () => {
    const item = (unpriced: boolean): DailyReportHistoryItem => ({
      id: 'drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      displayName: 'Example',
      reportDate: '2026-04-29',
      scheduleSlot: '2026-04-29T18:00',
      timezone: 'Asia/Shanghai',
      dashboardUrl: 'https://tokenboard.example.com/dashboard',
      totalTokens: 300,
      totalTokensWithoutCacheRead: 260,
      cacheReadRate: 0.13,
      costUsd: 0,
      unpriced,
      sessionCount: 1,
      reportUrl: '/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      shareRevokedAt: null,
      sourceSplit: [
        {
          source: 'codex',
          totalTokens: 300,
          totalTokensWithoutCacheRead: 260,
          cacheReadRate: 0.13
        }
      ],
      topModels: [
        {
          model: 'gpt-5',
          totalTokens: 300,
          totalTokensWithoutCacheRead: 260,
          cacheReadRate: 0.13,
          costUsd: 0,
          unpriced: true
        }
      ],
      generatedAt: '2026-04-29T10:00:00.000Z',
      updatedAt: '2026-04-29T10:00:00.000Z'
    })

    const unpricedHtml = await renderToString(
      <DailyReportHistoryCard dailyReportShareEnabled retentionDays={30} reportHistory={[item(true)]} />
    )
    expect(unpricedHtml).toContain('模型明细金额为快照当时口径')

    const pricedHtml = await renderToString(
      <DailyReportHistoryCard dailyReportShareEnabled retentionDays={30} reportHistory={[item(false)]} />
    )
    expect(pricedHtml).not.toContain('模型明细金额为快照当时口径')

    // The footnote's referent is the per-model amounts: with an empty detail list the card
    // shows 「暂无数据」 and no amount reads as exact, so the footnote is not owed. sourceSplit
    // stays non-empty, so 「暂无数据」 can only come from the model list.
    const emptyHtml = await renderToString(
      <DailyReportHistoryCard
        dailyReportShareEnabled
        retentionDays={30}
        reportHistory={[{ ...item(true), topModels: [] }]}
      />
    )
    expect(emptyHtml).toContain('暂无数据')
    expect(emptyHtml).not.toContain('模型明细金额为快照当时口径')
  })
})
