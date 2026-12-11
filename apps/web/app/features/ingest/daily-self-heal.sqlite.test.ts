import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createSqliteD1, runSql } from '../../test/sqlite-d1'
import { runDailyUsageSelfHeal, dailySelfHealKeyLimit, dailySelfHealUserLimit } from './repository/daily-self-heal'
import { upsertUsageSnapshots, type IngestRecord } from './repository'

const migrationsDir = resolve(import.meta.dirname, '../../../db/migrations')
const migrationFiles = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.sql'))
  .sort()

describe('daily usage self-heal', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('repairs a wrong summary, a wrong totals row, and an orphan summary', async () => {
    const db = await createHealDb(tempDirs)
    await seedUser(db, 'heal-user')
    const record = makeRecord({ userId: 'heal-user' })
    await upsertUsageSnapshots(db, [record])

    await db
      .prepare(`UPDATE daily_usage_summary SET total_tokens = 7, cost_usd = 0 WHERE user_id = ?`)
      .bind('heal-user')
      .run()
    await db
      .prepare(`UPDATE user_usage_totals SET total_tokens = 9, cost_usd = 0 WHERE user_id = ?`)
      .bind('heal-user')
      .run()

    // A summary whose raw row no longer exists must be removed and subtracted from totals.
    await db
      .prepare(
        `INSERT INTO daily_usage_summary (
           user_id, usage_date, source, model, timezone, input_tokens, output_tokens,
           cache_creation_tokens, cache_read_tokens, total_tokens,
           total_tokens_without_cache_read, cost_usd, session_count, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind('heal-user', '2026-11-19', 'codex', 'gpt-5', 'UTC', 10, 10, 0, 0, 20, 20, 1, 1, '2026-11-19T00:00:00.000Z')
      .run()

    const repaired = await drainSelfHeal(db, new Date('2026-11-25T02:00:00.000Z'))

    expect(repaired.summariesHealed).toBeGreaterThan(0)
    expect(repaired.totalsHealed).toBeGreaterThan(0)
    expect(repaired.orphansRemoved).toBe(1)

    const summary = await scalar(db, `SELECT total_tokens FROM daily_usage_summary WHERE user_id = 'heal-user'`)
    expect(summary).toBe(record.totalTokens)
    const totals = await scalar(db, `SELECT total_tokens FROM user_usage_totals WHERE user_id = 'heal-user'`)
    expect(totals).toBe(record.totalTokens)

    const orphan = await scalar(
      db,
      `SELECT COUNT(*) FROM daily_usage_summary WHERE user_id = 'heal-user' AND usage_date = '2026-11-19'`
    )
    expect(orphan).toBe(0)
  })

  test('keeps its own state row and leaves the initial backfill marker alone', async () => {
    const db = await createHealDb(tempDirs)
    await seedUser(db, 'state-user')
    await upsertUsageSnapshots(db, [makeRecord({ userId: 'state-user' })])

    const initialBefore = await scalar(db, `SELECT completed_at FROM usage_summary_backfill_state WHERE id = 'initial'`)
    await drainSelfHeal(db, new Date('2026-11-25T02:00:00.000Z'))

    const initialAfter = await scalar(db, `SELECT completed_at FROM usage_summary_backfill_state WHERE id = 'initial'`)
    expect(initialAfter).toBe(initialBefore)
    expect(await scalar(db, `SELECT phase FROM usage_summary_backfill_state WHERE id = 'daily-self-heal'`)).toBe('done')
  })

  test('completes a same-day sweep, idles once done, and restarts on the next day', async () => {
    const db = await createHealDb(tempDirs)
    await seedUser(db, 'day-user')
    await upsertUsageSnapshots(db, [makeRecord({ userId: 'day-user' })])

    const zero = { summariesHealed: 0, totalsHealed: 0, orphansRemoved: 0 }
    // An all-zero keyspace still walks its three phases over three calls (summaries,
    // totals, orphans) before it is done.
    expect(await runDailyUsageSelfHeal({ db, now: new Date('2026-11-25T02:00:00.000Z') })).toEqual(zero)
    expect(await runDailyUsageSelfHeal({ db, now: new Date('2026-11-25T03:00:00.000Z') })).toEqual(zero)
    expect(await runDailyUsageSelfHeal({ db, now: new Date('2026-11-25T04:00:00.000Z') })).toEqual(zero)
    expect(await scalar(db, `SELECT phase FROM usage_summary_backfill_state WHERE id = 'daily-self-heal'`)).toBe('done')

    // Once the sweep is done, further same-day ticks are no-ops.
    expect(await runDailyUsageSelfHeal({ db, now: new Date('2026-11-25T05:00:00.000Z') })).toEqual(zero)
    expect(await scalar(db, `SELECT phase FROM usage_summary_backfill_state WHERE id = 'daily-self-heal'`)).toBe('done')

    await db.prepare(`UPDATE daily_usage_summary SET total_tokens = 1 WHERE user_id = 'day-user'`).bind().run()
    const nextDay = await drainSelfHeal(db, new Date('2026-11-26T02:00:00.000Z'))
    expect(nextDay.summariesHealed).toBeGreaterThan(0)
  })

  test('walks a keyspace larger than one page and heals drift past the first page', async () => {
    // The sweep advances one bounded page per call; the scheduled handler must call it
    // on every tick (pinned in server.test.ts). This pins the state machine half: a
    // keyspace over dailySelfHealKeyLimit converges across successive same-day calls,
    // and a row sorted past the first page is actually reached and repaired.
    const db = await createHealDb(tempDirs)
    await seedUser(db, 'bulk-user')
    const keyCount = dailySelfHealKeyLimit + 10
    await seedBulkKeyspace(db, 'bulk-user', keyCount)

    // Drift the key that sorts past the first page: a first-page-only sweep never sees it.
    const driftedModel = `model-${String(keyCount - 1).padStart(3, '0')}`
    await db
      .prepare(`UPDATE daily_usage_summary SET total_tokens = 7 WHERE user_id = 'bulk-user' AND model = ?`)
      .bind(driftedModel)
      .run()

    const tickOne = await runDailyUsageSelfHeal({ db, now: new Date('2026-11-25T02:00:00.000Z') })
    expect(tickOne.summariesHealed).toBe(0)
    expect(await scalar(db, `SELECT phase FROM usage_summary_backfill_state WHERE id = 'daily-self-heal'`)).toBe(
      'summaries'
    )

    const tickTwo = await runDailyUsageSelfHeal({ db, now: new Date('2026-11-25T02:15:00.000Z') })
    expect(tickTwo.summariesHealed).toBe(1)
    expect(
      await scalar(
        db,
        `SELECT total_tokens FROM daily_usage_summary WHERE user_id = 'bulk-user' AND model = '${driftedModel}'`
      )
    ).toBe(100)

    await drainSelfHeal(db, new Date('2026-11-25T03:00:00.000Z'))
    expect(await scalar(db, `SELECT phase FROM usage_summary_backfill_state WHERE id = 'daily-self-heal'`)).toBe('done')
  }, 30000)

  test('advances the totals cursor across user pages and heals a user past the first page', async () => {
    // The totals phase pages users by id at dailySelfHealUserLimit per tick. Its cursor
    // lives in the shared cursor_user_id column, and a writeState that dropped it left
    // every tick starting from page one: users sorted past the first page were never
    // healed and the orphan phase was never reached.
    const db = await createHealDb(tempDirs)
    const userCount = dailySelfHealUserLimit + 1
    await seedTotalsUsers(db, userCount)

    // The user sorted onto the second page carries a wrong totals row.
    const driftedUser = totalUserName(userCount - 1)
    await db.prepare(`UPDATE user_usage_totals SET total_tokens = 7 WHERE user_id = ?`).bind(driftedUser).run()

    // Tick 1: the summaries phase finishes its single page and hands over to totals.
    await runDailyUsageSelfHeal({ db, now: new Date('2026-11-25T02:00:00.000Z') })
    expect(await scalar(db, `SELECT phase FROM usage_summary_backfill_state WHERE id = 'daily-self-heal'`)).toBe(
      'totals'
    )

    // Tick 2: the first user page is processed and the cursor must persist.
    await runDailyUsageSelfHeal({ db, now: new Date('2026-11-25T02:15:00.000Z') })
    expect(await scalar(db, `SELECT phase FROM usage_summary_backfill_state WHERE id = 'daily-self-heal'`)).toBe(
      'totals'
    )
    expect(
      await scalar(db, `SELECT cursor_user_id FROM usage_summary_backfill_state WHERE id = 'daily-self-heal'`)
    ).toBe(totalUserName(dailySelfHealUserLimit - 1))

    // Tick 3: the second page is reached and the drifted user is repaired.
    const tickThree = await runDailyUsageSelfHeal({ db, now: new Date('2026-11-25T02:30:00.000Z') })
    expect(tickThree.totalsHealed).toBe(1)
    expect(await scalar(db, `SELECT total_tokens FROM user_usage_totals WHERE user_id = '${driftedUser}'`)).toBe(100)
    expect(await scalar(db, `SELECT phase FROM usage_summary_backfill_state WHERE id = 'daily-self-heal'`)).not.toBe(
      'totals'
    )
  })

  test('carries a half-finished sweep across the UTC day boundary instead of restarting', async () => {
    // Only a completed sweep may reset at the day rollover. Restarting a mid-sweep state
    // would re-check page one every midnight, so any keyspace larger than one day's tick
    // budget would keep its tail — and the totals and orphan phases behind it — starved
    // forever.
    const db = await createHealDb(tempDirs)
    await seedUser(db, 'cross-user')
    const keyCount = dailySelfHealKeyLimit + 10
    await seedBulkKeyspace(db, 'cross-user', keyCount)
    const driftedModel = `model-${String(keyCount - 1).padStart(3, '0')}`
    await db
      .prepare(`UPDATE daily_usage_summary SET total_tokens = 7 WHERE user_id = 'cross-user' AND model = ?`)
      .bind(driftedModel)
      .run()

    // The first tick runs late on one UTC day; the second lands just after midnight.
    const tickOne = await runDailyUsageSelfHeal({ db, now: new Date('2026-11-25T23:50:00.000Z') })
    expect(tickOne.summariesHealed).toBe(0)
    expect(await scalar(db, `SELECT phase FROM usage_summary_backfill_state WHERE id = 'daily-self-heal'`)).toBe(
      'summaries'
    )

    const tickTwo = await runDailyUsageSelfHeal({ db, now: new Date('2026-11-26T00:05:00.000Z') })
    expect(tickTwo.summariesHealed).toBe(1)
    expect(
      await scalar(
        db,
        `SELECT total_tokens FROM daily_usage_summary WHERE user_id = 'cross-user' AND model = '${driftedModel}'`
      )
    ).toBe(100)
  }, 30000)
})

async function createHealDb(tempDirs: string[]) {
  const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-daily-heal-'))
  tempDirs.push(tempDir)
  const dbPath = join(tempDir, 'tokenboard.db')
  runSql(dbPath, migrationFiles.map((file) => `.read '${join(migrationsDir, file).replaceAll("'", "''")}'`).join('\n'))
  const db = createSqliteD1(dbPath)
  await db
    .prepare(
      `INSERT INTO usage_summary_backfill_state (id, phase, completed_at, updated_at)
       VALUES (?, ?, ?, ?)`
    )
    .bind('initial', 'totals', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')
    .run()
  return db
}

// seedBulkKeyspace creates a keyspace one page larger than dailySelfHealKeyLimit with
// consistent usage, summary and totals rows, so a sweep needs two summary pages to
// reach the key sorted last.
async function seedBulkKeyspace(db: D1Database, userId: string, keyCount: number) {
  const usageValues: string[] = []
  const summaryValues: string[] = []
  for (let index = 0; index < keyCount; index += 1) {
    const model = `model-${String(index).padStart(3, '0')}`
    usageValues.push(
      `('${userId}', 'dev_1', 'codex', '2026-11-20', 'UTC', '${model}', 70, 20, 0, 10, 100, 1.25, 1, 'hash-${model}', '2026-11-20T10:00:00.000Z')`
    )
    summaryValues.push(
      `('${userId}', '2026-11-20', 'codex', '${model}', 'UTC', 70, 20, 0, 10, 100, 90, 1.25, 1, '2026-11-20T10:00:00.000Z')`
    )
  }
  await db
    .prepare(
      `INSERT INTO daily_usage (
         user_id, device_id, source, usage_date, timezone, model,
         input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
         total_tokens, cost_usd, session_count, snapshot_hash, synced_at
       ) VALUES ${usageValues.join(', ')}`
    )
    .bind()
    .run()
  await db
    .prepare(
      `INSERT INTO daily_usage_summary (
         user_id, usage_date, source, model, timezone, input_tokens, output_tokens,
         cache_creation_tokens, cache_read_tokens, total_tokens,
         total_tokens_without_cache_read, cost_usd, session_count, updated_at
       ) VALUES ${summaryValues.join(', ')}`
    )
    .bind()
    .run()
  await db
    .prepare(
      `INSERT INTO user_usage_totals (user_id, total_tokens, total_tokens_without_cache_read, cost_usd, session_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(userId, keyCount * 100, keyCount * 90, keyCount * 1.25, keyCount, '2026-11-20T10:00:00.000Z')
    .run()
}

async function seedUser(db: D1Database, userId: string) {
  await db
    .prepare(
      `INSERT INTO users (id, email, name, image, created_at, updated_at, email_verified)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(userId, null, userId, null, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 0)
    .run()
}

function totalUserName(index: number) {
  return `totals-user-${String(index).padStart(3, '0')}`
}

// seedTotalsUsers seeds one consistent summary and totals row per user, so the
// totals phase sees exactly one page-break decision per dailySelfHealUserLimit users.
async function seedTotalsUsers(db: D1Database, userCount: number) {
  for (let index = 0; index < userCount; index += 1) {
    const userId = totalUserName(index)
    await db
      .prepare(
        `INSERT INTO daily_usage_summary (
           user_id, usage_date, source, model, timezone, input_tokens, output_tokens,
           cache_creation_tokens, cache_read_tokens, total_tokens,
           total_tokens_without_cache_read, cost_usd, session_count, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(userId, '2026-11-20', 'codex', 'gpt-5', 'UTC', 70, 20, 0, 10, 100, 90, 1.25, 1, '2026-11-20T10:00:00.000Z')
      .run()
    await db
      .prepare(
        `INSERT INTO user_usage_totals (user_id, total_tokens, total_tokens_without_cache_read, cost_usd, session_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(userId, 100, 90, 1.25, 1, '2026-11-20T10:00:00.000Z')
      .run()
  }
}

async function drainSelfHeal(db: D1Database, now: Date) {
  const totals = { summariesHealed: 0, totalsHealed: 0, orphansRemoved: 0 }
  for (let index = 0; index < 20; index += 1) {
    const result = await runDailyUsageSelfHeal({ db, now })
    totals.summariesHealed += result.summariesHealed
    totals.totalsHealed += result.totalsHealed
    totals.orphansRemoved += result.orphansRemoved
    const phase = await scalar(db, `SELECT phase FROM usage_summary_backfill_state WHERE id = 'daily-self-heal'`)
    if (phase === 'done') break
  }
  return totals
}

function makeRecord(overrides: Partial<IngestRecord> = {}): IngestRecord {
  return {
    userId: 'heal-user',
    deviceId: 'dev_1',
    source: 'codex',
    usageDate: '2026-11-25',
    timezone: 'UTC',
    model: 'gpt-5',
    inputTokens: 700,
    outputTokens: 200,
    cacheCreationTokens: 0,
    cacheReadTokens: 100,
    totalTokens: 1000,
    costUsd: 1.25,
    sessionCount: 3,
    collectedAt: '2026-11-25T10:00:00.000Z',
    ...overrides
  }
}

async function scalar(db: D1Database, sql: string) {
  const row = await db.prepare(sql).bind().first<Record<string, unknown>>()
  return row ? Object.values(row)[0] : undefined
}
