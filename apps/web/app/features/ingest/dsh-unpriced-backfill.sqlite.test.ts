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

  // The opposite arm of the case above: usage-core does not require total_tokens to equal the sum of
  // the four buckets (packages/usage-core/src/schema.ts only checks it is a non-negative integer), so
  // a key whose only signal is total_tokens is still a key that recorded tokens. Deleting the
  // `OR total_tokens > 0` term from the candidate predicate keeps every other case green.
  test('marks a row whose only token signal is total_tokens', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, {
      usageDate: '2026-12-27',
      model: 'total-only',
      deviceId: 'dev_total_only',
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 42
    })

    const result = await runDshUnpricedBackfill({ db, now })

    expect(result.dshUsageMarked).toBe(1)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE device_id = 'dev_total_only'`)).toBe(1)
  })

  // The other arm of the candidate predicate, `AND cost_usd = 0`: it is what keeps a fully priced key
  // off the page. Deleting it is invisible in the mark count, because the row-level UPDATE carries the
  // same guard and refuses those rows anyway — every other case stays green. The arm still earns its
  // place: it keeps the page budget off useless keys, and it is what stops §2's stall criterion
  // (marks = 0 with keys > 0) from firing on every page of an already-priced generation. So this case
  // asserts on the keys the candidate read handed back, not on how many rows got marked.
  test('keeps a key whose rows are all priced out of the candidate read', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'priced-only', deviceId: 'dev_priced', costUsd: 3.5 })
    await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'zero-cost', deviceId: 'dev_zero' })
    const captured: CapturedStatement[] = []
    const wrapped = wrapDb(db, {
      onStatement: (sql, bindings, method, rows) => captured.push({ sql, bindings, method, rows })
    })

    await runDshUnpricedBackfill({ db: wrapped, now })

    const selects = candidateSelects(captured)
    expect(selects).toHaveLength(1)
    const models = (selects[0]?.rows ?? []).map((row) => (row as { model: string }).model)
    expect(models).toEqual(['zero-cost'])
    expect(models).not.toContain('priced-only')
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE device_id = 'dev_priced'`)).toBe(0)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE device_id = 'dev_zero'`)).toBe(1)
  }, 30000)

  // Mirror of the report phase's half-filled-cursor case, for the guard the report twin does not
  // cover. A `dsh-usage` row with three cursor columns set and cursor_model NULL parses as a complete
  // cursor, so without the guard the keyset comparison becomes `(user_id, usage_date, source, model) >
  // (?,?,?,NULL)`, which matches no row: the runner would take the no-work handover and silently skip
  // every key after this one instead of failing.
  test('throws on a usage cursor that is missing cursor_model and writes nothing', async () => {
    const db = await createBackfillDb(tempDirs)
    await writeStateRow(db, {
      phase: 'dsh-usage',
      cursorUserId: 'dsh-user',
      cursorUsageDate: '2026-12-20',
      cursorSource: 'deepseek-harness',
      cursorModel: null
    })
    await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'deepseek-v4' })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      await expect(runDshUnpricedBackfill({ db, now })).rejects.toThrow('dsh unpriced backfill cursor is incomplete')
      expect(infoMessages(consoleInfo)).toEqual([])
    } finally {
      consoleInfo.mockRestore()
    }

    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE model = 'deepseek-v4'`)).toBe(0)
    const state = await readStateRow(db)
    expect(state?.phase).toBe('dsh-usage')
    expect(state?.updatedAt).toBe('2026-12-21T00:00:00.000Z')
  }, 30000)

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

  // A missing changes value counts as one mark (spec §2: 缺值与非数值按 1 计; the function's own comment
  // claims the same source as `statementChanged`). `Number(null)` is 0 and 0 is finite, so a `changes`
  // of null used to add nothing, and a page whose results all came back that way was reported as marking
  // zero rows while the UPDATEs really ran. `statementChanged` checks `=== undefined` *before* coercing,
  // so the two are not the same source; this pins the countMarks side of that claim.
  test('counts a missing changes value as one mark', async () => {
    const missingDb = await createBackfillDb(tempDirs)
    await seedDshKeys(missingDb, 2, { withSummary: true })
    const nullDb = await createBackfillDb(tempDirs)
    await seedDshKeys(nullDb, 2, { withSummary: true })

    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const missingMeta = await runDshUnpricedBackfill({
        db: wrapDb(missingDb, { markBatchResults: 'missing-meta' }),
        now
      })
      expect(missingMeta.dshUsageMarked).toBe(2)
      expect(infoMessages(consoleInfo)).toContainEqual(
        expect.stringMatching(/page-written phase=dsh-usage marks=2 cursorAdvanced=true elapsedMs=\d+$/)
      )

      consoleInfo.mockClear()
      const nullChanges = await runDshUnpricedBackfill({
        db: wrapDb(nullDb, { markBatchResults: 'null-changes' }),
        now
      })
      expect(nullChanges.dshUsageMarked).toBe(2)
      expect(infoMessages(consoleInfo)).toContainEqual(
        expect.stringMatching(/page-written phase=dsh-usage marks=2 cursorAdvanced=true elapsedMs=\d+$/)
      )
    } finally {
      consoleInfo.mockRestore()
    }

    // The page mixes row-level UPDATEs with summary refreshes, so a positional read that counted the
    // refresh instead of the marker would also show up here.
    expect(await scalarValue(missingDb, `SELECT COUNT(*) FROM daily_usage WHERE unpriced = 1`)).toBe(2)
    expect(await scalarValue(nullDb, `SELECT COUNT(*) FROM daily_usage WHERE unpriced = 1`)).toBe(2)
  }, 30000)
})

describe('dsh unpriced backfill report phase', () => {
  const tempDirs: string[] = []
  const now = new Date('2026-12-28T02:00:00.000Z')

  afterEach(() => {
    vi.restoreAllMocks()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('marks historical reports whose top-level source_split names DeepSeek Harness, even with a positive total cost', async () => {
    const db = await createBackfillDb(tempDirs)
    await writeStateRow(db, { phase: 'dsh-report' })
    await insertDailyReportHistory(db, {
      reportDate: dshPricingCutoverDate,
      scheduleSlot: 'slot-01',
      costUsd: 5.5
    })

    const result = await runDshUnpricedBackfill({ db, now })

    expect(result).toEqual({ dshUsageMarked: 0, dshReportsMarked: 1 })
    expect(await scalarValue(db, `SELECT unpriced FROM daily_report_history`)).toBe(1)
  })

  test('ignores a report whose DeepSeek Harness only appears under top_models.sourceSplit', async () => {
    const db = await createBackfillDb(tempDirs)
    await writeStateRow(db, { phase: 'dsh-report' })
    await insertDailyReportHistory(db, {
      scheduleSlot: 'slot-01',
      sourceSplit: reportSourceSplitWithoutDsh,
      topModels: reportTopModelsWithNestedDsh
    })

    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await runDshUnpricedBackfill({ db, now })
      expect(result).toEqual({ dshUsageMarked: 0, dshReportsMarked: 0 })
      expect(infoMessages(consoleInfo)).toEqual(['dsh-unpriced-backfill no-work phase=dsh-report'])
    } finally {
      consoleInfo.mockRestore()
    }

    expect(await scalarValue(db, `SELECT unpriced FROM daily_report_history`)).toBe(0)
    expect((await readStateRow(db))?.phase).toBe('done')
  })

  test('leaves reports after the cutover date and already-marked rows alone', async () => {
    const db = await createBackfillDb(tempDirs)
    await writeStateRow(db, { phase: 'dsh-report' })
    await insertDailyReportHistory(db, { reportDate: '2026-12-27', scheduleSlot: 'slot-01' })
    await insertDailyReportHistory(db, { reportDate: '2026-12-29', scheduleSlot: 'slot-02' })
    await insertDailyReportHistory(db, { reportDate: '2026-12-26', scheduleSlot: 'slot-03', unpriced: 1 })
    const updateSqls: string[] = []
    const wrapped = wrapDb(db, {
      onBatch: (statements) =>
        updateSqls.push(...statements.map(statementSql).filter((sql) => sql.includes('daily_report_history')))
    })

    const result = await runDshUnpricedBackfill({ db: wrapped, now })

    expect(result).toEqual({ dshUsageMarked: 0, dshReportsMarked: 1 })
    expect(updateSqls).toHaveLength(1)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_report_history WHERE schedule_slot = 'slot-01'`)).toBe(1)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_report_history WHERE schedule_slot = 'slot-02'`)).toBe(0)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_report_history WHERE schedule_slot = 'slot-03'`)).toBe(1)
  })

  test('changes only the unpriced column of a report snapshot', async () => {
    const db = await createBackfillDb(tempDirs)
    await writeStateRow(db, { phase: 'dsh-report' })
    await insertDailyReportHistory(db, {
      scheduleSlot: 'slot-01',
      costUsd: 7.25,
      generatedAt: '2026-12-27T09:00:00.000Z',
      updatedAt: '2026-12-27T09:00:00.000Z',
      topModels: reportTopModelsWithNestedDsh
    })
    const snapshotBefore = await reportSnapshot(db)
    expect(snapshotBefore).toHaveLength(1)
    const batchSqls: string[] = []
    const wrapped = wrapDb(db, { onBatch: (statements) => batchSqls.push(...statements.map(statementSql)) })

    const result = await runDshUnpricedBackfill({ db: wrapped, now })

    expect(result.dshReportsMarked).toBe(1)
    expect(batchSqls).toHaveLength(1)
    const updateSql = batchSqls[0] ?? ''
    expect(updateSql).toContain('UPDATE daily_report_history SET unpriced = 1')
    expect(updateSql).toContain('AND unpriced = 0')
    expect(updateSql).not.toContain('cost_usd')
    expect(await reportSnapshot(db)).toEqual(snapshotBefore)
    expect(await scalarValue(db, `SELECT unpriced FROM daily_report_history`)).toBe(1)
  })

  test('pages reports by (user_id, report_date, schedule_slot) and maps the cursor into the state columns', async () => {
    const db = await createBackfillDb(tempDirs)
    await writeStateRow(db, { phase: 'dsh-report' })
    for (let index = 0; index < 41; index += 1) {
      await insertDailyReportHistory(db, { reportDate: '2026-12-27', scheduleSlot: dshBulkSlot(index) })
    }
    const captured: CapturedStatement[] = []
    const wrapped = wrapDb(db, {
      onStatement: (sql, bindings, method) => captured.push({ sql, bindings, method })
    })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const first = await runDshUnpricedBackfill({ db: wrapped, now })
      expect(dshUnpricedBackfillPageLimit).toBe(40)
      expect(first).toEqual({ dshUsageMarked: 0, dshReportsMarked: 40 })
      const stateAfterFirst = await readStateRow(db)
      expect(stateAfterFirst?.phase).toBe('dsh-report')
      expect(stateAfterFirst?.cursorUserId).toBe('dsh-user')
      expect(stateAfterFirst?.cursorUsageDate).toBe('2026-12-27')
      expect(stateAfterFirst?.cursorSource).toBe(dshBulkSlot(39))
      expect(stateAfterFirst?.cursorModel).toBeNull()
      expect(stateAfterFirst?.completedAt).toBeNull()

      const firstSelects = reportSelects(captured)
      expect(firstSelects).toHaveLength(1)
      expect(firstSelects[0]?.bindings).toEqual([dshPricingCutoverDate, dshUnpricedBackfillPageLimit + 1])
      expect(firstSelects[0]?.sql).toContain("instr(source_split, 'deepseek-harness') > 0")
      expect(firstSelects[0]?.sql).not.toMatch(/\bLIKE\b/i)
      expect(firstSelects[0]?.sql).not.toContain('DISTINCT')
      const firstMessages = infoMessages(consoleInfo)
      expect(firstMessages).toContainEqual(
        expect.stringMatching(/page-read phase=dsh-report keys=40 cursorUsageDate=none/)
      )
      expect(firstMessages).toContainEqual(
        expect.stringMatching(
          /^dsh-unpriced-backfill page-written phase=dsh-report marks=40 cursorAdvanced=true elapsedMs=\d+$/
        )
      )
      expect(firstMessages.join('\n')).not.toContain('dsh-user')

      captured.length = 0
      consoleInfo.mockClear()
      const second = await runDshUnpricedBackfill({ db: wrapped, now })
      expect(second).toEqual({ dshUsageMarked: 0, dshReportsMarked: 1 })
      const secondSelects = reportSelects(captured)
      expect(secondSelects).toHaveLength(1)
      expect(secondSelects[0]?.bindings).toEqual([
        dshPricingCutoverDate,
        'dsh-user',
        '2026-12-27',
        dshBulkSlot(39),
        dshUnpricedBackfillPageLimit + 1
      ])
      const stateAfterSecond = await readStateRow(db)
      expect(stateAfterSecond?.phase).toBe('done')
      expect(stateAfterSecond?.completedAt).toBe(now.toISOString())
      expect(stateAfterSecond?.cursorUserId).toBeNull()
      expect(stateAfterSecond?.cursorUsageDate).toBeNull()
      expect(stateAfterSecond?.cursorSource).toBeNull()
      expect(stateAfterSecond?.cursorModel).toBeNull()
      const secondMessages = infoMessages(consoleInfo)
      expect(secondMessages).toContainEqual(
        expect.stringMatching(/page-read phase=dsh-report keys=1 cursorUsageDate=2026-12-27/)
      )
      expect(secondMessages).toContainEqual(
        expect.stringMatching(
          /^dsh-unpriced-backfill page-written phase=dsh-report marks=1 cursorAdvanced=true elapsedMs=\d+$/
        )
      )
    } finally {
      consoleInfo.mockRestore()
    }
    expect(await scalarValue(db, `SELECT COUNT(*) FROM daily_report_history WHERE unpriced = 1`)).toBe(41)
  }, 30000)

  // §6's "the same page run twice lands where one run lands" held only for the usage phase. The report
  // phase has its own cursor columns, its own handover to `done`, and a candidate read over a different
  // table, so it needs the same proof: with the state write swallowed, the rerun must converge on the
  // marker snapshot a run that persisted its cursor reaches.
  test('re-running the same report page after a swallowed cursor write is idempotent', async () => {
    // Shape (a): both reports fit in one page, so the rerun (cursor never landed, markers did) finds
    // nothing left and hands over.
    const swallowed = await createBackfillDb(tempDirs)
    await writeStateRow(swallowed, { phase: 'dsh-report' })
    await insertDailyReportHistory(swallowed, { scheduleSlot: 'slot-01' })
    await insertDailyReportHistory(swallowed, { scheduleSlot: 'slot-02' })
    const baseline = await createBackfillDb(tempDirs)
    await writeStateRow(baseline, { phase: 'dsh-report' })
    await insertDailyReportHistory(baseline, { scheduleSlot: 'slot-01' })
    await insertDailyReportHistory(baseline, { scheduleSlot: 'slot-02' })

    const swallowedDb = wrapDb(swallowed, { swallowStateWrite: 'first' })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const first = await runDshUnpricedBackfill({ db: swallowedDb, now })
      expect(first).toEqual({ dshUsageMarked: 0, dshReportsMarked: 2 })
      expect(infoMessages(consoleInfo)).toContainEqual(
        expect.stringMatching(/page-written phase=dsh-report marks=2 cursorAdvanced=false elapsedMs=\d+$/)
      )

      consoleInfo.mockClear()
      const second = await runDshUnpricedBackfill({ db: swallowedDb, now })
      expect(second).toEqual({ dshUsageMarked: 0, dshReportsMarked: 0 })
      expect(infoMessages(consoleInfo)).toEqual(['dsh-unpriced-backfill no-work phase=dsh-report'])
    } finally {
      consoleInfo.mockRestore()
    }

    const stateAfter = await readStateRow(swallowed)
    expect(stateAfter?.phase).toBe('done')
    expect(stateAfter?.completedAt).toBe(now.toISOString())
    expect(stateAfter?.cursorUserId).toBeNull()
    expect(stateAfter?.cursorSource).toBeNull()

    await runDshUnpricedBackfill({ db: baseline, now })
    await runDshUnpricedBackfill({ db: baseline, now })
    expect(await reportMarkerSnapshot(swallowed)).toEqual(await reportMarkerSnapshot(baseline))

    // Shape (b): 41 reports span one page plus the lookahead row, so the rerun re-reads page one from
    // the top — the 40 already-marked rows drop out of the candidate predicate and only the lookahead
    // row is left. Same end state as the run that persisted its cursor.
    const swallowedB = await createBackfillDb(tempDirs)
    await writeStateRow(swallowedB, { phase: 'dsh-report' })
    for (let index = 0; index < 41; index += 1) {
      await insertDailyReportHistory(swallowedB, { reportDate: '2026-12-27', scheduleSlot: dshBulkSlot(index) })
    }
    const baselineB = await createBackfillDb(tempDirs)
    await writeStateRow(baselineB, { phase: 'dsh-report' })
    for (let index = 0; index < 41; index += 1) {
      await insertDailyReportHistory(baselineB, { reportDate: '2026-12-27', scheduleSlot: dshBulkSlot(index) })
    }

    const swallowedDbB = wrapDb(swallowedB, { swallowStateWrite: 'first' })
    const consoleInfoB = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const firstB = await runDshUnpricedBackfill({ db: swallowedDbB, now })
      expect(firstB.dshReportsMarked).toBe(40)
      expect(infoMessages(consoleInfoB)).toContainEqual(
        expect.stringMatching(/page-written phase=dsh-report marks=40 cursorAdvanced=false elapsedMs=\d+$/)
      )

      consoleInfoB.mockClear()
      const secondB = await runDshUnpricedBackfill({ db: swallowedDbB, now })
      expect(secondB.dshReportsMarked).toBe(1)
      expect(infoMessages(consoleInfoB)).toContainEqual(
        expect.stringMatching(/page-written phase=dsh-report marks=1 cursorAdvanced=true elapsedMs=\d+$/)
      )
    } finally {
      consoleInfoB.mockRestore()
    }

    await runDshUnpricedBackfill({ db: baselineB, now })
    await runDshUnpricedBackfill({ db: baselineB, now })
    expect(await reportMarkerSnapshot(swallowedB)).toEqual(await reportMarkerSnapshot(baselineB))
    expect(await scalarValue(swallowedB, `SELECT COUNT(*) FROM daily_report_history WHERE unpriced = 1`)).toBe(41)
  }, 30000)

  test('processes a report owner that sorts before the exhausted usage cursor', async () => {
    const db = await createBackfillDb(tempDirs)
    await writeStateRow(db, {
      phase: 'dsh-usage',
      cursorUserId: 'z_user',
      cursorUsageDate: '2026-12-27',
      cursorSource: 'deepseek-harness',
      cursorModel: 'z_model'
    })
    await insertDailyReportHistory(db, { userId: 'a_user', reportDate: '2026-12-27', scheduleSlot: 'slot-01' })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const first = await runDshUnpricedBackfill({ db, now })
      expect(first).toEqual({ dshUsageMarked: 0, dshReportsMarked: 0 })
      const handover = await readStateRow(db)
      expect(handover?.phase).toBe('dsh-report')
      expect(handover?.cursorUserId).toBeNull()
      expect(handover?.cursorUsageDate).toBeNull()
      expect(handover?.cursorSource).toBeNull()
      expect(handover?.cursorModel).toBeNull()

      const second = await runDshUnpricedBackfill({ db, now })
      expect(second).toEqual({ dshUsageMarked: 0, dshReportsMarked: 1 })
    } finally {
      consoleInfo.mockRestore()
    }
    expect(await scalarValue(db, `SELECT unpriced FROM daily_report_history WHERE user_id = 'a_user'`)).toBe(1)
  })

  test('writes phase=done with completed_at after the last report page and is idle afterwards', async () => {
    const db = await createBackfillDb(tempDirs)
    await writeStateRow(db, { phase: 'dsh-report' })
    await insertDailyReportHistory(db, { scheduleSlot: 'slot-01' })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const first = await runDshUnpricedBackfill({ db, now })
      expect(first).toEqual({ dshUsageMarked: 0, dshReportsMarked: 1 })
      const state = await readStateRow(db)
      expect(state?.phase).toBe('done')
      expect(state?.completedAt).toBe(now.toISOString())

      const runs: string[] = []
      const batches: number[] = []
      const wrapped = wrapDb(db, {
        onStatement: (sql, _bindings, method) => {
          if (method === 'run') runs.push(sql)
        },
        onBatch: (statements) => batches.push(statements.length)
      })
      consoleInfo.mockClear()
      const second = await runDshUnpricedBackfill({ db: wrapped, now })
      expect(second).toEqual({ dshUsageMarked: 0, dshReportsMarked: 0 })
      expect(runs).toEqual([])
      expect(batches).toEqual([])
      expect(infoMessages(consoleInfo)).toEqual(['dsh-unpriced-backfill sweep-complete phase=done'])
    } finally {
      consoleInfo.mockRestore()
    }
  })

  test('writes done from an empty report phase and logs no-work', async () => {
    const db = await createBackfillDb(tempDirs)
    await writeStateRow(db, { phase: 'dsh-report' })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await runDshUnpricedBackfill({ db, now })
      expect(result).toEqual({ dshUsageMarked: 0, dshReportsMarked: 0 })
      expect(infoMessages(consoleInfo)).toEqual(['dsh-unpriced-backfill no-work phase=dsh-report'])
    } finally {
      consoleInfo.mockRestore()
    }
    const state = await readStateRow(db)
    expect(state?.phase).toBe('done')
    expect(state?.completedAt).toBe(now.toISOString())
    expect(state?.cursorUserId).toBeNull()
    expect(state?.cursorUsageDate).toBeNull()
    expect(state?.cursorSource).toBeNull()
    expect(state?.cursorModel).toBeNull()
  })

  test('advances only one phase per tick', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'deepseek-v4' })
    await insertDailyReportHistory(db, { reportDate: '2026-12-20', scheduleSlot: 'slot-01' })
    const captured: CapturedStatement[] = []
    const wrapped = wrapDb(db, {
      onStatement: (sql, bindings, method) => captured.push({ sql, bindings, method }),
      // wrapDb.batch does not call onStatement, so a daily_report_history write hidden inside the
      // usage page's batch would escape a capture that only watches first/all/run. Batch entries
      // get their own 'batch' tag so they are not mistaken for a direct .run().
      onBatch: (statements) =>
        captured.push(
          ...statements.map((statement) => ({
            sql: statementSql(statement),
            bindings: [],
            method: 'batch' as const
          }))
        )
    })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const first = await runDshUnpricedBackfill({ db: wrapped, now })
      expect(first).toEqual({ dshUsageMarked: 1, dshReportsMarked: 0 })
      // Prove the batch channel itself contributed, not just onStatement: the row-level
      // `UPDATE daily_usage` reaches D1 only through db.batch, so it can only be captured here.
      expect(captured.some((entry) => entry.sql.includes('UPDATE daily_usage'))).toBe(true)
      expect(captured.some((entry) => entry.sql.includes('daily_report_history'))).toBe(false)
      expect(infoMessages(consoleInfo).some((message) => message.includes('phase=dsh-report'))).toBe(false)
    } finally {
      consoleInfo.mockRestore()
    }
    const handover = await readStateRow(db)
    expect(handover?.phase).toBe('dsh-report')
    expect(handover?.cursorUserId).toBeNull()
    expect(await scalarValue(db, `SELECT unpriced FROM daily_report_history`)).toBe(0)

    const second = await runDshUnpricedBackfill({ db, now })
    expect(second).toEqual({ dshUsageMarked: 0, dshReportsMarked: 1 })
    expect(await scalarValue(db, `SELECT unpriced FROM daily_report_history`)).toBe(1)
  })

  test('does not fall back on an unknown phase', async () => {
    const db = await createBackfillDb(tempDirs)
    await writeStateRow(db, { phase: 'summaries' })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      await expect(runDshUnpricedBackfill({ db, now })).rejects.toThrow(
        'dsh unpriced backfill: unknown phase summaries'
      )
      expect(infoMessages(consoleInfo)).toEqual([])
    } finally {
      consoleInfo.mockRestore()
    }
    const state = await readStateRow(db)
    expect(state?.phase).toBe('summaries')
    expect(state?.updatedAt).toBe('2026-12-21T00:00:00.000Z')
  })

  test('reports the complete line when the sweep finishes', async () => {
    const db = await createBackfillDb(tempDirs)
    await writeStateRow(db, { phase: 'dsh-report' })
    await insertDailyReportHistory(db, { scheduleSlot: 'slot-01' })
    await insertDailyReportHistory(db, { scheduleSlot: 'slot-02' })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await runDshUnpricedBackfill({ db, now })
      expect(result.dshReportsMarked).toBe(2)
      expect(infoMessages(consoleInfo)).toContainEqual(
        expect.stringMatching(/^dsh-unpriced-backfill complete pageMarks=2 tickElapsedMs=\d+$/)
      )
    } finally {
      consoleInfo.mockRestore()
    }
  })

  test('starts a fresh sweep under a new generation label', async () => {
    const db = await createBackfillDb(tempDirs)
    const previousGenerationId = 'dsh-unpriced-backfill@2027-01-15'
    await writeStateRow(db, { phase: 'done', completedAt: '2027-01-15T00:00:00.000Z' }, previousGenerationId)
    const previousBefore = await readStateRow(db, previousGenerationId)
    await insertDailyUsage(db, { userId: 'a_user', usageDate: '2026-12-20', model: 'deepseek-v4' })
    const captured: CapturedStatement[] = []
    const wrapped = wrapDb(db, {
      onStatement: (sql, bindings, method) => captured.push({ sql, bindings, method })
    })
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await runDshUnpricedBackfill({ db: wrapped, now })
      expect(result).toEqual({ dshUsageMarked: 1, dshReportsMarked: 0 })
      const stateReads = captured.filter(
        (entry) => entry.method === 'first' && entry.sql.includes('FROM usage_summary_backfill_state')
      )
      expect(stateReads.length).toBeGreaterThan(0)
      for (const read of stateReads) {
        expect(read.bindings).toEqual([dshUnpricedBackfillStateId])
      }
      expect(captured.flatMap((entry) => entry.bindings)).not.toContain(previousGenerationId)
    } finally {
      consoleInfo.mockRestore()
    }
    expect(await readStateRow(db, previousGenerationId)).toEqual(previousBefore)
    expect((await readStateRow(db))?.phase).toBe('dsh-report')
    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage`)).toBe(1)

    const completedDb = await createBackfillDb(tempDirs)
    await writeStateRow(completedDb, { phase: 'done', completedAt: now.toISOString() })
    await insertDailyUsage(completedDb, { userId: 'a_user', usageDate: '2026-12-20', model: 'deepseek-v4' })
    const completedBefore = await readStateRow(completedDb)
    const runs: string[] = []
    const batches: number[] = []
    const completedWrapped = wrapDb(completedDb, {
      onStatement: (sql, _bindings, method) => {
        if (method === 'run') runs.push(sql)
      },
      onBatch: (statements) => batches.push(statements.length)
    })
    const laterConsole = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const later = new Date(now.getTime() + 31 * 86_400_000)
      const idle = await runDshUnpricedBackfill({ db: completedWrapped, now: later })
      expect(idle).toEqual({ dshUsageMarked: 0, dshReportsMarked: 0 })
      expect(runs).toEqual([])
      expect(batches).toEqual([])
      expect(infoMessages(laterConsole)).toEqual(['dsh-unpriced-backfill sweep-complete phase=done'])
    } finally {
      laterConsole.mockRestore()
    }
    expect(await readStateRow(completedDb)).toEqual(completedBefore)
    expect(await scalarValue(completedDb, `SELECT unpriced FROM daily_usage`)).toBe(0)
  }, 30000)

  // This case pins a documented boundary, it is not a failing expectation: `phase = 'done'` is terminal
  // and the cursor only ever advances, so a row whose `usage_date` is inside the window but that
  // reaches the server after the sweep completed is never marked — it stays an unmarked exact `$0.00`
  // until a generation bump re-opens the sweep. Every user-facing surface discloses this class
  // (`README.md`, `skills/tokenboard/SKILL.md`, `AGENTS.md`, the landing page, `CHANGELOG.md`,
  // design §已知边界 第 3 段). Changing the semantics later must be a deliberate edit here.
  test('leaves an in-window row uploaded after the sweep finished unmarked', async () => {
    const db = await createBackfillDb(tempDirs)
    await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'first-generation' })

    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      // Run the sweep out for real, so `done` is a state the runner reached rather than one hand-written
      // into the fixture.
      await runDshUnpricedBackfill({ db, now })
      await runDshUnpricedBackfill({ db, now })
      const stateAfterSweep = await readStateRow(db)
      expect(stateAfterSweep?.phase).toBe('done')
      expect(stateAfterSweep?.completedAt).toBe(now.toISOString())
      expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE model = 'first-generation'`)).toBe(1)

      // The late arrival: in window, zero cost, unmarked, under a key that recorded tokens — exactly
      // the shape the candidate predicate would have selected had the sweep still been open.
      await insertDailyUsage(db, { usageDate: '2026-12-20', model: 'late-arrival' })
      consoleInfo.mockClear()
      const later = new Date(now.getTime() + 86_400_000)
      const result = await runDshUnpricedBackfill({ db, now: later })
      expect(result).toEqual({ dshUsageMarked: 0, dshReportsMarked: 0 })
      expect(infoMessages(consoleInfo)).toEqual(['dsh-unpriced-backfill sweep-complete phase=done'])
    } finally {
      consoleInfo.mockRestore()
    }

    expect(await scalarValue(db, `SELECT unpriced FROM daily_usage WHERE model = 'late-arrival'`)).toBe(0)
    expect((await readStateRow(db))?.completedAt).toBe(now.toISOString())
  }, 30000)

  test('throws on a half-filled report cursor or one that still carries cursor_model', async () => {
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const modelBearing = await createBackfillDb(tempDirs)
      await writeStateRow(modelBearing, {
        phase: 'dsh-report',
        cursorUserId: 'dsh-user',
        cursorUsageDate: '2026-12-27',
        cursorSource: 'slot-01',
        cursorModel: 'leftover-model'
      })
      await insertDailyReportHistory(modelBearing, { scheduleSlot: 'slot-02' })
      await expect(runDshUnpricedBackfill({ db: modelBearing, now })).rejects.toThrow(
        'dsh unpriced backfill cursor is incomplete'
      )
      expect(await scalarValue(modelBearing, `SELECT unpriced FROM daily_report_history`)).toBe(0)

      const halfFilled = await createBackfillDb(tempDirs)
      await writeStateRow(halfFilled, {
        phase: 'dsh-report',
        cursorUserId: 'dsh-user',
        cursorSource: 'slot-01'
      })
      await insertDailyReportHistory(halfFilled, { scheduleSlot: 'slot-02' })
      await expect(runDshUnpricedBackfill({ db: halfFilled, now })).rejects.toThrow(
        'dsh unpriced backfill cursor is incomplete'
      )
      expect(await scalarValue(halfFilled, `SELECT unpriced FROM daily_report_history`)).toBe(0)
    } finally {
      consoleInfo.mockRestore()
    }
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

function dshBulkSlot(index: number) {
  return `slot-${String(index).padStart(2, '0')}`
}

// A report snapshot's top-level source_split is the only column the report phase may match on, so
// the fixtures keep the DeepSeek Harness marker in text form: present here, absent there.
const reportSourceSplitWithDsh = JSON.stringify([
  { source: 'claude-code', totalTokens: 100, totalTokensWithoutCacheRead: 80, inputTokens: 80, cacheReadTokens: 20 },
  {
    source: 'deepseek-harness',
    totalTokens: 50,
    totalTokensWithoutCacheRead: 50,
    inputTokens: 50,
    cacheReadTokens: 0
  }
])

const reportSourceSplitWithoutDsh = JSON.stringify([
  { source: 'claude-code', totalTokens: 100, totalTokensWithoutCacheRead: 80, inputTokens: 80, cacheReadTokens: 20 }
])

// Same tool name, but only nested inside top_models[].sourceSplit — the column the report phase
// must NOT match (report-queries.ts keeps the per-model split nested, so matching it marks nothing).
const reportTopModelsWithNestedDsh = JSON.stringify([
  {
    model: 'claude-sonnet',
    totalTokens: 100,
    totalTokensWithoutCacheRead: 80,
    inputTokens: 80,
    cacheReadTokens: 20,
    costUsd: 1,
    unpriced: false,
    sourceSplit: [{ source: 'claude-code' }]
  },
  {
    model: 'deepseek-v4',
    totalTokens: 50,
    totalTokensWithoutCacheRead: 50,
    inputTokens: 50,
    cacheReadTokens: 0,
    costUsd: 0,
    unpriced: false,
    sourceSplit: [{ source: 'deepseek-harness' }]
  }
])

type ReportSeed = {
  id?: string
  userId?: string
  reportDate?: string
  scheduleSlot: string
  costUsd?: number
  sourceSplit?: string
  topModels?: string
  generatedAt?: string
  updatedAt?: string
  unpriced?: number
}

async function insertDailyReportHistory(db: D1Database, seed: ReportSeed) {
  const userId = seed.userId ?? 'dsh-user'
  const reportDate = seed.reportDate ?? '2026-12-27'
  await db
    .prepare(
      `INSERT INTO daily_report_history (
         id, user_id, report_date, schedule_slot, display_name, timezone, dashboard_url,
         total_tokens, total_tokens_without_cache_read, cache_read_rate, cost_usd, session_count,
         source_split, top_models, generated_at, updated_at, unpriced
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      seed.id ?? `report-${userId}-${reportDate}-${seed.scheduleSlot}`,
      userId,
      reportDate,
      seed.scheduleSlot,
      'Dsh User',
      'UTC',
      'https://tokenboard.example.com/dashboard',
      150,
      130,
      0,
      seed.costUsd ?? 0,
      1,
      seed.sourceSplit ?? reportSourceSplitWithDsh,
      seed.topModels ?? '[]',
      seed.generatedAt ?? '2026-12-28T00:00:00.000Z',
      seed.updatedAt ?? '2026-12-28T00:00:00.000Z',
      seed.unpriced ?? 0
    )
    .run()
}

// Everything except the `unpriced` marker, each column cast to text so a rewritten snapshot value
// differs even when the stored numeric rendering changes shape.
async function reportSnapshot(db: D1Database) {
  const rows = await db
    .prepare(
      `SELECT id, user_id as userId, report_date as reportDate, schedule_slot as scheduleSlot,
              display_name as displayName, timezone, dashboard_url as dashboardUrl,
              CAST(total_tokens AS TEXT) as totalTokens,
              CAST(total_tokens_without_cache_read AS TEXT) as totalTokensWithoutCacheRead,
              CAST(cache_read_rate AS TEXT) as cacheReadRate,
              CAST(cost_usd AS TEXT) as costUsd,
              CAST(session_count AS TEXT) as sessionCount,
              CAST(source_split AS TEXT) as sourceSplit,
              CAST(top_models AS TEXT) as topModels,
              CAST(generated_at AS TEXT) as generatedAt,
              CAST(updated_at AS TEXT) as updatedAt
       FROM daily_report_history
       ORDER BY user_id, report_date, schedule_slot`
    )
    .bind()
    .all<Record<string, unknown>>()
  return rows.results ?? []
}

// The report counterpart of `markerSnapshot`: key columns plus the marker, which is exactly what an
// idempotency comparison needs. `reportSnapshot` above deliberately excludes `unpriced` to prove the
// runner touches nothing else; that query cannot tell a rerun that marked twice from one that skipped.
async function reportMarkerSnapshot(db: D1Database) {
  const rows = await db
    .prepare(
      `SELECT id, user_id, report_date, schedule_slot, unpriced
       FROM daily_report_history
       ORDER BY user_id, report_date, schedule_slot`
    )
    .bind()
    .all<Record<string, unknown>>()
  return rows.results ?? []
}

// The state row this fixture writes, spelled once. `writeStateRow`'s parameter and `readStateRow`'s
// row type used to carry the six columns separately; the read face adds only what the helper always
// stamps (`updated_at`) and makes every column present (a stored NULL comes back as null, not absent).
type StateRowSeed = {
  phase: string
  cursorUserId?: string | null
  cursorUsageDate?: string | null
  cursorSource?: string | null
  cursorModel?: string | null
  completedAt?: string | null
}

type StateRowRecord = Required<StateRowSeed> & { updatedAt: string }

async function writeStateRow(db: D1Database, state: StateRowSeed, id = dshUnpricedBackfillStateId) {
  await db
    .prepare(
      `INSERT INTO usage_summary_backfill_state (
         id, phase, cursor_user_id, cursor_usage_date, cursor_source, cursor_model, completed_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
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

async function readStateRow(db: D1Database, id = dshUnpricedBackfillStateId) {
  return db
    .prepare(
      `SELECT phase, cursor_user_id as cursorUserId, cursor_usage_date as cursorUsageDate,
              cursor_source as cursorSource, cursor_model as cursorModel,
              completed_at as completedAt, updated_at as updatedAt
       FROM usage_summary_backfill_state
       WHERE id = ?`
    )
    .bind(id)
    .first<StateRowRecord>()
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

type CapturedStatement = {
  sql: string
  bindings: unknown[]
  method: 'first' | 'all' | 'run' | 'batch'
  // Rows an `all` call returned, so a case can assert on what a SELECT actually handed back instead
  // of re-running it after the runner has already mutated the rows its predicate reads.
  rows?: unknown[]
}

function candidateSelects(captured: CapturedStatement[]) {
  return captured.filter((entry) => entry.method === 'all' && entry.sql.includes(dshUsageCandidateSqlFragment))
}

function reportSelects(captured: CapturedStatement[]) {
  return captured.filter((entry) => entry.method === 'all' && entry.sql.includes('FROM daily_report_history'))
}

type DbHookOptions = {
  rewriteSql?: (sql: string) => string
  swallowStateWrite?: 'always' | 'first'
  failBatch?: boolean
  // Fabricate what D1 hands back for every statement of a batch, positions kept, so countMarks can be
  // driven with a result that carries no `meta` at all or a `changes` of null. Both shapes are
  // deliberately OFF-contract, not sanctioned ones: `@cloudflare/workers-types` declares
  // `changes: number` required and non-nullable (`index.d.ts:14988`) and `D1Response.meta` required
  // (`:15015-15016`), and neither the local sqlite driver nor a real Worker returns less. The count is
  // still read off a value this runner does not control — `runStatementBatches` forwards whatever
  // `db.batch` gave back — so the absent-value branch is defensive coverage whose cost is a wrong
  // progress report, which is why it gets a case even though no shipping producer makes these shapes.
  markBatchResults?: 'missing-meta' | 'null-changes'
  onBatch?: (statements: D1PreparedStatement[]) => void
  onStatement?: (sql: string, bindings: unknown[], method: 'first' | 'all' | 'run', rows?: unknown[]) => void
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
            all: async () => {
              const out = await bound.all()
              options.onStatement?.(effectiveSql, bindings, 'all', out.results ?? [])
              return out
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
      const results = await db.batch(statements)
      if (options.markBatchResults === 'missing-meta') return results.map(() => ({ success: true }))
      if (options.markBatchResults === 'null-changes') {
        return results.map(() => ({ success: true, meta: { changes: null } }))
      }
      return results
    }
  } as unknown as D1Database
}

function statementSql(statement: D1PreparedStatement) {
  return (statement as unknown as { sql: string }).sql
}

function infoMessages(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0]))
}
