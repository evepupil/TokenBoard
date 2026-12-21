import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { createSqliteD1, runSql } from '../test/sqlite-d1'
import worker from '../server'
import {
  ensureWorkerSchema,
  probeWorkerSchema,
  resetWorkerSchemaStateForTests,
  splitSqlStatements,
  workerSchemaSteps
} from './worker-schema'

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../db/migrations')

// `createSqliteD1` persists to a file; every test gets its own database.
function createDb(tempDirs: string[], options: { withoutUnpricedMigrations?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-worker-schema-'))
  tempDirs.push(dir)
  const path = join(dir, 'tokenboard.db')
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .filter(
      (file) =>
        !options.withoutUnpricedMigrations ||
        (!file.startsWith('0042_unpriced_cost_marker') && !file.startsWith('0043_report_history_unpriced'))
    )
  runSql(path, files.map((file) => `.read ${join(migrationsDir, file)}`).join('\n'))
  runSql(
    path,
    `
    INSERT INTO users (id, email, name, email_verified, created_at, updated_at)
    VALUES ('seed-user','seed@example.com','Seed',0,'2026-01-01','2026-01-01');
    `
  )
  return { path, db: createSqliteD1(path) }
}

function recordingDb(inner: D1Database, statements: string[]): D1Database {
  return {
    prepare(sql: string) {
      statements.push(sql)
      return inner.prepare(sql)
    },
    batch: inner.batch?.bind(inner)
  } as unknown as D1Database
}

function pragmaColumnNames(path: string, table: string) {
  return runSql(path, `SELECT name FROM pragma_table_info('${table}') ORDER BY name;`)
}

describe('worker-managed schema steps', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    resetWorkerSchemaStateForTests()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  // The exact bytes wrangler applies are what the Worker applies: the statements come from
  // the migration files, so a step cannot silently drift from its file.
  test('every step reads its statements from its migration file', () => {
    for (const step of workerSchemaSteps) {
      const file = readFileSync(join(migrationsDir, `${step.id}.sql`), 'utf8')
      expect(step.statements.length).toBeGreaterThan(0)
      for (const statement of step.statements) {
        expect(file.replace(/\s+/g, ' ')).toContain(statement.replace(/\s+/g, ' '))
      }
    }
  })

  test('splitSqlStatements drops comments and keeps each statement', () => {
    expect(splitSqlStatements('-- a comment\nALTER TABLE t ADD COLUMN c INTEGER; -- trailing\n\n')).toEqual([
      'ALTER TABLE t ADD COLUMN c INTEGER'
    ])
  })

  // The probe is what decides whether the DDL runs, so a probe that watches the wrong table
  // or column would either apply the statements forever or skip them when they are needed.
  // Applying a step's own statements must flip its probe from "pending" to "not pending".
  test('each step probe flips to applied once that step own statements are applied', async () => {
    for (const step of workerSchemaSteps) {
      const { path, db } = createDb(tempDirs, { withoutUnpricedMigrations: true })

      await expect(probeWorkerSchema(db)).resolves.toMatchObject({ pending: expect.arrayContaining([step.id]) })

      for (const statement of step.statements) runSql(path, statement)

      await expect(probeWorkerSchema(db)).resolves.toMatchObject({
        pending: expect.not.arrayContaining([step.id])
      })
    }
  })

  // A database migrated only through wrangler up to the last pre-feature migration is the
  // upstream deployment's shape: the probe must name both steps as pending, and the ensure
  // call must add the columns without touching existing rows.
  test('applies the missing columns on a database that stopped before them', async () => {
    const { path, db } = createDb(tempDirs, { withoutUnpricedMigrations: true })
    runSql(
      path,
      `INSERT INTO daily_usage (
        user_id, device_id, source, usage_date, timezone, model,
        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
        total_tokens, cost_usd, session_count, snapshot_hash, synced_at
      ) VALUES (
        'seed-user', 'device-1', 'claude-code', '2026-12-21', 'UTC', 'model-a',
        10, 0, 0, 0, 10, 0.5, 1, 'hash-a', '2026-12-21T00:00:00.000Z'
      );`
    )

    await expect(probeWorkerSchema(db)).resolves.toEqual({
      ready: false,
      pending: ['0042_unpriced_cost_marker', '0043_report_history_unpriced']
    })

    await expect(ensureWorkerSchema(db)).resolves.toEqual({ ready: true, pending: [] })
    expect(pragmaColumnNames(path, 'daily_usage')).toContain('unpriced')
    expect(pragmaColumnNames(path, 'daily_usage_summary')).toContain('unpriced')
    expect(pragmaColumnNames(path, 'daily_report_history')).toContain('unpriced')
    // The existing row survives; the added column takes its default.
    expect(runSql(path, `SELECT total_tokens || ':' || unpriced FROM daily_usage;`).trim()).toBe('10:0')
    await expect(probeWorkerSchema(db)).resolves.toEqual({ ready: true, pending: [] })
  })

  // Once the schema is present, a second call must not attempt any DDL: the probe is the
  // decision, so the Worker is a no-op on every deployment after the first.
  test('does not run the statements when the probe already reports them applied', async () => {
    const { path, db } = createDb(tempDirs)
    resetWorkerSchemaStateForTests()
    const statements: string[] = []
    const recorded = recordingDb(db, statements)

    await expect(ensureWorkerSchema(recorded)).resolves.toEqual({ ready: true, pending: [] })

    expect(statements.some((sql) => /ALTER TABLE/i.test(sql))).toBe(false)
    // The fully migrated database from the migration chain keeps its shape.
    expect(pragmaColumnNames(path, 'daily_usage')).toContain('unpriced')
  })

  // Two isolates can race between the probe and the ALTER. The loser sees "duplicate column
  // name", which must not abort the remaining statements or the step — and must not be logged
  // as an error either, because it is the expected outcome of a race, not a failure.
  test('tolerates a column another writer added between probe and apply', async () => {
    const { path, db } = createDb(tempDirs, { withoutUnpricedMigrations: true })
    // Pretend another isolate already added the first column of the 0042 step.
    runSql(path, `ALTER TABLE daily_usage ADD COLUMN unpriced INTEGER NOT NULL DEFAULT 0;`)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await expect(ensureWorkerSchema(db)).resolves.toEqual({ ready: true, pending: [] })
      expect(pragmaColumnNames(path, 'daily_usage_summary')).toContain('unpriced')
      expect(pragmaColumnNames(path, 'daily_report_history')).toContain('unpriced')
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })

  // A statement that fails for any other reason is a real problem: it is logged so the
  // pending step is visible in the Worker logs, while the routes keep serving.
  test('logs a statement failure that is not a duplicate column', async () => {
    const { db } = createDb(tempDirs, { withoutUnpricedMigrations: true })
    const failingDb = {
      prepare(sql: string) {
        const prepared = db.prepare(sql)
        if (/ALTER TABLE/i.test(sql)) {
          return {
            bind: () => ({
              run: async () => {
                throw new Error('D1_ERROR: no such table: daily_usage')
              }
            })
          } as unknown as ReturnType<D1Database['prepare']>
        }
        return prepared
      },
      batch: db.batch?.bind(db)
    } as unknown as D1Database
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await expect(ensureWorkerSchema(failingDb)).resolves.toEqual({
        ready: false,
        pending: ['0042_unpriced_cost_marker', '0043_report_history_unpriced']
      })
      const messages = consoleError.mock.calls.map((call) => String(call[0]))
      expect(messages.some((message) => /applying 0042_unpriced_cost_marker failed/.test(message))).toBe(true)
    } finally {
      consoleError.mockRestore()
    }
  })

  // A deployment without a D1 binding (a hand-written config, a preview environment) has
  // no schema to check: the call must answer "cannot tell" instead of throwing on every
  // request and filling the logs with a failure that is not one.
  test('answers "cannot tell" without a database binding', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await expect(ensureWorkerSchema(undefined as unknown as D1Database)).resolves.toEqual({
        ready: null,
        pending: []
      })
      await expect(probeWorkerSchema(undefined as unknown as D1Database)).resolves.toEqual({
        ready: null,
        pending: []
      })
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })

  // The wiring matters as much as the runner: the request entrypoint is what applies the
  // step on the upstream deployment that never runs wrangler. Without it the probe would
  // report a pending step forever.
  test('the worker applies the pending step on its first request', async () => {
    const { path, db } = createDb(tempDirs, { withoutUnpricedMigrations: true })
    resetWorkerSchemaStateForTests()

    const response = await worker.fetch(
      new Request('https://tokenboard.example/api/v1/health') as never,
      {
        DB: db,
        ASSETS: { fetch: async () => new Response('asset response') },
        BETTER_AUTH_URL: 'https://tokenboard.example'
      } as never,
      createExecutionContext()
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ schema: { ready: true, pending: [] } })
    expect(pragmaColumnNames(path, 'daily_usage')).toContain('unpriced')
    expect(pragmaColumnNames(path, 'daily_report_history')).toContain('unpriced')
  })
})

function createExecutionContext() {
  const waitUntilPromises: Promise<unknown>[] = []
  return {
    waitUntil(promise: Promise<unknown>) {
      waitUntilPromises.push(promise)
    },
    passThroughOnException() {},
    props: {},
    waitUntilPromises
  } as ExecutionContext & { waitUntilPromises: Promise<unknown>[] }
}
