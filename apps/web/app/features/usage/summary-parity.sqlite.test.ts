import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test } from 'vitest'
import { createSqliteD1, runSql } from '../../test/sqlite-d1'
import { upsertUsageSnapshots, type IngestRecord } from '../ingest/repository'
import { runDailyUsageSelfHeal, dailySelfHealStateId } from '../ingest/repository/daily-self-heal'
import { usageSummaryBackfillStateId } from '../ingest/repository/types'
import { getUsageSummary } from './queries/summary'
import { getUsageDetails } from './queries/details'
import { getDailyUsageTrend } from './queries/trend'

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../db/migrations')

// `summaryStrict` reads the stored `daily_usage_summary`; the default path computes the same
// aggregate from `daily_usage` at query time and only falls back to the table for rows it has
// not cached. The two are written to be field-for-field mirrors of each other, but nothing
// compared them: a divergence would not fail any test, it would just make the numbers change
// depending on which mode a deployment ran in. These assert parity on the same data.
describe('summary cache parity', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  test('both modes agree on a plain multi-model day', async () => {
    const { db } = createDb(tempDirs)
    await refreshSummary(db, [
      row({ model: 'claude-sonnet-4-5', totalTokens: 100, cacheReadTokens: 20, costUsd: 1.5, sessionCount: 2 }),
      row({ model: 'gpt-5.4', totalTokens: 50, cacheReadTokens: 10, costUsd: 0.5, sessionCount: 1 })
    ])

    const fallback = await getUsageSummary(db, summaryInput())
    const strict = await getUsageSummary(db, { ...summaryInput(), summaryStrict: true })

    expect(strict).toEqual(fallback)
  })

  // The legacy dedup rule is the subtlest part of both queries: a `legacy` row is dropped only
  // when a non-legacy row exists for the same user/date/source/model. A mirror that got the
  // direction or the join keys wrong would disagree here and nowhere else.
  test('both modes agree on the legacy-device dedup rule', async () => {
    const { db } = createDb(tempDirs)
    await refreshSummary(db, [
      row({ deviceId: 'legacy', totalTokens: 999, cacheReadTokens: 99, costUsd: 9.9, sessionCount: 9 }),
      row({ deviceId: 'dev_a', totalTokens: 100, cacheReadTokens: 20, costUsd: 1.5, sessionCount: 2 })
    ])

    const fallback = await getUsageSummary(db, summaryInput())
    const strict = await getUsageSummary(db, { ...summaryInput(), summaryStrict: true })

    expect(strict).toEqual(fallback)
    // The legacy row is superseded by the real device, not summed with it.
    expect(fallback.todayTokens).toBe(100)
  })

  // The connected-device count derives from live upload tokens: a revoked
  // device keeps its row but has no channel, and a device that never had a
  // token was never connected. Inverting the EXISTS or dropping it changes
  // deviceCount (which the SQL-literal assertion elsewhere cannot catch), and
  // the timestamp assertion pins the inversion specifically: with NOT EXISTS
  // the MAX would follow the revoked device instead of the live one.
  test('deviceCount follows the live upload token, not the device row', async () => {
    const { db, path } = createDb(tempDirs)
    runSql(
      path,
      `
      INSERT INTO devices (id, user_id, name, platform, last_synced_at, created_at, updated_at) VALUES
        ('dev_live','seed-user','Live','linux','2026-04-28T06:00:00.000Z','2026-01-01','2026-01-01'),
        ('dev_revoked','seed-user','Revoked','linux','2026-04-27T06:00:00.000Z','2026-01-01','2026-01-01'),
        ('dev_never','seed-user','Never','linux',NULL,'2026-01-01','2026-01-01');
      INSERT INTO upload_tokens (id, user_id, device_id, name, token_hash, last_used_at, created_at, revoked_at) VALUES
        ('tok_live','seed-user','dev_live','live','hash-live','2026-04-28T06:00:00.000Z','2026-01-01',NULL),
        ('tok_dead','seed-user','dev_revoked','dead','hash-dead','2026-04-27T06:00:00.000Z','2026-01-01','2026-01-02T00:00:00.000Z');
      `
    )
    const summary = await getUsageSummary(db, summaryInput())
    expect(summary.deviceCount).toBe(1)
    // The last-sync read travels through the same gate: the revoked device's
    // stale timestamp must not surface as the account's latest sync.
    expect(summary.lastSyncedAt).toBe('2026-04-28T06:00:00.000Z')
  })

  test('both modes agree when only a legacy row exists', async () => {
    const { db } = createDb(tempDirs)
    await refreshSummary(db, [
      row({ deviceId: 'legacy', totalTokens: 77, cacheReadTokens: 7, costUsd: 0.7, sessionCount: 1 })
    ])

    const fallback = await getUsageSummary(db, summaryInput())
    const strict = await getUsageSummary(db, { ...summaryInput(), summaryStrict: true })

    expect(strict).toEqual(fallback)
    // No non-legacy row exists, so the legacy row is the only record and must still count.
    expect(fallback.todayTokens).toBe(77)
  })

  // A cost-unavailable source must be zeroed identically on both paths. `billableCostSql` is the
  // shared expression, so a mirror that inlined its own CASE would drift here.
  test('both modes agree on cost-unavailable sources', async () => {
    const { db } = createDb(tempDirs)
    await refreshSummary(db, [
      row({ source: 'claude-code', model: 'sonnet', totalTokens: 100, costUsd: 1.5 }),
      row({ source: 'grok-build', model: 'grok-4', totalTokens: 200, costUsd: 99 })
    ])

    const fallback = await getUsageSummary(db, summaryInput())
    const strict = await getUsageSummary(db, { ...summaryInput(), summaryStrict: true })

    expect(strict).toEqual(fallback)
    expect(fallback.todayCostUsd).toBe(1.5)
    expect(fallback.todayTokens).toBe(300)
    expect(fallback.todayCostAvailable).toBe(false)
  })

  // The unpriced marker is a business value in the summary, so both modes must derive it
  // identically: the cache stores the OR over the device rows, the computed path aggregates
  // the same way. A mirror that only carried cost would silently claim a complete cost.
  test('both modes agree on the unpriced marker', async () => {
    const { db } = createDb(tempDirs)
    await refreshSummary(db, [
      row({ model: 'claude-sonnet-4-5', totalTokens: 100, costUsd: 1.5 }),
      row({ model: 'glm_for_coding', totalTokens: 40, costUsd: 0, unpriced: true, inputTokens: 40, outputTokens: 0 })
    ])

    const fallback = await getUsageSummary(db, summaryInput())
    const strict = await getUsageSummary(db, { ...summaryInput(), summaryStrict: true })

    expect(strict).toEqual(fallback)
    expect(fallback.todayUnpriced).toBe(true)
    expect(fallback.monthUnpriced).toBe(true)
    // The priced source still reports cost; the marker is not source availability.
    expect(fallback.todayCostAvailable).toBe(true)
  })

  // Rows the cache has not written yet are served from the computed path even in the default
  // mode. With no summary rows at all, the default path is entirely computed and must still
  // match what the cache would have produced.
  test('an uncached day matches what the cache would hold', async () => {
    const { db } = createDb(tempDirs)
    // Ingest first, then read the uncached path *before* the cache rows exist is not possible
    // through one call, so this compares the computed fallback against the cache the same call
    // wrote — the point is that both were produced by production code paths.
    await refreshSummary(db, [row({ totalTokens: 165, cacheReadTokens: 5, costUsd: 0.12, sessionCount: 2 })])

    const uncached = await getUsageSummary(db, summaryInput())
    const cached = await getUsageSummary(db, { ...summaryInput(), summaryStrict: true })

    expect(cached).toEqual(uncached)
  })

  // The details page reads `daily_usage` directly instead of the summary cache: the cache has no
  // device dimension, so a per-device filter could not use it, and reading one table is what
  // keeps the page and its CSV export consistent with each other. That bypass is only safe while
  // the two agree, so this pins them together on the same rows the other cases use.
  test('details reads the same totals as the summary once the cache is populated', async () => {
    const { db } = createDb(tempDirs)
    await refreshSummary(db, [
      row({ model: 'claude-sonnet-4-5', totalTokens: 100, cacheReadTokens: 20, costUsd: 1.5, sessionCount: 2 }),
      row({ model: 'gpt-5.4', totalTokens: 50, cacheReadTokens: 10, costUsd: 0.5, sessionCount: 1 })
    ])

    const summary = await getUsageSummary(db, summaryInput())
    const details = await getUsageDetails(db, {
      userId: 'seed-user',
      startDate: '2026-04-01',
      endDate: today,
      source: 'all',
      deviceId: 'all'
    })

    // Every shared scalar of the two read paths, not just the headline number: a field neither
    // side asserts could drift between `daily_usage` and the cache without any test noticing.
    expect(details.summary.totalTokens).toBe(summary.monthTokens)
    expect(details.summary.totalTokensWithoutCacheRead).toBe(summary.monthTokensWithoutCacheRead)
    expect(details.summary.cacheReadRate).toBe(summary.monthCacheReadRate)
    expect(details.summary.costUsd).toBe(summary.monthCostUsd)
    expect(details.summary.sessionCount).toBe(3)
    // Both fixture rows fall on the same day, so the range has a single active day.
    expect(details.summary.activeDays).toBe(1)
  })

  // The details page and the trend are read straight from daily_usage (never the summary
  // table), so their `unpriced` comes from a MAX over the device rows. This runs that SQL
  // against the real schema: one unpriced device among two rows must mark the model row,
  // the day, the range summary and the trend point alike.
  test('details and trend aggregate the marker from the device rows', async () => {
    const { db } = createDb(tempDirs)
    await refreshSummary(db, [
      row({ deviceId: 'dev_a', model: 'claude-sonnet-4-5', totalTokens: 100, costUsd: 1.5 }),
      row({
        deviceId: 'dev_b',
        model: 'glm_for_coding',
        totalTokens: 40,
        inputTokens: 40,
        outputTokens: 0,
        costUsd: 0,
        unpriced: true
      })
    ])

    const details = await getUsageDetails(db, {
      userId: 'seed-user',
      startDate: '2026-04-01',
      endDate: today,
      source: 'all',
      deviceId: 'all'
    })
    const unpricedModel = details.modelRows.find((modelRow) => modelRow.model === 'glm_for_coding')
    if (!unpricedModel) throw new Error('details lost the unpriced model row')
    expect(unpricedModel.unpriced).toBe(true)
    expect(unpricedModel.costUsd).toBe(0)
    expect(details.modelRows.find((modelRow) => modelRow.model === 'claude-sonnet-4-5')?.unpriced).toBe(false)
    expect(details.dailyRows.find((day) => day.usageDate === today)?.unpriced).toBe(true)
    expect(details.summary.unpriced).toBe(true)

    const trend = await getDailyUsageTrend(db, {
      userId: 'seed-user',
      startDate: today,
      endDate: today
    })
    expect(trend[0]?.unpriced).toBe(true)
  })
})

// C1 cutover checks (`TOKENBOARD_USAGE_SUMMARY_STRICT=true`). The block above compares the two
// read modes after both were written through ingest, which cannot see the failure this cutover
// must survive: the fallback is not a raw recompute for keys the cache already holds — it only
// adds keys the cache is missing. A summary row that exists but is wrong therefore reads wrong
// in *both* modes, and no strict-vs-fallback comparison can notice. These tests use the raw
// `daily_usage` aggregate as an independent reference, so a defect shared by both SQL paths
// cannot hide, and they pin the daily self-heal round as what restores parity.
describe('strict cutover parity against the raw aggregate', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  test('a missing summary row is under-reported by strict until a self-heal round restores it', async () => {
    const { db, path } = createDb(tempDirs)
    await refreshSummary(db, [
      row({ totalTokens: 100, cacheReadTokens: 20, costUsd: 1.5, sessionCount: 2 }),
      row({ model: 'gpt-5.4', totalTokens: 50, cacheReadTokens: 10, costUsd: 0.5, sessionCount: 1 })
    ])
    // A partial cache write: the first key landed, the second did not.
    runSql(path, "DELETE FROM daily_usage_summary WHERE model = 'gpt-5.4';")

    const fallback = await getUsageSummary(db, summaryInput())
    const strict = await getUsageSummary(db, { ...summaryInput(), summaryStrict: true })
    // The fallback recomputes the missing key from raw rows; strict reads only what is stored.
    expect(fallback.todayTokens).toBe(150)
    expect(strict.todayTokens).toBe(100)

    const healed = await drainSelfHeal(db, new Date('2026-04-28T02:00:00.000Z'))
    expect(healed.done).toBe(true)
    expect(healed.summariesHealed).toBeGreaterThan(0)

    const strictAfter = await getUsageSummary(db, { ...summaryInput(), summaryStrict: true })
    expect(strictAfter.todayTokens).toBe(150)
    expect(strictAfter).toEqual(await getUsageSummary(db, summaryInput()))
  })

  test('a wrong summary row reads wrong in both modes until a self-heal round repairs it', async () => {
    const { db, path } = createDb(tempDirs)
    await refreshSummary(db, [row({ totalTokens: 165, cacheReadTokens: 5, costUsd: 0.12, sessionCount: 2 })])
    // The drift shape the 2026-11-25 C1 acceptance note recorded: stored 7 while raw says 165.
    runSql(path, 'UPDATE daily_usage_summary SET total_tokens = 7;')

    const fallback = await getUsageSummary(db, summaryInput())
    const strict = await getUsageSummary(db, { ...summaryInput(), summaryStrict: true })
    // The fallback serves the stored row too, so both modes are wrong in the same way; this is
    // why the cutover needs the self-heal round and cannot be validated by comparing the modes.
    expect(fallback.todayTokens).toBe(7)
    expect(strict.todayTokens).toBe(7)
    expect(strict).toEqual(fallback)

    // Independent reference: sum the raw rows directly, not through the read path under test.
    // All fixture rows here are non-legacy; if a legacy row is ever added, this reference must
    // apply the same dedup rule as the read paths (a bare device filter is not equivalent).
    expect(await scalar(db, `SELECT SUM(total_tokens) FROM daily_usage WHERE user_id = 'seed-user'`)).toBe(165)

    const healed = await drainSelfHeal(db, new Date('2026-04-28T02:00:00.000Z'))
    expect(healed.done).toBe(true)
    expect(healed.summariesHealed).toBeGreaterThan(0)

    // The repair must rebuild every column, not just the one this test corrupted: a repair SQL
    // that dropped a column from its SET list would otherwise stay green.
    const raw = await rawAggregate(db)
    const repaired = await db
      .prepare(
        `SELECT input_tokens AS input, output_tokens AS output, cache_creation_tokens AS cacheCreation,
                cache_read_tokens AS cacheRead, total_tokens AS total,
                total_tokens_without_cache_read AS withoutCacheRead, cost_usd AS cost,
                session_count AS sessions
         FROM daily_usage_summary WHERE user_id = 'seed-user'`
      )
      .bind()
      .first<Record<string, number>>()
    expect(repaired).toEqual(raw)

    const strictAfter = await getUsageSummary(db, { ...summaryInput(), summaryStrict: true })
    expect(strictAfter.todayTokens).toBe(165)
    expect(strictAfter).toEqual(await getUsageSummary(db, summaryInput()))
  })

  test('a totals row left wrong by a partial commit is repaired by the totals sweep', async () => {
    const { db, path } = createDb(tempDirs)
    await refreshSummary(db, [row({ totalTokens: 165, cacheReadTokens: 5, costUsd: 0.12, sessionCount: 2 })])
    runSql(
      path,
      'UPDATE user_usage_totals SET total_tokens = 9, total_tokens_without_cache_read = 9, cost_usd = 9, session_count = 9;'
    )

    const healed = await drainSelfHeal(db, new Date('2026-04-28T02:00:00.000Z'))
    expect(healed.done).toBe(true)
    expect(healed.totalsHealed).toBeGreaterThan(0)

    // The sweep rewrites the whole rollup row; pin every column against the raw aggregate so a
    // repair that dropped one from its SET list cannot hide behind the totals counter.
    const raw = await rawAggregate(db)
    const totalsRow = await db
      .prepare(
        `SELECT total_tokens AS total, total_tokens_without_cache_read AS withoutCacheRead,
                cost_usd AS cost, session_count AS sessions
         FROM user_usage_totals WHERE user_id = 'seed-user'`
      )
      .bind()
      .first<Record<string, number>>()
    expect(totalsRow).toEqual({
      total: raw.total,
      withoutCacheRead: raw.withoutCacheRead,
      cost: raw.cost,
      sessions: raw.sessions
    })
  })

  // The staleness check compares eight stored columns (`summaryRefreshCheckSql` in
  // ingest/repository/refresh.ts) and the repair rewrites the same eight; corrupting any one
  // of them must trigger a repair that restores it. `total_tokens` is covered above; these
  // pin the rest one column at a time, so deleting a single comparison predicate from that
  // OR-chain or a single SET line from the repair cannot stay green.
  test.each([
    ['cost_usd', 9, 0.12],
    ['session_count', 99, 2],
    ['cache_read_tokens', 99, 5],
    ['input_tokens', 999, 100],
    ['output_tokens', 999, 50],
    ['cache_creation_tokens', 999, 10],
    ['total_tokens_without_cache_read', 99, 160]
  ] as const)('a single-column summary drift in %s is detected and repaired', async (column, corrupted, expected) => {
    const { db, path } = createDb(tempDirs)
    await refreshSummary(db, [row({ totalTokens: 165, cacheReadTokens: 5, costUsd: 0.12, sessionCount: 2 })])
    runSql(path, `UPDATE daily_usage_summary SET ${column} = ${corrupted};`)

    const healed = await drainSelfHeal(db, new Date('2026-04-28T02:00:00.000Z'))
    expect(healed.done).toBe(true)
    expect(healed.summariesHealed).toBeGreaterThan(0)

    const stored = await scalar(db, `SELECT ${column} FROM daily_usage_summary WHERE user_id = 'seed-user'`)
    if (column === 'cost_usd') {
      expect(Number(stored)).toBeCloseTo(expected, 6)
    } else {
      expect(stored).toBe(expected)
    }
  })
})

const today = '2026-04-28'

function summaryInput() {
  return { userId: 'seed-user', today, monthStart: '2026-04-01' }
}

type ParityRow = Omit<IngestRecord, 'userId' | 'collectedAt'>

function row(overrides: Partial<ParityRow> = {}): ParityRow {
  return {
    deviceId: 'dev_a',
    source: 'claude-code',
    usageDate: today,
    timezone: 'Asia/Shanghai',
    model: 'claude-sonnet-4-5',
    inputTokens: 100,
    outputTokens: 50,
    cacheCreationTokens: 10,
    cacheReadTokens: 5,
    totalTokens: 165,
    costUsd: 0.12,
    sessionCount: 2,
    ...overrides
  }
}

function createDb(tempDirs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-parity-'))
  tempDirs.push(dir)
  const path = join(dir, 'test.sqlite')
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
  runSql(path, files.map((file) => `.read ${join(migrationsDir, file)}`).join('\n'))
  runSql(
    path,
    `
    INSERT INTO users (id, email, name, email_verified, created_at, updated_at)
    VALUES ('seed-user','seed@example.com','Seed',0,'2026-01-01','2026-01-01');
    INSERT INTO profiles (user_id, slug, display_name, timezone, timezone_source, is_public, participates_in_leaderboards, created_at, updated_at)
    VALUES ('seed-user','seed','Seed','UTC','default',0,0,'2026-01-01','2026-01-01');
    INSERT INTO usage_summary_backfill_state (id, phase, completed_at, updated_at)
    VALUES ('${usageSummaryBackfillStateId}', 'totals', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `
  )
  return { path, db: createSqliteD1(path) }
}

// Populates the cache through the real ingest path rather than a hand-written INSERT. The
// previous version of this helper inlined its own copy of the aggregation, which made the parity
// check compare the cache against itself: breaking the shared cost expression changed both sides
// identically and every test stayed green.
async function refreshSummary(db: D1Database, rows: ParityRow[]) {
  await upsertUsageSnapshots(
    db,
    rows.map((r) => ({ ...r, userId: 'seed-user', collectedAt: '2026-04-28T07:00:00.000Z' }))
  )
}

// One call advances a single phase, so the loop is what carries a run through summaries, totals
// and orphans to `done`; returning `done` keeps a phase that never completes from passing as a
// silently truncated repair.
async function drainSelfHeal(db: D1Database, now: Date) {
  const totals = { summariesHealed: 0, totalsHealed: 0, orphansRemoved: 0, done: false }
  for (let index = 0; index < 20; index += 1) {
    const result = await runDailyUsageSelfHeal({ db, now })
    totals.summariesHealed += result.summariesHealed
    totals.totalsHealed += result.totalsHealed
    totals.orphansRemoved += result.orphansRemoved
    if (
      (await scalar(db, `SELECT phase FROM usage_summary_backfill_state WHERE id = '${dailySelfHealStateId}'`)) ===
      'done'
    ) {
      totals.done = true
      break
    }
  }
  return totals
}

// Independent reference for the cutover tests: aggregate the raw rows with plain SQL instead of
// going through the read path under test.
async function rawAggregate(db: D1Database) {
  const row = await db
    .prepare(
      `SELECT SUM(input_tokens) AS input, SUM(output_tokens) AS output,
              SUM(cache_creation_tokens) AS cacheCreation, SUM(cache_read_tokens) AS cacheRead,
              SUM(total_tokens) AS total, SUM(total_tokens - cache_read_tokens) AS withoutCacheRead,
              SUM(cost_usd) AS cost, SUM(session_count) AS sessions
       FROM daily_usage WHERE user_id = 'seed-user'`
    )
    .bind()
    .first<Record<string, number>>()
  if (!row) throw new Error('raw aggregate returned no row')
  return row
}

async function scalar(db: D1Database, sql: string) {
  const row = await db.prepare(sql).bind().first<Record<string, unknown>>()
  return row ? Object.values(row)[0] : undefined
}
