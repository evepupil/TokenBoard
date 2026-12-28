import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { createSqliteD1, runSql } from '../../test/sqlite-d1'
import {
  dshPricingCutoverDate,
  dshUnpricedBackfillPageLimit,
  dshUnpricedBackfillStateId,
  dshUsageCandidateSqlFragment,
  dshUsageMarkUpdateSql,
  runDshUnpricedBackfill
} from './repository/dsh-unpriced-backfill'
import { d1MaxBatchStatements, d1MaxBoundParameters } from './repository/types'

const migrationsDir = resolve(import.meta.dirname, '../../../db/migrations')
const migrationFiles = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.sql'))
  .sort()

describe('dsh unpriced backfill usage phase', () => {
  const tempDirs: string[] = []
  const now = new Date('2026-12-28T02:00:00.000Z')

  afterEach(() => {
    vi.restoreAllMocks()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('marks a zero-cost DSH device row on the cutover day and leaves later days alone', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-27', model: 'deepseek-v4' })
    await insertDailyUsage(db, { usageDate: '2026-12-28', model: 'deepseek-v4' })
    await insertDailyUsage(db, { usageDate: '2026-12-29', model: 'deepseek-v4' })

    const result = await runDshUnpricedBackfill({ db, now })

    expect(dshPricingCutoverDate).toBe('2026-12-28')
    expect(result).toEqual({ dshUsageMarked: 2, dshReportsMarked: 0 })
    expect(await unpricedForUsageDate(db, '2026-12-27')).toBe(1)
    expect(await unpricedForUsageDate(db, '2026-12-28')).toBe(1)
    expect(await unpricedForUsageDate(db, '2026-12-29')).toBe(0)
  })

  test('leaves priced rows and non-DSH sources untouched', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-27', model: 'deepseek-v4-target' })
    await insertDailyUsage(db, { usageDate: '2026-12-27', model: 'deepseek-v4-priced', costUsd: 1.25 })
    await insertDailyUsage(db, { usageDate: '2026-12-27', model: 'gpt-5', source: 'codex' })
    const costBefore = await usageCostSnapshot(db)
    expect(costBefore).toHaveLength(3)

    await runDshUnpricedBackfill({ db, now })

    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE model = 'deepseek-v4-target'`)).toBe(1)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE model = 'deepseek-v4-priced'`)).toBe(0)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE source = 'codex'`)).toBe(0)
    expect(await usageCostSnapshot(db)).toEqual(costBefore)
  })

  test('marks a row whose only signal is a token bucket with total_tokens zero', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, {
      usageDate: '2026-12-27',
      model: 'signal',
      deviceId: 'dev_signal',
      inputTokens: 5,
      totalTokens: 0
    })
    await insertDailyUsage(db, {
      usageDate: '2026-12-27',
      model: 'signal',
      deviceId: 'dev_sibling',
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0
    })
    await insertDailyUsage(db, {
      usageDate: '2026-12-27',
      model: 'zero',
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0
    })

    const result = await runDshUnpricedBackfill({ db, now })

    expect(result.dshUsageMarked).toBe(2)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE device_id = 'dev_signal'`)).toBe(1)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE device_id = 'dev_sibling'`)).toBe(1)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE model = 'zero'`)).toBe(0)
  })

  test('selects a logical key once and marks every device row under it', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-27', model: 'deepseek-v4', deviceId: 'dev_a' })
    await insertDailyUsage(db, { usageDate: '2026-12-27', model: 'deepseek-v4', deviceId: 'dev_b' })
    await insertDailyUsage(db, {
      usageDate: '2026-12-27',
      model: 'deepseek-v4',
      deviceId: 'dev_priced',
      costUsd: 2.5
    })
    const updateStatements: string[] = []
    const wrapped = wrapDb(db, {
      onBatch: (statements) => updateStatements.push(...statements.map(statementSql))
    })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await runDshUnpricedBackfill({ db: wrapped, now })
      expect(result.dshUsageMarked).toBe(2)
      expect(infoMessages(consoleInfo)).toContainEqual(
        expect.stringMatching(/page-read phase=dsh-usage keys=1 cursorUsageDate=none/)
      )
    } finally {
      consoleInfo.mockRestore()
    }

    expect(updateStatements.filter((sql) => sql === dshUsageMarkUpdateSql)).toHaveLength(1)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE device_id = 'dev_a'`)).toBe(1)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE device_id = 'dev_b'`)).toBe(1)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE device_id = 'dev_priced'`)).toBe(0)
  })

  test('keeps one page of writes under the D1 batch statement limit', async () => {
    const db = await createBackfillDb(tempDirs)
    await seedDshKeys(db, 40, { withSummary: true })
    const batchSizes: number[] = []
    const wrapped = wrapDb(db, { onBatch: (statements) => batchSizes.push(statements.length) })

    const result = await runDshUnpricedBackfill({ db: wrapped, now })

    expect(dshUnpricedBackfillPageLimit).toBe(40)
    expect(dshUnpricedBackfillPageLimit * 2).toBeLessThan(d1MaxBatchStatements)
    expect(batchSizes.length).toBeGreaterThan(0)
    const totalStatements = batchSizes.reduce((sum, size) => sum + size, 0)
    expect(totalStatements).toBeLessThanOrEqual(80)
    expect(totalStatements).toBeGreaterThan(0)
    expect(result.dshUsageMarked).toBe(40)
  }, 30000)

  test('re-running the same page after a swallowed cursor write is idempotent', async () => {
    // Shape (a): two keys fit in one page.
    const swallowed = await createBackfillDb(tempDirs)
    await seedDshKeys(swallowed, 2, { withSummary: true })
    const baseline = await createBackfillDb(tempDirs)
    await seedDshKeys(baseline, 2, { withSummary: true })

    const swallowedDb = wrapDb(swallowed, { swallowStateWrite: 'first' })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const first = await runDshUnpricedBackfill({ db: swallowedDb, now })
      expect(first.dshUsageMarked).toBe(2)
      expect(infoMessages(consoleInfo)).toContainEqual(
        expect.stringMatching(/page-written phase=dsh-usage marks=2 cursorAdvanced=false elapsedMs=\d+$/)
      )

      consoleInfo.mockClear()
      const second = await runDshUnpricedBackfill({ db: swallowedDb, now })
      expect(second).toEqual({ dshUsageMarked: 0, dshReportsMarked: 0 })
      const secondMessages = infoMessages(consoleInfo)
      expect(secondMessages).toContain('dsh-unpriced-backfill no-work phase=dsh-usage')
      expect(secondMessages.some((message) => message.includes('page-read'))).toBe(false)
      expect(secondMessages.some((message) => message.includes('page-written'))).toBe(false)
    } finally {
      consoleInfo.mockRestore()
    }

    const stateAfter = await readStateRow(swallowed)
    expect(stateAfter?.phase).toBe('dsh-report')
    expect(stateAfter?.cursorUserId).toBeNull()
    expect(stateAfter?.cursorUsageDate).toBeNull()
    expect(stateAfter?.cursorSource).toBeNull()
    expect(stateAfter?.cursorModel).toBeNull()

    await runDshUnpricedBackfill({ db: baseline, now })
    await runDshUnpricedBackfill({ db: baseline, now })
    expect(await markerSnapshot(swallowed)).toEqual(await markerSnapshot(baseline))

    // Shape (b): eighty-one keys span two pages.
    const swallowedB = await createBackfillDb(tempDirs)
    await seedDshKeys(swallowedB, 81, { withSummary: true })
    const baselineB = await createBackfillDb(tempDirs)
    await seedDshKeys(baselineB, 81, { withSummary: true })

    const swallowedDbB = wrapDb(swallowedB, { swallowStateWrite: 'first' })
    const consoleInfoB = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      await runDshUnpricedBackfill({ db: swallowedDbB, now })
      expect(infoMessages(consoleInfoB)).toContainEqual(
        expect.stringMatching(/page-written phase=dsh-usage marks=40 cursorAdvanced=false elapsedMs=\d+$/)
      )

      consoleInfoB.mockClear()
      await runDshUnpricedBackfill({ db: swallowedDbB, now })
      expect(infoMessages(consoleInfoB)).toContainEqual(expect.stringMatching(/page-written phase=dsh-usage marks=40 /))
    } finally {
      consoleInfoB.mockRestore()
    }

    await runDshUnpricedBackfill({ db: baselineB, now })
    await runDshUnpricedBackfill({ db: baselineB, now })
    expect(await markerSnapshot(swallowedB)).toEqual(await markerSnapshot(baselineB))
  }, 30000)

  test('logs only the no-work line when the usage page is empty and hands the phase over', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'aaa' })
    await writeStateRow(db, {
      phase: 'dsh-usage',
      cursorUserId: 'dsh-user',
      cursorUsageDate: '2026-12-20',
      cursorSource: 'deepseek-harness',
      cursorModel: 'zzz'
    })

    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await runDshUnpricedBackfill({ db, now })
      expect(result).toEqual({ dshUsageMarked: 0, dshReportsMarked: 0 })
      expect(infoMessages(consoleInfo)).toEqual(['dsh-unpriced-backfill no-work phase=dsh-usage'])
    } finally {
      consoleInfo.mockRestore()
    }

    const state = await readStateRow(db)
    expect(state?.phase).toBe('dsh-report')
    expect(state?.cursorUserId).toBeNull()
    expect(state?.cursorUsageDate).toBeNull()
    expect(state?.cursorSource).toBeNull()
    expect(state?.cursorModel).toBeNull()
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE model = 'aaa'`)).toBe(0)
  })

  test('re-executing the row-level UPDATE twice changes rows only the first time', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-27', model: 'deepseek-v4' })

    const first = await db
      .prepare(dshUsageMarkUpdateSql)
      .bind('dsh-user', '2026-12-27', 'deepseek-harness', 'deepseek-v4')
      .run()
    const second = await db
      .prepare(dshUsageMarkUpdateSql)
      .bind('dsh-user', '2026-12-27', 'deepseek-harness', 'deepseek-v4')
      .run()

    expect(Number(first.meta?.changes)).toBe(1)
    expect(Number(second.meta?.changes)).toBe(0)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE model = 'deepseek-v4'`)).toBe(1)
  })

  test('walks a keyspace larger than one page and clears the cursors on exhaustion', async () => {
    const db = await createBackfillDb(tempDirs)
    await seedDshKeys(db, 41)
    const captured: CapturedStatement[] = []
    const wrapped = wrapDb(db, {
      onStatement: (sql, bindings, method) => captured.push({ sql, bindings, method })
    })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const first = await runDshUnpricedBackfill({ db: wrapped, now })
      expect(first.dshUsageMarked).toBe(40)
      const stateAfterFirst = await readStateRow(db)
      expect(stateAfterFirst?.phase).toBe('dsh-usage')
      expect(stateAfterFirst?.cursorUserId).toBe('dsh-user')
      expect(stateAfterFirst?.cursorUsageDate).toBe('2026-12-20')
      expect(stateAfterFirst?.cursorSource).toBe('deepseek-harness')
      expect(stateAfterFirst?.cursorModel).toBe(dshBulkModel(39))
      expect(stateAfterFirst?.completedAt).toBeNull()

      const firstSelects = candidateSelects(captured)
      expect(firstSelects).toHaveLength(1)
      expect(firstSelects[0]?.bindings).toEqual([dshPricingCutoverDate, dshUnpricedBackfillPageLimit + 1])

      captured.length = 0
      consoleInfo.mockClear()
      const second = await runDshUnpricedBackfill({ db: wrapped, now })
      expect(second).toEqual({ dshUsageMarked: 1, dshReportsMarked: 0 })
      const stateAfterSecond = await readStateRow(db)
      expect(stateAfterSecond?.phase).toBe('dsh-report')
      expect(stateAfterSecond?.cursorUserId).toBeNull()
      expect(stateAfterSecond?.cursorUsageDate).toBeNull()
      expect(stateAfterSecond?.cursorSource).toBeNull()
      expect(stateAfterSecond?.cursorModel).toBeNull()
      expect(stateAfterSecond?.completedAt).toBeNull()

      const secondSelects = candidateSelects(captured)
      expect(secondSelects).toHaveLength(1)
      expect(secondSelects[0]?.bindings).toEqual([
        dshPricingCutoverDate,
        'dsh-user',
        '2026-12-20',
        'deepseek-harness',
        dshBulkModel(39),
        dshUnpricedBackfillPageLimit + 1
      ])
      const secondMessages = infoMessages(consoleInfo)
      expect(secondMessages.some((message) => message.includes('page-read phase=dsh-usage keys=1'))).toBe(true)
      expect(secondMessages.some((message) => message.includes('page-written phase=dsh-usage marks=1'))).toBe(true)
    } finally {
      consoleInfo.mockRestore()
    }
  }, 30000)

  test("passes the summary row's existing updated_at to the refresh", async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'deepseek-v4' })
    await insertDailyUsageSummary(db, {
      usageDate: '2026-12-20',
      model: 'deepseek-v4',
      updatedAt: '2026-12-20T00:00:00.000Z'
    })
    await db
      .prepare(
        `INSERT INTO user_usage_totals (
           user_id, total_tokens, total_tokens_without_cache_read, cost_usd, session_count, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind('dsh-user', 10, 10, 0, 1, '2026-12-21T00:00:00.000Z')
      .run()
    const summaryCostBefore = await summaryCostText(db, 'deepseek-v4')
    expect(summaryCostBefore).toBe('0.0')

    await runDshUnpricedBackfill({ db, now })

    const summary = await db
      .prepare(`SELECT unpriced, updated_at as updatedAt FROM daily_usage_summary WHERE model = 'deepseek-v4'`)
      .bind()
      .first<{ unpriced: number; updatedAt: string }>()
    expect(summary?.unpriced).toBe(1)
    expect(summary?.updatedAt).toBe('2026-12-20T00:00:00.000Z')
    expect(await summaryCostText(db, 'deepseek-v4')).toBe(summaryCostBefore)
    const totalsUpdatedAt = await scalarValue(db, `SELECT updated_at FROM user_usage_totals WHERE user_id = 'dsh-user'`)
    expect(String(totalsUpdatedAt) >= String(summary?.updatedAt)).toBe(true)
  })

  test('does not create or refresh a summary row that does not exist', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'deepseek-v4' })
    const batchStatements: string[] = []
    const wrapped = wrapDb(db, {
      onBatch: (statements) => batchStatements.push(...statements.map(statementSql))
    })

    const result = await runDshUnpricedBackfill({ db: wrapped, now })

    expect(result.dshUsageMarked).toBe(1)
    expect(batchStatements).toEqual([dshUsageMarkUpdateSql])
    expect(await scalarValue(db, `SELECT COUNT(*) FROM daily_usage_summary`)).toBe(0)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE model = 'deepseek-v4'`)).toBe(1)
  })

  test('marks a legacy device row without changing the summary', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'deepseek-v4', deviceId: 'legacy' })
    await insertDailyUsage(db, {
      usageDate: '2026-12-20',
      model: 'deepseek-v4',
      deviceId: 'dev_1',
      costUsd: 1.25
    })
    await insertDailyUsageSummary(db, { usageDate: '2026-12-20', model: 'deepseek-v4', costUsd: 1.25 })
    const summaryCostBefore = await summaryCostText(db, 'deepseek-v4')
    expect(summaryCostBefore).toBe('1.25')

    await runDshUnpricedBackfill({ db, now })

    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE device_id = 'legacy'`)).toBe(1)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE device_id = 'dev_1'`)).toBe(0)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage_summary WHERE model = 'deepseek-v4'`)).toBe(0)
    expect(await summaryCostText(db, 'deepseek-v4')).toBe(summaryCostBefore)
  })

  test('reads summary timestamps in chunks under the bind limit', async () => {
    const db = await createBackfillDb(tempDirs)
    await seedDshKeys(db, 41, { withSummary: true })
    const captured: CapturedStatement[] = []
    const wrapped = wrapDb(db, {
      onStatement: (sql, bindings, method) => {
        if (method === 'all' && sql.includes('FROM daily_usage_summary')) {
          captured.push({ sql, bindings, method })
        }
      }
    })

    await runDshUnpricedBackfill({ db: wrapped, now })
    expect(captured).toHaveLength(2)
    expect(captured.map((entry) => entry.bindings.length)).toEqual([96, 64])
    for (const entry of captured) {
      expect(entry.bindings.length).toBeLessThanOrEqual(d1MaxBoundParameters)
    }

    captured.length = 0
    await runDshUnpricedBackfill({ db: wrapped, now })
    expect(captured).toHaveLength(1)
    expect(captured[0]?.bindings.length).toBe(4)
    expect(captured[0]?.bindings.length ?? Infinity).toBeLessThanOrEqual(d1MaxBoundParameters)
  }, 30000)

  test('logs a pre-write line, a post-write line with exact marks, and a line before a write failure surfaces', async () => {
    const db = await createBackfillDb(tempDirs)
    await seedDshKeys(db, 2)
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      await runDshUnpricedBackfill({ db, now })
      const messages = infoMessages(consoleInfo)
      expect(messages).toHaveLength(2)
      expect(messages[0]).toMatch(/^dsh-unpriced-backfill page-read phase=dsh-usage keys=2 cursorUsageDate=none$/)
      expect(messages[1]).toMatch(
        /^dsh-unpriced-backfill page-written phase=dsh-usage marks=2 cursorAdvanced=true elapsedMs=\d+$/
      )
    } finally {
      consoleInfo.mockRestore()
    }

    const failingDb = await createBackfillDb(tempDirs)
    await seedDshKeys(failingDb, 2)
    const failing = wrapDb(failingDb, { failBatch: true })
    const failingInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      await expect(runDshUnpricedBackfill({ db: failing, now })).rejects.toThrow(
        'dsh unpriced backfill test batch failure'
      )
      const messages = infoMessages(failingInfo)
      expect(messages).toContainEqual(expect.stringMatching(/page-read phase=dsh-usage keys=2 cursorUsageDate=none/))
      expect(messages.some((message) => message.includes('page-written'))).toBe(false)
    } finally {
      failingInfo.mockRestore()
    }
  })

  test('reports marks=2 on a mixed page', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'with-summary' })
    await insertDailyUsageSummary(db, { usageDate: '2026-12-20', model: 'with-summary' })
    await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'without-summary' })
    const batchStatements: string[] = []
    const wrapped = wrapDb(db, {
      onBatch: (statements) => batchStatements.push(...statements.map(statementSql))
    })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await runDshUnpricedBackfill({ db: wrapped, now })
      expect(result.dshUsageMarked).toBe(2)
      expect(batchStatements).toHaveLength(3)
      expect(batchStatements.filter((sql) => sql === dshUsageMarkUpdateSql)).toHaveLength(2)
      expect(batchStatements.filter((sql) => sql.includes('INSERT INTO daily_usage_summary'))).toHaveLength(1)
      expect(batchStatements[0]).toBe(dshUsageMarkUpdateSql)
      expect(infoMessages(consoleInfo)).toContainEqual(
        expect.stringMatching(/page-written phase=dsh-usage marks=2 cursorAdvanced=true elapsedMs=\d+$/)
      )
    } finally {
      consoleInfo.mockRestore()
    }
  })

  test('reports cursorAdvanced=false when the state write is swallowed', async () => {
    const db = await createBackfillDb(tempDirs)
    await seedDshKeys(db, 1)
    const swallowed = wrapDb(db, { swallowStateWrite: 'always' })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await runDshUnpricedBackfill({ db: swallowed, now })
      expect(result.dshUsageMarked).toBe(1)
      expect(infoMessages(consoleInfo)).toContainEqual(
        expect.stringMatching(/page-written phase=dsh-usage marks=1 cursorAdvanced=false elapsedMs=\d+$/)
      )
    } finally {
      consoleInfo.mockRestore()
    }
  })

  test('reports marks=0 when the row-level UPDATE matches nothing', async () => {
    const db = await createBackfillDb(tempDirs)
    await seedDshKeys(db, 2)
    const rewritten = wrapDb(db, {
      rewriteSql: (sql) => (sql === dshUsageMarkUpdateSql ? sql.replace('cost_usd = 0', 'cost_usd < 0') : sql)
    })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await runDshUnpricedBackfill({ db: rewritten, now })
      const messages = infoMessages(consoleInfo)
      expect(messages).toContainEqual(expect.stringMatching(/page-read phase=dsh-usage keys=2 cursorUsageDate=none/))
      expect(messages).toContainEqual(
        expect.stringMatching(/page-written phase=dsh-usage marks=0 cursorAdvanced=true elapsedMs=\d+$/)
      )
      expect(result.dshUsageMarked).toBe(0)
    } finally {
      consoleInfo.mockRestore()
    }
    expect(await scalarValue(db, `SELECT COUNT(*) FROM daily_usage WHERE unpriced = 1`)).toBe(0)
  })
})

async function createBackfillDb(tempDirs: string[]) {
  const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-dsh-unpriced-'))
  tempDirs.push(tempDir)
  const dbPath = join(tempDir, 'tokenboard.db')
  runSql(dbPath, migrationFiles.map((file) => `.read '${join(migrationsDir, file).replaceAll("'", "''")}'`).join('\n'))
  return createSqliteD1(dbPath)
}

type UsageSeed = {
  userId?: string
  deviceId?: string
  source?: string
  usageDate?: string
  model: string
  inputTokens?: number
  outputTokens?: number
  cacheCreationTokens?: number
  cacheReadTokens?: number
  totalTokens?: number
  costUsd?: number
  unpriced?: number
}

async function insertDailyUsage(db: D1Database, seed: UsageSeed) {
  const inputTokens = seed.inputTokens ?? 10
  const outputTokens = seed.outputTokens ?? 0
  const cacheCreationTokens = seed.cacheCreationTokens ?? 0
  const cacheReadTokens = seed.cacheReadTokens ?? 0
  const totalTokens = seed.totalTokens ?? inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens
  await db
    .prepare(
      `INSERT INTO daily_usage (
         user_id, device_id, source, usage_date, timezone, model,
         input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
         total_tokens, cost_usd, session_count, unpriced, snapshot_hash, synced_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      seed.userId ?? 'dsh-user',
      seed.deviceId ?? 'dev_1',
      seed.source ?? 'deepseek-harness',
      seed.usageDate ?? '2026-12-27',
      'UTC',
      seed.model,
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cacheReadTokens,
      totalTokens,
      seed.costUsd ?? 0,
      1,
      seed.unpriced ?? 0,
      null,
      '2026-12-27T00:00:00.000Z'
    )
    .run()
}

type SummarySeed = {
  userId?: string
  source?: string
  usageDate?: string
  model: string
  inputTokens?: number
  outputTokens?: number
  cacheCreationTokens?: number
  cacheReadTokens?: number
  totalTokens?: number
  costUsd?: number
  unpriced?: number
  updatedAt?: string
}

async function insertDailyUsageSummary(db: D1Database, seed: SummarySeed) {
  const inputTokens = seed.inputTokens ?? 10
  const outputTokens = seed.outputTokens ?? 0
  const cacheCreationTokens = seed.cacheCreationTokens ?? 0
  const cacheReadTokens = seed.cacheReadTokens ?? 0
  const totalTokens = seed.totalTokens ?? inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens
  await db
    .prepare(
      `INSERT INTO daily_usage_summary (
         user_id, usage_date, source, model, timezone,
         input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
         total_tokens, total_tokens_without_cache_read, cost_usd, unpriced, session_count, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      seed.userId ?? 'dsh-user',
      seed.usageDate ?? '2026-12-27',
      seed.source ?? 'deepseek-harness',
      seed.model,
      'UTC',
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cacheReadTokens,
      totalTokens,
      totalTokens - cacheReadTokens,
      seed.costUsd ?? 0,
      seed.unpriced ?? 0,
      1,
      seed.updatedAt ?? '2026-12-20T00:00:00.000Z'
    )
    .run()
}

async function seedDshKeys(
  db: D1Database,
  count: number,
  options: { withSummary?: boolean; userId?: string; usageDate?: string } = {}
) {
  const userId = options.userId ?? 'dsh-user'
  const usageDate = options.usageDate ?? '2026-12-20'
  for (let index = 0; index < count; index += 1) {
    const model = dshBulkModel(index)
    await insertDailyUsage(db, { userId, usageDate, model })
    if (options.withSummary) {
      await insertDailyUsageSummary(db, { userId, usageDate, model })
    }
  }
}

function dshBulkModel(index: number) {
  return `model-${String(index).padStart(3, '0')}`
}

async function writeStateRow(
  db: D1Database,
  state: {
    phase: string
    cursorUserId?: string | null
    cursorUsageDate?: string | null
    cursorSource?: string | null
    cursorModel?: string | null
    completedAt?: string | null
  }
) {
  await db
    .prepare(
      `INSERT INTO usage_summary_backfill_state (
         id, phase, cursor_user_id, cursor_usage_date, cursor_source, cursor_model, completed_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      dshUnpricedBackfillStateId,
      state.phase,
      state.cursorUserId ?? null,
      state.cursorUsageDate ?? null,
      state.cursorSource ?? null,
      state.cursorModel ?? null,
      state.completedAt ?? null,
      '2026-12-21T00:00:00.000Z'
    )
    .run()
}

async function readStateRow(db: D1Database) {
  return db
    .prepare(
      `SELECT phase, cursor_user_id as cursorUserId, cursor_usage_date as cursorUsageDate,
              cursor_source as cursorSource, cursor_model as cursorModel,
              completed_at as completedAt
       FROM usage_summary_backfill_state
       WHERE id = ?`
    )
    .bind(dshUnpricedBackfillStateId)
    .first<{
      phase: string
      cursorUserId: string | null
      cursorUsageDate: string | null
      cursorSource: string | null
      cursorModel: string | null
      completedAt: string | null
    }>()
}

async function unpricedForUsageDate(db: D1Database, usageDate: string) {
  return scalarValue(db, `SELECT unpriced FROM daily_usage WHERE usage_date = ?`, usageDate)
}

// The runner is a marker backfill only: no cost column may move, neither on a device row nor on
// a summary row. Compared as text so a float rewritten through a different path still differs.
async function usageCostSnapshot(db: D1Database) {
  const rows = await db
    .prepare(
      `SELECT user_id, device_id, source, usage_date, model, CAST(cost_usd AS TEXT) as costUsd
       FROM daily_usage
       ORDER BY user_id, device_id, source, usage_date, model`
    )
    .bind()
    .all<Record<string, unknown>>()
  return rows.results ?? []
}

// Selects by model only and takes the first row, so the caller must keep the fixture to a single
// summary row per model (or select by the full logical key); otherwise an arbitrary row's cost is
// the one compared.
async function summaryCostText(db: D1Database, model: string) {
  return scalarValue(db, `SELECT CAST(cost_usd AS TEXT) FROM daily_usage_summary WHERE model = ?`, model)
}

async function scalarValue(db: D1Database, sql: string, ...bindings: unknown[]) {
  const row = await db
    .prepare(sql)
    .bind(...bindings)
    .first<Record<string, unknown>>()
  return row ? Object.values(row)[0] : undefined
}

async function markerSnapshot(db: D1Database) {
  const usage = await db
    .prepare(
      `SELECT user_id, device_id, usage_date, source, model, unpriced
       FROM daily_usage
       ORDER BY user_id, device_id, usage_date, source, model`
    )
    .bind()
    .all<Record<string, unknown>>()
  const summary = await db
    .prepare(
      `SELECT user_id, usage_date, source, model, unpriced, updated_at
       FROM daily_usage_summary
       ORDER BY user_id, usage_date, source, model`
    )
    .bind()
    .all<Record<string, unknown>>()
  return { usage: usage.results ?? [], summary: summary.results ?? [] }
}

type CapturedStatement = { sql: string; bindings: unknown[]; method: 'first' | 'all' | 'run' }

function candidateSelects(captured: CapturedStatement[]) {
  return captured.filter((entry) => entry.method === 'all' && entry.sql.includes(dshUsageCandidateSqlFragment))
}

type DbHookOptions = {
  rewriteSql?: (sql: string) => string
  swallowStateWrite?: 'always' | 'first'
  failBatch?: boolean
  onBatch?: (statements: D1PreparedStatement[]) => void
  onStatement?: (sql: string, bindings: unknown[], method: 'first' | 'all' | 'run') => void
}

function wrapDb(db: D1Database, options: DbHookOptions = {}): D1Database {
  let stateWriteSwallowed = false
  return {
    prepare(sql: string) {
      return {
        bind(...bindings: unknown[]) {
          const effectiveSql = options.rewriteSql ? options.rewriteSql(sql) : sql
          const bound = db.prepare(effectiveSql).bind(...bindings) as unknown as {
            first: () => Promise<unknown>
            all: () => Promise<{ results?: unknown[] }>
            run: () => Promise<D1Result>
          }
          return {
            sql: effectiveSql,
            bindings,
            first: () => {
              options.onStatement?.(effectiveSql, bindings, 'first')
              return bound.first()
            },
            all: () => {
              options.onStatement?.(effectiveSql, bindings, 'all')
              return bound.all()
            },
            run: async () => {
              options.onStatement?.(effectiveSql, bindings, 'run')
              const isStateWrite = effectiveSql.includes('INSERT INTO usage_summary_backfill_state')
              if (options.swallowStateWrite === 'always' && isStateWrite) {
                return { success: true, meta: { changes: 1 } }
              }
              if (options.swallowStateWrite === 'first' && isStateWrite && !stateWriteSwallowed) {
                stateWriteSwallowed = true
                return { success: true, meta: { changes: 1 } }
              }
              return bound.run()
            }
          }
        }
      }
    },
    async batch(statements: D1PreparedStatement[]) {
      options.onBatch?.(statements)
      if (options.failBatch) throw new Error('dsh unpriced backfill test batch failure')
      return db.batch(statements)
    }
  } as unknown as D1Database
}

function statementSql(statement: D1PreparedStatement) {
  return (statement as unknown as { sql: string }).sql
}

function infoMessages(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0]))
}
