import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test } from 'vitest'
import { createSqliteD1, runSql } from '../../../test/sqlite-d1'
import { dailySelfHealStateId, runDailyUsageSelfHeal } from '../../ingest/repository/daily-self-heal'
import { usageSummaryBackfillStateId } from '../../ingest/repository/types'
import { getPublicTotals } from './totals'

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../db/migrations')

// The public card is served to anonymous viewers, so one public account must not be able to make
// it fail for everyone. `SUM()` over integer token columns throws "integer overflow" past int64,
// and a public account can build that sum deliberately (each row is capped at 1e12 tokens, so
// ~9.2M rows reach it). `total()` accumulates in floating point and cannot overflow; this runs
// the real statement against the real schema and proves the plain SUM failure mode is real.
describe('getPublicTotals integer overflow', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  test('totals built from rows that overflow int64 still return', async () => {
    const { path, db } = createDb(tempDirs)

    // Two rows at int64 max: their integer sum is exactly one past what `SUM()` can hold.
    expect(() => runSql(path, 'SELECT SUM(total_tokens) FROM daily_usage')).toThrow(/integer overflow/)

    const totals = await getPublicTotals({
      db,
      userId: 'seed-user',
      today: '2026-05-15',
      monthStart: '2026-05-01',
      summaryStrict: false,
      includeBreakdown: true,
      includeSourceSplit: true,
      includeCardModels: true
    })

    expect(totals).not.toBeNull()
    expect(Number(totals?.totalTokens)).toBeGreaterThan(9e18)
    expect(Number.isFinite(Number(totals?.totalTokens))).toBe(true)
    expect(Number(totals?.totalTokensWithoutCacheRead)).toBeGreaterThan(9e18)
    // The month window and its per-source breakdown sum the same rows and must survive too.
    expect(Number(totals?.monthTokens)).toBeGreaterThan(9e18)
    expect(String(totals?.sourceSplit)).toContain('claude-code')
    expect(String(totals?.cardAllTimeModels)).toContain('model-a')
    expect(String(totals?.cardMonthModels)).toContain('model-b')
  })
})

function createDb(tempDirs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-public-totals-overflow-'))
  tempDirs.push(dir)
  const path = join(dir, 'totals.sqlite')
  runSql(
    path,
    readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort()
      .map((file) => `.read ${join(migrationsDir, file)}`)
      .join('\n')
  )
  // The int64 maximum is not something the ingest API accepts; it stands in for the ~9.2M capped
  // rows an uploader would need to reach the same sum.
  runSql(
    path,
    `
    INSERT INTO users (id, email, name, image, created_at, updated_at)
    VALUES ('seed-user', NULL, NULL, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO profiles (user_id, slug, display_name, timezone, timezone_source, is_public, participates_in_leaderboards, created_at, updated_at)
    VALUES ('seed-user', 'seed', 'seed', 'UTC', 'user', 1, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO daily_usage (
      user_id, device_id, source, usage_date, timezone, model,
      input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
      total_tokens, cost_usd, session_count, snapshot_hash, synced_at
    ) VALUES
      ('seed-user', 'device-1', 'claude-code', '2026-05-10', 'UTC', 'model-a', 0, 0, 0, 0, 9223372036854775807, 0, 1, 'hash-a', '2026-05-10T00:00:00Z'),
      ('seed-user', 'device-2', 'claude-code', '2026-05-11', 'UTC', 'model-b', 0, 0, 0, 0, 9223372036854775807, 0, 1, 'hash-b', '2026-05-11T00:00:00Z');
  `
  )
  return { path, db: createSqliteD1(path) }
}

// C1 surface check: the public card's all-time numbers come from the rollup when it is at
// least as fresh as the summary rows, and from a summary recompute otherwise. A drifted
// summary row therefore leaks into the card in both modes until the daily self-heal repairs
// it — the card has no raw fallback for a key the cache already holds.
describe('getPublicTotals under a drifted summary row', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  async function totalsFor(db: D1Database, summaryStrict: boolean) {
    return getPublicTotals({
      db,
      userId: 'seed-user',
      today: '2026-05-15',
      monthStart: '2026-05-01',
      summaryStrict,
      includeBreakdown: false,
      includeSourceSplit: false
    })
  }

  // The card's numbers move because the summaries sweep repairs the row; the totals
  // sweep has its own case in summary-parity (corrupt totals with an intact summary).
  test('a drifted summary row is served until the self-heal round repairs the summary', async () => {
    const { db } = seed(
      tempDirs,
      `
      INSERT INTO usage_summary_backfill_state (id, phase, completed_at, updated_at)
      VALUES ('${usageSummaryBackfillStateId}', 'totals', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO daily_usage (
        user_id, device_id, source, usage_date, timezone, model,
        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
        total_tokens, cost_usd, session_count, snapshot_hash, synced_at
      ) VALUES (
        'seed-user', 'device-1', 'claude-code', '2026-05-10', 'UTC', 'model-a',
        100, 0, 0, 0, 165, 0.5, 1, 'hash-a', '2026-05-10T00:00:00Z'
      );
      INSERT INTO daily_usage_summary (
        user_id, usage_date, source, model, timezone, total_tokens,
        total_tokens_without_cache_read, cost_usd, updated_at
      ) VALUES (
        'seed-user', '2026-05-10', 'claude-code', 'model-a', 'UTC', 7, 7, 0, '2026-05-11T08:00:00.000Z'
      );
      -- Deliberately different from the drifted summary row: the rollup branch would serve
      -- 5/0.25, so the 7/0 below proves the newer summary was recomputed instead.
      INSERT INTO user_usage_totals (user_id, total_tokens, total_tokens_without_cache_read, cost_usd, session_count, updated_at)
      VALUES ('seed-user', 5, 5, 0.25, 1, '2026-05-10T08:00:00.000Z');
      `
    )

    // The summary is newer than the rollup, so the card recomputes from the drifted row:
    // 7/0 (summary), never 5/0.25 (rollup).
    for (const summaryStrict of [false, true]) {
      const drifted = await totalsFor(db, summaryStrict)
      expect(Number(drifted?.totalTokens)).toBe(7)
      expect(Number(drifted?.totalCostUsd)).toBe(0)
    }

    // Master's daily self-heal API: run rounds until the pass reports done. A stuck
    // healer would leave the drift unrepaired and fail the assertions below anyway,
    // but the explicit phase check makes the failure name the real cause.
    const healNow = new Date()
    let healed = false
    for (let round = 0; round < 20; round += 1) {
      await runDailyUsageSelfHeal({ db, now: healNow })
      const state = await db
        .prepare('SELECT phase FROM usage_summary_backfill_state WHERE id = ?')
        .bind(dailySelfHealStateId)
        .first<{ phase: string }>()
      if (state?.phase === 'done') {
        healed = true
        break
      }
    }
    expect(healed).toBe(true)

    for (const summaryStrict of [false, true]) {
      const repaired = await totalsFor(db, summaryStrict)
      expect(Number(repaired?.totalTokens)).toBe(165)
      expect(Number(repaired?.totalCostUsd)).toBe(0.5)
    }
  })
})

// `dataUpdatedAt` is what the README card's optional freshness stamp prints, so the two
// effective_totals branches must each name the instant their numbers come from: the rollup
// row's own stamp in branch A, the newest summary row in branch B. A branch that silently
// stops producing the column would blank the stamp (or, worse, leave it to the other
// branch's value) and no other test would notice — the service tests stub the whole row.
describe('getPublicTotals dataUpdatedAt', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  async function totalsFor(db: D1Database) {
    return getPublicTotals({
      db,
      userId: 'seed-user',
      today: '2026-05-15',
      monthStart: '2026-05-01',
      summaryStrict: false,
      includeBreakdown: false,
      includeSourceSplit: false
    })
  }

  test('branch A: the rollup stamp wins while no summary row is newer', async () => {
    const { path, db } = seed(
      tempDirs,
      `
      INSERT INTO user_usage_totals (user_id, total_tokens, total_tokens_without_cache_read, cost_usd, session_count, updated_at)
      VALUES ('seed-user', 100, 100, 1.5, 1, '2026-05-12T08:00:00.000Z');
      INSERT INTO daily_usage_summary (
        user_id, usage_date, source, model, timezone, total_tokens, total_tokens_without_cache_read, cost_usd, updated_at
      ) VALUES ('seed-user', '2026-05-10', 'claude-code', 'model-a', 'UTC', 100, 100, 1.5, '2026-05-11T08:00:00.000Z');
      `
    )
    expect(path).toBeTruthy()

    const totals = await totalsFor(db)
    expect(Number(totals?.totalTokens)).toBe(100)
    expect(totals?.dataUpdatedAt).toBe('2026-05-12T08:00:00.000Z')
  })

  test('branch B: the newest summary stamp is used when it overrides the rollup', async () => {
    const { db } = seed(
      tempDirs,
      `
      INSERT INTO user_usage_totals (user_id, total_tokens, total_tokens_without_cache_read, cost_usd, session_count, updated_at)
      VALUES ('seed-user', 100, 100, 1.5, 1, '2026-05-12T08:00:00.000Z');
      INSERT INTO daily_usage_summary (
        user_id, usage_date, source, model, timezone, total_tokens, total_tokens_without_cache_read, cost_usd, updated_at
      ) VALUES
        ('seed-user', '2026-05-10', 'claude-code', 'model-a', 'UTC', 60, 60, 0.9, '2026-05-13T09:00:00.000Z'),
        ('seed-user', '2026-05-11', 'codex', 'model-b', 'UTC', 40, 40, 0.6, '2026-05-13T09:30:00.000Z');
      `
    )

    const totals = await totalsFor(db)
    expect(Number(totals?.totalTokens)).toBe(100)
    // The newest of the two summary rows, not their sum and not the older rollup stamp.
    expect(totals?.dataUpdatedAt).toBe('2026-05-13T09:30:00.000Z')
  })

  test('no rows at all yields a null stamp rather than a fabricated time', async () => {
    const { db } = seed(tempDirs, '')

    const totals = await totalsFor(db)
    expect(Number(totals?.totalTokens)).toBe(0)
    expect(totals?.dataUpdatedAt ?? null).toBeNull()
  })
})

describe('getPublicTotals split card model breakdowns', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  test('returns separate all-time and monthly model totals ordered by total_tokens DESC', async () => {
    const { db } = seed(
      tempDirs,
      `
      INSERT INTO daily_usage_summary (
        user_id, usage_date, source, model, timezone, total_tokens, total_tokens_without_cache_read, cost_usd, updated_at
      ) VALUES
        ('seed-user', '2026-04-10', 'claude-code', 'claude-sonnet-4-6', 'UTC', 9000, 1000, 1.0, '2026-04-10T10:00:00.000Z'),
        ('seed-user', '2026-04-15', 'codex', 'gpt-5.4-codex', 'UTC', 4000, 3000, 0.8, '2026-04-15T10:00:00.000Z'),
        ('seed-user', '2026-05-05', 'antigravity', 'gemini-4-hydrogen', 'UTC', 2000, 200, 0, '2026-05-05T10:00:00.000Z'),
        ('seed-user', '2026-05-06', 'codex', 'gpt-5.4-codex', 'UTC', 500, 450, 0.2, '2026-05-06T10:00:00.000Z');
      `
    )

    const totals = await getPublicTotals({
      db,
      userId: 'seed-user',
      today: '2026-05-15',
      monthStart: '2026-05-01',
      summaryStrict: false,
      includeBreakdown: false,
      includeSourceSplit: false,
      includeCardModels: true
    })

    const allTime = JSON.parse(String(totals?.cardAllTimeModels ?? '[]')) as Array<{
      model: string
      totalTokens: number
    }>
    const month = JSON.parse(String(totals?.cardMonthModels ?? '[]')) as Array<{
      model: string
      totalTokens: number
    }>

    expect(allTime).toEqual([
      { model: 'claude-sonnet-4-6', totalTokens: 9000 },
      { model: 'gpt-5.4-codex', totalTokens: 4500 },
      { model: 'gemini-4-hydrogen', totalTokens: 2000 }
    ])
    expect(month).toEqual([
      { model: 'gemini-4-hydrogen', totalTokens: 2000 },
      { model: 'gpt-5.4-codex', totalTokens: 500 }
    ])
    expect(Number(totals?.allTimeModelCount)).toBe(3)
    expect(Number(totals?.monthModelCount)).toBe(2)
  })

  test('returns empty cardMonthModels while preserving historical cardAllTimeModels when current month has no rows', async () => {
    const { db } = seed(
      tempDirs,
      `
      INSERT INTO daily_usage_summary (
        user_id, usage_date, source, model, timezone, total_tokens, total_tokens_without_cache_read, cost_usd, updated_at
      ) VALUES
        ('seed-user', '2026-03-20', 'claude-code', 'claude-sonnet-4-6', 'UTC', 5000, 500, 0.5, '2026-03-20T10:00:00.000Z');
      `
    )

    const totals = await getPublicTotals({
      db,
      userId: 'seed-user',
      today: '2026-05-15',
      monthStart: '2026-05-01',
      summaryStrict: false,
      includeBreakdown: false,
      includeSourceSplit: false,
      includeCardModels: true
    })

    expect(JSON.parse(String(totals?.cardAllTimeModels ?? '[]'))).toEqual([
      { model: 'claude-sonnet-4-6', totalTokens: 5000 }
    ])
    expect(JSON.parse(String(totals?.cardMonthModels ?? '[]'))).toEqual([])
    expect(Number(totals?.allTimeModelCount)).toBe(1)
    expect(Number(totals?.monthModelCount)).toBe(0)
  })
})

// The card's windows must each report the marker from their own scope: a day with one
// unpriced model makes that day's (and the month's and the total's) cost a lower bound,
// while `costAvailable` stays the source-level answer — the marker is an independent flag.
describe('getPublicTotals unpriced marker', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  async function totalsFor(db: D1Database, summaryStrict: boolean) {
    return getPublicTotals({
      db,
      userId: 'seed-user',
      today: '2026-05-15',
      monthStart: '2026-05-01',
      summaryStrict,
      includeBreakdown: true,
      includeSourceSplit: true
    })
  }

  test('marks each window and the per-model entry that contain unpriced usage', async () => {
    const { db } = seed(
      tempDirs,
      `
      INSERT INTO daily_usage (
        user_id, device_id, source, usage_date, timezone, model,
        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
        total_tokens, cost_usd, session_count, unpriced, snapshot_hash, synced_at
      ) VALUES (
        'seed-user', 'device-1', 'claude-code', '2026-05-15', 'UTC', 'glm_for_coding',
        100, 0, 0, 0, 100, 0, 1, 1, 'hash-a', '2026-05-15T00:00:00Z'
      );
      INSERT INTO daily_usage (
        user_id, device_id, source, usage_date, timezone, model,
        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
        total_tokens, cost_usd, session_count, unpriced, snapshot_hash, synced_at
      ) VALUES (
        'seed-user', 'device-1', 'claude-code', '2026-05-12', 'UTC', 'claude-sonnet-4-5',
        100, 0, 0, 0, 100, 0.5, 1, 0, 'hash-b', '2026-05-12T00:00:00Z'
      );
      `
    )

    // Non-strict only: these rows were inserted straight into daily_usage, so the strict
    // path (which reads only daily_usage_summary) has no summary to serve. The strict
    // projection of the marker is covered by the ingest and parity tests.
    for (const summaryStrict of [false]) {
      const totals = await totalsFor(db, summaryStrict)
      expect(Number(totals?.todayUnpriced)).toBe(1)
      expect(Number(totals?.monthUnpriced)).toBe(1)
      expect(Number(totals?.totalUnpriced)).toBe(1)
      // costAvailable stays the source-level answer: an unpriced model is a separate
      // reason the figure is incomplete, and folding it in here would make the card call
      // a claude-code-only account "费用不可用 (Antigravity)". The marker is the flag.
      expect(Number(totals?.todayCostAvailable)).toBe(1)
      expect(Number(totals?.monthCostAvailable)).toBe(1)
      expect(Number(totals?.totalCostAvailable)).toBe(1)
      // The unpriced model's entry says its costUsd is not a price, while the priced model's
      // entry keeps costAvailable true.
      expect(String(totals?.topModels)).toContain('"model":"glm_for_coding"')
      expect(String(totals?.topModels)).toContain('"costAvailable":1,"unpriced":1')
      expect(String(totals?.topModels)).toContain('"model":"claude-sonnet-4-5"')
      expect(String(totals?.topModels)).toContain('"unpriced":0')
    }
  })

  test('leaves fully priced windows available', async () => {
    const { db } = seed(
      tempDirs,
      `
      INSERT INTO daily_usage (
        user_id, device_id, source, usage_date, timezone, model,
        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
        total_tokens, cost_usd, session_count, unpriced, snapshot_hash, synced_at
      ) VALUES (
        'seed-user', 'device-1', 'claude-code', '2026-05-15', 'UTC', 'claude-sonnet-4-5',
        100, 0, 0, 0, 100, 0.5, 1, 0, 'hash-a', '2026-05-15T00:00:00Z'
      );
      `
    )

    const totals = await totalsFor(db, false)
    expect(Number(totals?.todayUnpriced)).toBe(0)
    expect(Number(totals?.monthUnpriced)).toBe(0)
    expect(Number(totals?.totalUnpriced)).toBe(0)
    expect(Number(totals?.todayCostAvailable)).toBe(1)
    expect(Number(totals?.totalCostAvailable)).toBe(1)
  })
})

function seed(tempDirs: string[], dataSql: string) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-public-totals-stamp-'))
  tempDirs.push(dir)
  const path = join(dir, 'totals.sqlite')
  runSql(
    path,
    readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort()
      .map((file) => `.read ${join(migrationsDir, file)}`)
      .join('\n')
  )
  runSql(
    path,
    `
    INSERT INTO users (id, email, name, image, created_at, updated_at)
    VALUES ('seed-user', NULL, NULL, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO profiles (user_id, slug, display_name, timezone, timezone_source, is_public, participates_in_leaderboards, created_at, updated_at)
    VALUES ('seed-user', 'seed', 'seed', 'UTC', 'user', 1, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    ${dataSql}
  `
  )
  return { path, db: createSqliteD1(path) }
}
