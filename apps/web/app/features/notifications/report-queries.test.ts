import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { billableCostSql, costUnavailableSourcesSql } from '../../lib/usage-cost'
import { createSqliteD1, runSql } from '../../test/sqlite-d1'
import { getDailyTokenReport } from './report-queries'

describe('notification report queries', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('builds a daily report with one strict summary query', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-report-query-'))
    tempDirs.push(tempDir)
    const dbPath = join(tempDir, 'tokenboard.db')
    createSummarySchema(dbPath)
    const db = createSqliteD1(dbPath)

    await seedSummaryRows(db)

    const report = await getDailyTokenReport({
      db,
      userId: 'user_1',
      displayName: 'Example',
      reportDate: '2026-06-02',
      timezone: 'UTC',
      dashboardUrl: 'https://tokenboard.example/dashboard',
      summaryStrict: true
    })

    expect(report).toMatchObject({
      displayName: 'Example',
      reportDate: '2026-06-02',
      totalTokens: 2350,
      totalTokensWithoutCacheRead: 2060,
      cacheHitRate: 290 / 1940,
      cacheReadRate: 290 / 2350,
      costUsd: 3.15,
      unpriced: false,
      sessionCount: 8,
      sourceSplit: [
        {
          source: 'codex',
          totalTokens: 1450,
          totalTokensWithoutCacheRead: 1250,
          inputTokens: 950,
          cacheReadTokens: 200,
          cacheHitRate: 200 / 1150,
          cacheReadRate: 200 / 1450
        },
        {
          source: 'claude-code',
          totalTokens: 600,
          totalTokensWithoutCacheRead: 550,
          inputTokens: 400,
          cacheReadTokens: 50,
          cacheHitRate: 50 / 450,
          cacheReadRate: 50 / 600
        },
        {
          source: 'antigravity-cli',
          totalTokens: 300,
          totalTokensWithoutCacheRead: 260,
          inputTokens: 300,
          cacheReadTokens: 40,
          cacheHitRate: 40 / 340,
          cacheReadRate: 40 / 300
        }
      ],
      topModels: [
        {
          model: 'gpt-5',
          totalTokens: 1300,
          totalTokensWithoutCacheRead: 1160,
          inputTokens: 1000,
          cacheReadTokens: 140,
          cacheHitRate: 140 / 1140,
          cacheReadRate: 140 / 1300,
          costUsd: 1.25,
          unpriced: false,
          sourceSplit: [{ source: 'antigravity-cli' }, { source: 'codex' }]
        },
        {
          model: 'claude-sonnet-4-5',
          totalTokens: 600,
          totalTokensWithoutCacheRead: 550,
          inputTokens: 400,
          cacheReadTokens: 50,
          cacheHitRate: 50 / 450,
          cacheReadRate: 50 / 600,
          costUsd: 1.25,
          unpriced: false,
          sourceSplit: [{ source: 'claude-code' }]
        },
        {
          model: 'gpt-5-mini',
          totalTokens: 450,
          totalTokensWithoutCacheRead: 350,
          inputTokens: 250,
          cacheReadTokens: 100,
          cacheHitRate: 100 / 350,
          cacheReadRate: 100 / 450,
          costUsd: 0.65,
          unpriced: false,
          sourceSplit: [{ source: 'codex' }]
        }
      ]
    })
  })

  // A day whose models could not all be priced: the report must carry the marker on both
  // the totals (so the page can explain why the cost is a lower bound) and the model row
  // itself (so its $0.00 cannot read as a free model).
  test('marks an unpriced model on the report totals and its model row', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-report-query-unpriced-'))
    tempDirs.push(tempDir)
    const dbPath = join(tempDir, 'tokenboard.db')
    createSummarySchema(dbPath)
    const db = createSqliteD1(dbPath)

    await db
      .prepare(
        `
          INSERT INTO daily_usage_summary (
            user_id, usage_date, source, model, timezone, input_tokens, output_tokens,
            cache_creation_tokens, cache_read_tokens, total_tokens, total_tokens_without_cache_read,
            cost_usd, session_count, unpriced, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      )
      .bind(
        'user_1',
        '2026-06-02',
        'claude-code',
        'glm_for_coding',
        'UTC',
        500,
        100,
        0,
        0,
        600,
        600,
        0,
        1,
        1,
        '2026-06-02T10:00:00.000Z'
      )
      .run()

    const report = await getDailyTokenReport({
      db,
      userId: 'user_1',
      displayName: 'Example',
      reportDate: '2026-06-02',
      timezone: 'UTC',
      dashboardUrl: 'https://tokenboard.example/dashboard',
      summaryStrict: true
    })

    expect(report.unpriced).toBe(true)
    expect(report.costUsd).toBe(0)
    expect(report.topModels).toMatchObject([{ model: 'glm_for_coding', costUsd: 0, unpriced: true }])
  })

  // Which sources cannot report a cost is a repo-wide rule with one builder, `billableCostSql()`;
  // every other reader of `daily_usage`/`daily_usage_summary` goes through it. A second hand-written
  // `CASE` here is the place a newly added cost-unavailable source gets forgotten, and the report
  // would then total that source's self-reported cost as if it were real.
  //
  // The guard is per clause rather than per string: take every billable-cost clause in whatever
  // statements the report builds, and require each to be byte-identical to what the builder renders
  // for the same column pair, over the shared source list. So it does not care how many aggregations
  // a later revision has, nor whether they are table-qualified (the style the rest of the repo uses)
  // — and it rejects a copy that merely agrees in value, whether re-wrapped across lines or carrying
  // its own `IN (...)` list. The money itself stays pinned by the SQLite cases above.
  //
  // What this cannot see is a single-line copy typed out from the builder's own output: that is
  // byte-identical by construction. Provenance is covered next door, in
  // `report-queries.billable-guard.test.ts`, which replaces the builder with a marker and fails if
  // any billable clause still reads like a `CASE`.
  test('matches every billable-cost clause to the shared builder rendering for the same columns', async () => {
    const statements = await capturedReportStatements()
    const clauses = statements.flatMap((sql) => [...sql.matchAll(billableClausePattern)])

    expect(clauses.length).toBeGreaterThanOrEqual(1)
    for (const clause of clauses) {
      const [text, sourceColumn, sourceList, costColumn] = clause
      expect(text).toBe(billableCostSql({ sourceColumn, costColumn }))
      expect(sourceList).toBe(costUnavailableSourcesSql)
    }
  })
})

// `CASE WHEN <column> IN (<list>) THEN 0 ELSE <column> END`, tolerant of line breaks: a copy has to
// be found before it can be rejected, and the one this statement used to carry was spread over four
// lines.
const billableClausePattern =
  /CASE\s+WHEN\s+([A-Za-z_][A-Za-z0-9_.]*)\s+IN\s*\(([^)]*)\)\s+THEN\s+0\s+ELSE\s+([A-Za-z_][A-Za-z0-9_.]*)\s+END/g

// Records the statements instead of running them, so the assertion is about the SQL the report
// builds. A null row is enough: the parse falls back to empty splits and zero totals.
async function capturedReportStatements() {
  const statements: string[] = []
  const db = {
    prepare(sql: string) {
      statements.push(sql)
      return {
        bind() {
          return {
            async first() {
              return null
            }
          }
        }
      }
    }
  } as unknown as D1Database

  await getDailyTokenReport({
    db,
    userId: 'user_1',
    displayName: 'Example',
    reportDate: '2026-06-02',
    timezone: 'UTC',
    dashboardUrl: 'https://tokenboard.example/dashboard',
    summaryStrict: true
  })

  return statements
}

function createSummarySchema(dbPath: string) {
  runSql(
    dbPath,
    `
    CREATE TABLE daily_usage_summary (
      user_id TEXT NOT NULL,
      usage_date TEXT NOT NULL,
      source TEXT NOT NULL,
      model TEXT NOT NULL,
      timezone TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens_without_cache_read INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      session_count INTEGER NOT NULL DEFAULT 0,
      unpriced INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, usage_date, source, model)
    );
  `
  )
}

async function seedSummaryRows(db: D1Database) {
  await db
    .prepare(
      `
        INSERT INTO daily_usage_summary (
          user_id,
          usage_date,
          source,
          model,
          timezone,
          input_tokens,
          output_tokens,
          cache_creation_tokens,
          cache_read_tokens,
          total_tokens,
          total_tokens_without_cache_read,
          cost_usd,
          session_count,
          updated_at
        )
          VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
    )
    .bind(
      'user_1',
      '2026-06-02',
      'codex',
      'gpt-5',
      'UTC',
      700,
      200,
      0,
      100,
      1000,
      900,
      1.25,
      3,
      '2026-06-02T10:00:00.000Z',
      'user_1',
      '2026-06-02',
      'claude-code',
      'claude-sonnet-4-5',
      'UTC',
      400,
      150,
      0,
      50,
      600,
      550,
      1.25,
      2,
      '2026-06-02T10:00:00.000Z',
      'user_1',
      '2026-06-02',
      'codex',
      'gpt-5-mini',
      'UTC',
      250,
      100,
      0,
      100,
      450,
      350,
      0.65,
      2,
      '2026-06-02T10:00:00.000Z',
      'user_1',
      '2026-06-02',
      'antigravity-cli',
      'gpt-5',
      'UTC',
      300,
      0,
      0,
      40,
      300,
      260,
      7.5,
      1,
      '2026-06-02T10:00:00.000Z'
    )
    .run()
}
