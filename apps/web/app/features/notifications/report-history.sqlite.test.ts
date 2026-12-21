import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createSqliteD1, runSql } from '../../test/sqlite-d1'
import { scheduleSlotForDelivery } from './delivery-helpers'
import type { DueWebhookSubscription } from './queries'
import { listDailyReportHistory, saveDailyReportHistory } from './report-history'

const migrationsDir = join(process.cwd(), 'db/migrations')

async function insertHistoryRows(
  db: ReturnType<typeof createSqliteD1>,
  count: number,
  startDate: string,
  spanDays: number,
  idOffset = 0
) {
  const start = new Date(`${startDate}T00:00:00.000Z`)
  const statements: D1PreparedStatement[] = []
  for (let index = 0; index < count; index += 1) {
    const day = new Date(start.getTime() + (index % spanDays) * 86_400_000)
    const reportDate = day.toISOString().slice(0, 10)
    // The within-day sequence (not the global index) maps to the clock time,
    // so each day's rows stay unique as long as count/spanDays <= 1440.
    const seq = Math.floor(index / spanDays)
    const minute = String(seq % 60).padStart(2, '0')
    const hour = String(Math.floor(seq / 60) % 24).padStart(2, '0')
    const generatedAt = new Date(start.getTime() + index * 60_000).toISOString()
    statements.push(
      db
        .prepare(
          `INSERT INTO daily_report_history (
          id, user_id, report_date, schedule_slot, display_name, timezone, dashboard_url,
          total_tokens, total_tokens_without_cache_read, cache_read_rate, cost_usd, session_count,
          source_split, top_models, generated_at, updated_at
        ) VALUES (?, 'user_1', ?, ?, 'Example', 'UTC', 'https://tokenboard.example.com/dashboard',
          1, 1, 0, 0, 1, '[]', '[]', ?, ?)`
        )
        .bind(
          `drr_${String(index + idOffset).padStart(32, '0')}`,
          reportDate,
          `UTC#${reportDate}T${hour}:${minute}`,
          generatedAt,
          generatedAt
        )
    )
  }
  await db.batch(statements)
}

function zoneSubscription(timezone: string, nextRunAt: string) {
  return {
    id: 'sub_1',
    userId: 'user_1',
    timezone,
    scheduleTimesLocal: ['09:00'],
    scheduleWeekdays: [],
    nextRunAt,
    pendingScheduleSlot: null,
    failureCount: 0
  } as unknown as DueWebhookSubscription
}

describe('daily report history sqlite contract', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('keeps both rows when two timezones deliver at the same local time and date', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-report-history-zones-'))
    tempDirs.push(tempDir)
    const dbPath = join(tempDir, 'report-history-zones.db')
    runSql(
      dbPath,
      [
        readMigration('0000_initial.sql'),
        readMigration('0003_better_auth.sql'),
        readMigration('0015_daily_report_history.sql'),
        readMigration('0020_daily_report_share_controls.sql'),
        readMigration('0043_report_history_unpriced.sql')
      ].join('\n')
    )
    seedUserAndProfile(dbPath)
    const db = createSqliteD1(dbPath)

    const utcSlot = scheduleSlotForDelivery(
      'daily',
      zoneSubscription('UTC', '2026-04-29T09:00:00.000Z'),
      '2026-04-29'
    ) as string
    const shanghaiSlot = scheduleSlotForDelivery(
      'daily',
      zoneSubscription('Asia/Shanghai', '2026-04-29T01:00:00.000Z'),
      '2026-04-29'
    ) as string

    await saveDailyReportHistory({
      db,
      userId: 'user_1',
      report: report(1200),
      scheduleSlot: utcSlot,
      generatedAt: new Date('2026-04-29T09:00:05.000Z'),
      id: 'drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      origin: 'https://tokenboard.example.com'
    })
    await saveDailyReportHistory({
      db,
      userId: 'user_1',
      report: report(1500),
      scheduleSlot: shanghaiSlot,
      generatedAt: new Date('2026-04-29T01:00:05.000Z'),
      id: 'drr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      origin: 'https://tokenboard.example.com'
    })

    const history = await listDailyReportHistory({
      db,
      userId: 'user_1',
      retentionDays: 30,
      now: new Date('2026-04-30T02:00:00.000Z')
    })
    expect(history).toHaveLength(2)
    expect(new Set(history.map((item) => item.scheduleSlot))).toEqual(new Set([utcSlot, shanghaiSlot]))
  })

  test('keeps every in-window row when schedule churn exceeds the current subscription ceilings', async () => {
    // History rows outlive subscription deletion and schedule edits (service.ts
    // deleteWebhookSubscription leaves them), so the in-window row count is not
    // bounded by today's subscription ceilings. The stored rows are UTC, so at
    // now=2026-04-30T02:00Z their per-row cutoff is 2026-04-01: the 03-29 rows
    // fall below the SQL bound (no timezone can read them) and the 03-31 rows
    // survive SQL but the per-row filter rejects them. Every row from 04-01 on
    // must come back — 2900 of the 3000 — proving the SQL bound only cuts rows
    // the per-row filter would also reject, and the cap does not truncate.
    const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-report-history-churn-'))
    tempDirs.push(tempDir)
    const dbPath = join(tempDir, 'report-history-churn.db')
    runSql(
      dbPath,
      [
        readMigration('0000_initial.sql'),
        readMigration('0003_better_auth.sql'),
        readMigration('0015_daily_report_history.sql'),
        readMigration('0020_daily_report_share_controls.sql'),
        readMigration('0043_report_history_unpriced.sql')
      ].join('\n')
    )
    seedUserAndProfile(dbPath)
    const db = createSqliteD1(dbPath)

    await insertHistoryRows(db, 3000, '2026-03-31', 30)
    await insertHistoryRows(db, 40, '2026-03-29', 1, 3000)

    const history = await listDailyReportHistory({
      db,
      userId: 'user_1',
      retentionDays: 30,
      now: new Date('2026-04-30T02:00:00.000Z')
    })
    expect(history).toHaveLength(2900)
    expect(history.every((item) => item.reportDate >= '2026-04-01')).toBe(true)
  }, 120_000)

  // The card must show every row its owner can still act on. A display cap
  // derived from today's subscription ceilings (rows-per-day × schedule times)
  // silently hides rows that multi-subscription accounts and schedule churn
  // legitimately produce, and every hidden row loses its revoke entry.
  test('shows every in-window row when the caller sets no display limit', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-report-history-display-'))
    tempDirs.push(tempDir)
    const dbPath = join(tempDir, 'report-history-display.db')
    runSql(
      dbPath,
      [
        readMigration('0000_initial.sql'),
        readMigration('0003_better_auth.sql'),
        readMigration('0015_daily_report_history.sql'),
        readMigration('0020_daily_report_share_controls.sql'),
        readMigration('0043_report_history_unpriced.sql')
      ].join('\n')
    )
    seedUserAndProfile(dbPath)
    const db = createSqliteD1(dbPath)

    // 10 days with 30 slots each: several subscriptions' worth per day, well
    // past the old rows-per-day × schedule-times window of 120.
    await insertHistoryRows(db, 300, '2026-04-25', 10)

    const history = await listDailyReportHistory({
      db,
      userId: 'user_1',
      retentionDays: 30,
      now: new Date('2026-04-30T02:00:00.000Z')
    })
    expect(history).toHaveLength(300)
  }, 120_000)

  test('the abuse valve truncates a runaway account to its newest 5000 rows', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-report-history-valve-'))
    tempDirs.push(tempDir)
    const dbPath = join(tempDir, 'report-history-valve.db')
    runSql(
      dbPath,
      [
        readMigration('0000_initial.sql'),
        readMigration('0003_better_auth.sql'),
        readMigration('0015_daily_report_history.sql'),
        readMigration('0020_daily_report_share_controls.sql'),
        readMigration('0043_report_history_unpriced.sql')
      ].join('\n')
    )
    seedUserAndProfile(dbPath)
    const db = createSqliteD1(dbPath)

    await insertHistoryRows(db, 5010, '2026-04-20', 7)

    const history = await listDailyReportHistory({
      db,
      userId: 'user_1',
      limit: 6000,
      retentionDays: 30,
      now: new Date('2026-04-30T02:00:00.000Z')
    })
    expect(history).toHaveLength(5000)
    expect(history[0].id).toBe(`drr_${String(5009).padStart(32, '0')}`)
    expect(history.at(-1)?.id).toBe(`drr_${String(10).padStart(32, '0')}`)
  }, 120_000)

  test('persists new and existing rows through real sqlite RETURNING statements', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-report-history-'))
    tempDirs.push(tempDir)
    const dbPath = join(tempDir, 'report-history.db')
    runSql(
      dbPath,
      [
        readMigration('0000_initial.sql'),
        readMigration('0003_better_auth.sql'),
        readMigration('0015_daily_report_history.sql'),
        readMigration('0020_daily_report_share_controls.sql'),
        readMigration('0043_report_history_unpriced.sql')
      ].join('\n')
    )
    seedUserAndProfile(dbPath)
    const db = createSqliteD1(dbPath)

    const created = await saveDailyReportHistory({
      db,
      userId: 'user_1',
      report: report(1200),
      scheduleSlot: '2026-04-29T18:00',
      generatedAt: new Date('2026-04-29T10:00:00.000Z'),
      id: 'drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      origin: 'https://tokenboard.example.com'
    })

    const updated = await saveDailyReportHistory({
      db,
      userId: 'user_1',
      // The update path must write the marker as well as the insert path does.
      report: report(1500, { unpriced: true }),
      scheduleSlot: '2026-04-29T18:00',
      generatedAt: new Date('2026-04-29T11:00:00.000Z'),
      id: 'drr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      origin: 'https://tokenboard.example.com'
    })

    expect(created).toEqual({
      id: 'drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      reportUrl: 'https://tokenboard.example.com/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      isNew: true,
      shareRevokedAt: null
    })
    expect(updated).toEqual({
      id: 'drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      reportUrl: 'https://tokenboard.example.com/reports/daily/drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      isNew: false,
      shareRevokedAt: null
    })

    const row = await db
      .prepare(
        'SELECT id, total_tokens as totalTokens, unpriced, generated_at as generatedAt FROM daily_report_history'
      )
      .bind()
      .first<{ id: string; totalTokens: number; unpriced: number; generatedAt: string }>()
    expect(row).toEqual({
      id: 'drr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      totalTokens: 1500,
      unpriced: 1,
      generatedAt: '2026-04-29T11:00:00.000Z'
    })

    const history = await listDailyReportHistory({
      db,
      userId: 'user_1',
      limit: 1,
      retentionDays: 30,
      now: new Date('2026-04-30T02:00:00.000Z')
    })

    expect(history[0]?.sourceSplit[0]).toEqual({
      source: 'codex',
      totalTokens: 1500,
      totalTokensWithoutCacheRead: 1400,
      cacheReadRate: 100 / 1500
    })
    expect(history[0]?.topModels[0]).toEqual({
      model: 'gpt-5',
      totalTokens: 1500,
      totalTokensWithoutCacheRead: 1400,
      cacheReadRate: 100 / 1500,
      costUsd: 1.23,
      unpriced: false
    })
  })
})

function readMigration(name: string) {
  return readFileSync(join(migrationsDir, name), 'utf8')
}

function seedUserAndProfile(dbPath: string) {
  runSql(
    dbPath,
    [
      "INSERT INTO users (id, email, email_verified, created_at, updated_at) VALUES ('user_1', 'user@example.com', 1, '2026-04-29T00:00:00.000Z', '2026-04-29T00:00:00.000Z');",
      "INSERT INTO profiles (user_id, slug, display_name, created_at, updated_at) VALUES ('user_1', 'example', 'Example', '2026-04-29T00:00:00.000Z', '2026-04-29T00:00:00.000Z');"
    ].join('\n')
  )
}

function report(totalTokens: number, overrides: { unpriced?: boolean } = {}) {
  return {
    displayName: 'Example',
    reportDate: '2026-04-29',
    timezone: 'Asia/Shanghai',
    dashboardUrl: 'https://tokenboard.example.com/dashboard',
    totalTokens,
    totalTokensWithoutCacheRead: totalTokens - 100,
    cacheReadRate: 100 / totalTokens,
    costUsd: 1.23,
    unpriced: overrides.unpriced,
    sessionCount: 4,
    sourceSplit: [
      {
        source: 'codex',
        totalTokens,
        totalTokensWithoutCacheRead: totalTokens - 100,
        cacheReadRate: 100 / totalTokens
      }
    ],
    topModels: [
      {
        model: 'gpt-5',
        totalTokens,
        totalTokensWithoutCacheRead: totalTokens - 100,
        cacheReadRate: 100 / totalTokens,
        costUsd: 1.23
      }
    ]
  }
}
