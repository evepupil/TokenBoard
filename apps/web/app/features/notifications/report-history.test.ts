import { describe, expect, test } from 'vitest'
import type { DailyTokenReport } from './adapters'
import {
  dailyReportHistoryRetentionDays,
  listDailyReportHistory,
  pruneExpiredDailyReportHistory,
  pruneExpiredDailyReportHistoryForAllUsers,
  retentionCutoffDate
} from './report-history'
import { pruneDailyReportHistoryAfterDelivery } from './report-history-delivery'

describe('daily report history', () => {
  test('uses the default retention when no override is configured', () => {
    expect(dailyReportHistoryRetentionDays({})).toBe(30)
  })

  test.each([
    ['7', 7],
    ['31', 31]
  ])('reads a configured retention value', (value, expected) => {
    expect(
      dailyReportHistoryRetentionDays({
        TOKENBOARD_DAILY_REPORT_HISTORY_DAYS: value
      })
    ).toBe(expected)
  })

  test.each(['', '0', '32', 'abc', '7.5'])('rejects invalid retention value %s', (value) => {
    expect(() =>
      dailyReportHistoryRetentionDays({
        TOKENBOARD_DAILY_REPORT_HISTORY_DAYS: value
      })
    ).toThrow('TOKENBOARD_DAILY_REPORT_HISTORY_DAYS must be an integer from 1 to 31')
  })

  test('calculates the retention cutoff date including the current day', () => {
    expect(retentionCutoffDate('2026-04-29', 30)).toBe('2026-03-31')
  })

  test('lists history rows and parses stored JSON details', async () => {
    const statements: string[] = []
    const bindings: unknown[][] = []
    const db = statementDb({
      statements,
      bindings,
      rows: [historyRow()]
    })

    const history = await listDailyReportHistory({
      db,
      userId: 'user_1',
      now: new Date('2026-04-30T00:00:00.000Z')
    })

    expect(statements[0]).toContain('ORDER BY generated_at DESC, schedule_slot DESC')
    expect(bindings[0]).toEqual(['user_1', '2026-03-31', 5000])
    expect(history).toHaveLength(1)
    expect(history[0].sourceSplit[0]).toEqual({
      source: 'codex',
      totalTokens: 1200,
      totalTokensWithoutCacheRead: 900,
      inputTokens: 700,
      cacheReadTokens: 300,
      cacheHitRate: 0.3,
      cacheReadRate: 0.25
    })
    // The share page derives the hit rate from these totals, so the parser
    // must round-trip them, not just the rate the writer already computed.
    expect(history[0].topModels[0]).toMatchObject({ inputTokens: 700, cacheReadTokens: 300, cacheHitRate: 0.3 })
    expect(history[0].scheduleSlot).toBe('2026-04-29T18:00')
    expect(history[0].reportUrl).toBe('/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    expect(history[0].topModels[0].model).toBe('gpt-5')
  })

  test('lists the oldest in-window row while UTC is a day ahead of the owner calendar', async () => {
    // Same boundary as the detail read: the sweep keeps 2026-03-31 for a
    // Los Angeles owner at 02:00Z, so the card must keep linking it.
    const db = statementDb({
      rows: [
        { ...historyRow(), reportDate: '2026-03-31', timezone: 'America/Los_Angeles' },
        {
          ...historyRow(),
          id: 'drr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          reportDate: '2026-03-30',
          timezone: 'America/Los_Angeles'
        }
      ]
    })

    const history = await listDailyReportHistory({
      db,
      userId: 'user_1',
      retentionDays: 30,
      now: new Date('2026-04-30T02:00:00.000Z')
    })

    expect(history.map((row) => row.reportDate)).toEqual(['2026-03-31'])
  })

  test('marks invalid stored history JSON shape instead of failing the page', async () => {
    const db = statementDb({
      rows: [
        {
          id: 'drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          displayName: 'Example',
          reportDate: '2026-04-29',
          scheduleSlot: '2026-04-29T18:00',
          timezone: 'Asia/Shanghai',
          dashboardUrl: 'https://tokenboard.example.com/dashboard',
          totalTokens: 1200,
          totalTokensWithoutCacheRead: 900,
          cacheReadRate: 0.25,
          costUsd: 1.23,
          sessionCount: 4,
          sourceSplit: '{}',
          topModels: JSON.stringify(sampleReport().topModels),
          generatedAt: '2026-04-29T10:00:00.000Z',
          updatedAt: '2026-04-29T10:00:00.000Z'
        }
      ]
    })

    const history = await listDailyReportHistory({
      db,
      userId: 'user_1',
      now: new Date('2026-04-30T00:00:00.000Z')
    })

    expect(history[0].sourceSplit).toEqual([])
    expect(history[0].topModels[0].model).toBe('gpt-5')
    expect(history[0].detailsParseError).toBe('Invalid daily report history source_split')
  })

  test('marks malformed stored history JSON instead of failing the page', async () => {
    const db = statementDb({
      rows: [
        {
          id: 'drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          displayName: 'Example',
          reportDate: '2026-04-29',
          scheduleSlot: '2026-04-29T18:00',
          timezone: 'Asia/Shanghai',
          dashboardUrl: 'https://tokenboard.example.com/dashboard',
          totalTokens: 1200,
          totalTokensWithoutCacheRead: 900,
          cacheReadRate: 0.25,
          costUsd: 1.23,
          sessionCount: 4,
          sourceSplit: '{',
          topModels: JSON.stringify(sampleReport().topModels),
          generatedAt: '2026-04-29T10:00:00.000Z',
          updatedAt: '2026-04-29T10:00:00.000Z'
        }
      ]
    })

    const history = await listDailyReportHistory({
      db,
      userId: 'user_1',
      now: new Date('2026-04-30T00:00:00.000Z')
    })

    expect(history[0].sourceSplit).toEqual([])
    expect(history[0].detailsParseError).toBe('Invalid daily report history source_split')
  })

  test('the per-delivery prune anchors at the previous UTC day, not the delivery local date', async () => {
    // At 23:00Z the UTC+14 zone is already on 2026-05-01, so this delivery's
    // local report date is real; pruning by it would cut at 2026-04-02 and
    // delete rows an earlier timezone still covers. The conservative
    // reference cuts at 2026-03-31 instead, and the per-row read cutoff
    // handles visibility.
    const statements: string[] = []
    const bindings: unknown[][] = []
    const db = statementDb({ statements, bindings })

    await pruneDailyReportHistoryAfterDelivery({
      env: { DB: db } as never,
      subscription: { userId: 'user_1' } as never,
      retentionDays: 30,
      now: new Date('2026-04-30T23:00:00.000Z')
    })

    const deleteIndex = statements.findIndex((sql) =>
      sql.includes('DELETE FROM daily_report_history WHERE user_id = ?')
    )
    expect(bindings[deleteIndex]).toEqual(['user_1', '2026-03-31'])
  })

  test('bounds the list query with a conservative lower date and a capped candidate set', async () => {
    const statements: string[] = []
    const bindings: unknown[][] = []
    const db = statementDb({ statements, bindings })

    await listDailyReportHistory({
      db,
      userId: 'user_1',
      limit: 120,
      retentionDays: 30,
      now: new Date('2026-04-30T02:00:00.000Z')
    })

    const listIndex = statements.findIndex(
      (sql) => sql.includes('FROM daily_report_history') && sql.includes('ORDER BY generated_at DESC')
    )
    // The earliest cutoff any timezone can compute is UTC today - retentionDays,
    // so the SQL bound must not be later; the cap is the flat abuse valve,
    // intentionally above anything the current subscription ceilings imply.
    expect(bindings[listIndex]).toEqual(['user_1', '2026-03-31', 5000])
  })

  test('prunes rows older than the configured retention window', async () => {
    const statements: string[] = []
    const bindings: unknown[][] = []
    const db = statementDb({ statements, bindings })

    await pruneExpiredDailyReportHistory({
      db,
      userId: 'user_1',
      reportDate: '2026-04-29',
      retentionDays: 7
    })

    expect(statements[0]).toContain('DELETE FROM daily_report_history WHERE user_id = ? AND report_date < ?')
    expect(bindings[0]).toEqual(['user_1', '2026-04-23'])
  })

  // The per-delivery prune never runs for a user who turned their webhook off, so the scheduled
  // sweep has to cover every user without a user filter.
  test('sweeps expired rows for every user regardless of delivery', async () => {
    const statements: string[] = []
    const bindings: unknown[][] = []
    const db = statementDb({ statements, bindings })

    await pruneExpiredDailyReportHistoryForAllUsers({
      db,
      referenceDate: '2026-04-29',
      retentionDays: 7
    })

    expect(statements[0]).toBe('DELETE FROM daily_report_history WHERE report_date < ?')
    expect(bindings[0]).toEqual(['2026-04-23'])
  })
})

function sampleReport(): DailyTokenReport {
  return {
    displayName: 'Example',
    reportDate: '2026-04-29',
    timezone: 'Asia/Shanghai',
    dashboardUrl: 'https://tokenboard.example.com/dashboard',
    totalTokens: 1200,
    totalTokensWithoutCacheRead: 900,
    cacheReadRate: 0.25,
    costUsd: 1.23,
    sessionCount: 4,
    sourceSplit: [
      {
        source: 'codex',
        totalTokens: 1200,
        totalTokensWithoutCacheRead: 900,
        inputTokens: 700,
        cacheReadTokens: 300,
        cacheHitRate: 0.3,
        cacheReadRate: 0.25
      }
    ],
    topModels: [
      {
        model: 'gpt-5',
        totalTokens: 1200,
        totalTokensWithoutCacheRead: 900,
        inputTokens: 700,
        cacheReadTokens: 300,
        cacheHitRate: 0.3,
        cacheReadRate: 0.25,
        costUsd: 1.23
      }
    ]
  }
}

function historyRow() {
  return {
    id: 'drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    displayName: 'Example',
    reportDate: '2026-04-29',
    scheduleSlot: '2026-04-29T18:00',
    timezone: 'Asia/Shanghai',
    dashboardUrl: 'https://tokenboard.example.com/dashboard',
    totalTokens: 1200,
    totalTokensWithoutCacheRead: 900,
    cacheReadRate: 0.25,
    costUsd: 1.23,
    sessionCount: 4,
    sourceSplit: JSON.stringify(sampleReport().sourceSplit),
    topModels: JSON.stringify(sampleReport().topModels),
    generatedAt: '2026-04-29T10:00:00.000Z',
    updatedAt: '2026-04-29T10:00:00.000Z',
    shareRevokedAt: null,
    shareEnabled: 1
  }
}

function statementDb(input: { statements?: string[]; bindings?: unknown[][]; rows?: Array<Record<string, unknown>> }) {
  return {
    prepare(sql: string) {
      input.statements?.push(sql)
      return {
        bind(...values: unknown[]) {
          input.bindings?.push(values)
          return {
            async run() {
              return { meta: { changes: 1 } }
            },
            async all() {
              return { results: input.rows ?? [] }
            },
            async first() {
              return input.rows?.[0] ?? null
            }
          }
        }
      }
    }
  } as unknown as D1Database
}
