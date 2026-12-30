import { describe, expect, test, vi } from 'vitest'
import { getDailyTokenReport } from './report-queries'

// Provenance, not shape.
//
// `report-queries.test.ts` compares every billable-cost clause in the report's SQL to what
// `billableCostSql()` renders for the same column pair. That rejects a copy that was written by hand
// across several lines or with its own source list, but it cannot tell "called the builder" from
// "typed the builder's output by hand": a single-line literal copy of the rendering is byte-identical
// to what the builder emits, so it passes a textual comparison.
//
// So this file swaps the builder for a marker before the module under test loads (`vi.mock` is
// hoisted above the imports), and asks the report what it built. Anything that still looks like a
// billable `CASE` did not come from the builder, because with the builder replaced, the only way such
// text appears in the statement is that someone wrote it there. The recording database never executes
// the SQL, which is what makes a non-SQL marker usable here; the report's actual numbers stay pinned
// against real SQLite in the sibling file, with the real builder.
// Hoisted because `vi.mock` factories run before the module body: a plain `const` here would still be
// in its temporal dead zone when the replacement is installed.
const { MARKER } = vi.hoisted(() => ({ MARKER: 'TOKENBOARD_SHARED_BILLABLE_SENTINEL' }))

vi.mock('../../lib/usage-cost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/usage-cost')>()
  return {
    ...actual,
    billableCostSql: (input?: { sourceColumn?: string; costColumn?: string }) =>
      `${MARKER}(${input?.sourceColumn ?? 'source'},${input?.costColumn ?? 'cost_usd'})`
  }
})

describe('daily report billable clause provenance', () => {
  test('no billable-cost clause in the report bypasses the shared builder', async () => {
    const statements = await capturedReportStatements()

    expect(statements.length).toBeGreaterThanOrEqual(1)
    // The builder really was reached — otherwise the assertions below would be vacuously true.
    expect(statements.some((sql) => sql.includes(MARKER))).toBe(true)

    for (const sql of statements) {
      // Tolerant of line breaks and of a table-qualified column, so it catches a copy in any layout.
      expect(sql).not.toMatch(/CASE\s+WHEN\s+[A-Za-z_][\w.]*\s+IN\s*\([^)]*\)\s+THEN\s+0\s+ELSE\s+\S+\s+END/)
    }
  })
})

// Records the statements the report builds instead of running them. A null row is enough: the parse
// falls back to empty splits and zero totals, and nothing here reads the values.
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
