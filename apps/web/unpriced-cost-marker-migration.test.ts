import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, test } from 'vitest'

const migrationsDir = resolve(import.meta.dirname, 'db/migrations')
const markerMigration = '0042_unpriced_cost_marker.sql'
const reportMigration = '0043_report_history_unpriced.sql'

// The unpriced marker is a protocol flag, not a price: a row whose model has no price row
// used to record `cost_usd = 0` and read as a genuinely free model. These two migrations add
// the column that tells the two apart, so their contract is narrow and worth pinning on its
// own: the column exists, existing rows keep their values and read as "priced" (0), and the
// column can be added to a table that already has rows without touching them.
describe('unpriced cost marker migrations', () => {
  test('adds the marker column to the device rows and the summary rows', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-unpriced-marker-'))
    const dbPath = join(tempDir, 'tokenboard.db')

    try {
      applyMigrationsBefore(dbPath, markerMigration)
      insertUsageRow(dbPath)
      insertSummaryRow(dbPath)

      expect(columnNames(dbPath, 'daily_usage')).not.toContain('unpriced')
      expect(columnNames(dbPath, 'daily_usage_summary')).not.toContain('unpriced')

      runSqlite(dbPath, readFileSync(join(migrationsDir, markerMigration), 'utf8'))

      expect(columnNames(dbPath, 'daily_usage')).toContain('unpriced')
      expect(columnNames(dbPath, 'daily_usage_summary')).toContain('unpriced')
      // The existing row keeps its numbers, and the added column takes its default: a
      // historical zero was unknowable, so "priced" (0) is the only honest backfill.
      expect(rowValues(dbPath, 'daily_usage')).toEqual('10:0.5:0')
      expect(rowValues(dbPath, 'daily_usage_summary')).toEqual('10:0.5:0')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }, 30_000)

  test('adds the marker column to the stored daily reports', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-unpriced-marker-'))
    const dbPath = join(tempDir, 'tokenboard.db')

    try {
      applyMigrationsBefore(dbPath, reportMigration)
      expect(columnNames(dbPath, 'daily_report_history')).not.toContain('unpriced')

      runSqlite(dbPath, readFileSync(join(migrationsDir, reportMigration), 'utf8'))

      expect(columnNames(dbPath, 'daily_report_history')).toContain('unpriced')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }, 30_000)
})

function applyMigrationsBefore(dbPath: string, target: string) {
  for (const migration of readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql') && name < target)
    .sort()) {
    runSqlite(dbPath, readFileSync(join(migrationsDir, migration), 'utf8'))
  }
}

function insertUsageRow(dbPath: string) {
  runSqlite(
    dbPath,
    `
      INSERT INTO users (id, email, email_verified, created_at, updated_at)
      VALUES ('seed-user', 'seed@example.com', 0, '2026-01-01', '2026-01-01');
      INSERT INTO daily_usage (
        user_id, device_id, source, usage_date, timezone, model,
        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
        total_tokens, cost_usd, session_count, snapshot_hash, synced_at
      ) VALUES (
        'seed-user', 'device-1', 'claude-code', '2026-12-21', 'UTC', 'model-a',
        10, 0, 0, 0, 10, 0.5, 1, 'hash-a', '2026-12-21T00:00:00.000Z'
      );
    `
  )
}

function insertSummaryRow(dbPath: string) {
  runSqlite(
    dbPath,
    `
      INSERT INTO daily_usage_summary (
        user_id, usage_date, source, model, timezone,
        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
        total_tokens, cost_usd, session_count, updated_at
      ) VALUES (
        'seed-user', '2026-12-21', 'claude-code', 'model-a', 'UTC',
        10, 0, 0, 0, 10, 0.5, 1, '2026-12-21T00:00:00.000Z'
      );
    `
  )
}

function columnNames(dbPath: string, table: string) {
  const db = new DatabaseSync(dbPath)
  try {
    return db
      .prepare(`SELECT name FROM pragma_table_info('${table}') ORDER BY name`)
      .all()
      .map((row) => String((row as { name: string }).name))
  } finally {
    db.close()
  }
}

function rowValues(dbPath: string, table: string) {
  const db = new DatabaseSync(dbPath)
  try {
    const row = db.prepare(`SELECT total_tokens, cost_usd, unpriced FROM ${table}`).get() as {
      total_tokens: number
      cost_usd: number
      unpriced: number
    }
    return `${row.total_tokens}:${row.cost_usd}:${row.unpriced}`
  } finally {
    db.close()
  }
}

function runSqlite(dbPath: string, sql: string) {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}
