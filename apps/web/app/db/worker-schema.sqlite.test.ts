import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { createSqliteD1, runSql } from '../test/sqlite-d1'
import worker from '../server'
import {
  addedColumns,
  asciiFold,
  ensureWorkerSchema,
  migrationNumber,
  probeWorkerSchema,
  resetWorkerSchemaStateForTests,
  splitSqlStatements,
  stripSqlComments,
  workerSchemaBaseline,
  workerSchemaExemptions,
  workerSchemaSteps
} from './worker-schema'

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../db/migrations')

// `createSqliteD1` persists to a file; every test gets its own database.
// `withoutWorkerSteps` reproduces a deployment that stopped before any Worker-managed step:
// the files the steps are registered from are skipped, so every probe starts pending. The
// list is derived from workerSchemaSteps, so registering a new step cannot leave it
// pre-applied by accident — the mistake that would make the probe-flip test pass vacuously.
function createDb(tempDirs: string[], options: { withoutWorkerSteps?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-worker-schema-'))
  tempDirs.push(dir)
  const path = join(dir, 'tokenboard.db')
  const stepFiles = new Set(workerSchemaSteps.map((step) => `${step.id}.sql`))
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .filter((file) => !options.withoutWorkerSteps || !stepFiles.has(file))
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

function migrationFiles() {
  return readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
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
      const stripped = stripSqlComments(file).replace(/\s+/g, ' ')
      for (const statement of step.statements) {
        expect(stripped).toContain(statement.replace(/\s+/g, ' '))
      }
    }
  })

  // A migration may explain itself in the middle of a statement. The statement the Worker
  // runs has the comment removed, so the containment check has to compare against the
  // comment-stripped file — otherwise a legitimate migration trips a false alarm.
  test('the containment check survives a comment inside a statement', () => {
    const file = 'ALTER TABLE t /* why */ ADD COLUMN c INTEGER;'
    const stripped = stripSqlComments(file).replace(/\s+/g, ' ')
    for (const statement of splitSqlStatements(file)) {
      expect(stripped).toContain(statement.replace(/\s+/g, ' '))
    }
  })

  test('splitSqlStatements drops comments and keeps each statement', () => {
    expect(splitSqlStatements('-- a comment\nALTER TABLE t ADD COLUMN c INTEGER; -- trailing\n\n')).toEqual([
      'ALTER TABLE t ADD COLUMN c INTEGER'
    ])
  })

  // A default value or a trigger body may contain a semicolon or a `--`. Splitting on the
  // first semicolon would cut the statement in half, and the Worker would run broken SQL
  // whose failure is swallowed — the step would just stay pending forever.
  test('splitSqlStatements keeps semicolons and comment markers inside string literals', () => {
    expect(
      splitSqlStatements("ALTER TABLE t ADD COLUMN c TEXT DEFAULT 'a;b'; INSERT INTO t (c) VALUES ('x--y');")
    ).toEqual(["ALTER TABLE t ADD COLUMN c TEXT DEFAULT 'a;b'", "INSERT INTO t (c) VALUES ('x--y')"])
  })

  // A block comment is prose too, and it may hold a semicolon or a quote. Left in place it
  // splits the file into broken statements whose errors are swallowed.
  test('splitSqlStatements drops block comments', () => {
    expect(splitSqlStatements('/* block; comment */ ALTER TABLE t ADD COLUMN c;')).toEqual([
      'ALTER TABLE t ADD COLUMN c'
    ])
    expect(splitSqlStatements("/* it's a comment */ ALTER TABLE t ADD COLUMN c;")).toEqual([
      'ALTER TABLE t ADD COLUMN c'
    ])
  })

  // A trigger body holds statements of its own: the semicolons inside it do not end the
  // migration's statement, and a CASE expression inside it must not close the body early.
  // SQLite's own tokenizer is what wrangler uses, so a splitter that cuts here would run
  // different SQL than the private deploy did.
  test('splitSqlStatements keeps a trigger body in one statement', () => {
    const sql = `CREATE TRIGGER t AFTER INSERT ON daily_usage BEGIN
  INSERT INTO audit_logs (id) VALUES ('x');
  UPDATE daily_usage SET cost_usd = 0;
END;`
    const statements = splitSqlStatements(sql)
    expect(statements).toHaveLength(1)
    expect(statements[0]).toContain('END')
  })

  test('splitSqlStatements does not let a CASE expression close a trigger body', () => {
    const sql = `CREATE TRIGGER t AFTER INSERT ON daily_usage BEGIN
  UPDATE daily_usage SET cost_usd = CASE WHEN total_tokens > 0 THEN 0 ELSE cost_usd END;
END;`
    expect(splitSqlStatements(sql)).toHaveLength(1)
  })

  test('splitSqlStatements splits a transaction into statements', () => {
    expect(splitSqlStatements('BEGIN; SELECT 1; COMMIT;')).toEqual(['BEGIN', 'SELECT 1', 'COMMIT'])
  })

  // Backtick and bracket identifiers are quotation too: a semicolon or an apostrophe inside
  // one belongs to the name, and a comment after one is still a comment.
  test('splitSqlStatements reads backtick and bracket identifiers as quoted names', () => {
    expect(splitSqlStatements('CREATE TABLE x (`a;b` TEXT, [c;d] TEXT);\n-- ghost\nALTER TABLE t ADD c;')).toEqual([
      'CREATE TABLE x (`a;b` TEXT, [c;d] TEXT)',
      'ALTER TABLE t ADD c'
    ])
    expect(
      splitSqlStatements("CREATE TABLE x (`it's` TEXT);\n-- ALTER TABLE t ADD ghost;\nALTER TABLE t ADD c;")
    ).toEqual(["CREATE TABLE x (`it's` TEXT)", 'ALTER TABLE t ADD c'])
  })

  // A name that starts with a keyword is not the keyword: `end2` is a column, and treating
  // it as an END would close the trigger body early.
  test('splitSqlStatements does not read a name as a keyword', () => {
    const sql = `CREATE TRIGGER t AFTER INSERT ON daily_usage BEGIN
  UPDATE daily_usage SET end2 = 1;
END;`
    expect(splitSqlStatements(sql)).toHaveLength(1)
  })

  // The mechanism is only as good as the next registration: a migration merged into the
  // code-only pipeline without a worker-managed step reproduces the outage this exists to
  // prevent (PR #87), and nothing else in CI would say so.
  test('every migration after the baseline is worker-managed or explicitly exempted', () => {
    const files = migrationFiles()
    // The baseline names a file that has to exist: a typo in the constant would otherwise
    // only move the comparison, not fail it.
    expect(files).toContain(workerSchemaBaseline)
    const baseline = migrationNumber(workerSchemaBaseline)
    expect(baseline).toBeGreaterThanOrEqual(0)
    const registered = new Set(workerSchemaSteps.map((step) => `${step.id}.sql`))

    for (const file of files) {
      if (migrationNumber(file) <= baseline) continue
      expect(
        registered.has(file) || Boolean(workerSchemaExemptions[file]),
        `${file} is neither registered as a worker-managed step nor exempted with a reason`
      ).toBe(true)
    }
  })

  // The chain is ordered by the number each file carries, not by its name. A migration that
  // reuses a number (or renumbers one) would sort next to its neighbour and slip past the
  // baseline comparison above, so the numbers have to be unique and to increase with the
  // file order.
  test('the migration numbers are unique and increase with the file order', () => {
    const numbers = migrationFiles().map(migrationNumber)

    expect(numbers).toEqual([...numbers].sort((left, right) => left - right))
    expect(new Set(numbers).size).toBe(numbers.length)
  })

  // Two ways to register the wrong thing without tripping the gate above: a step for a
  // migration that was applied long before this mechanism existed (the Worker would run
  // old, non-idempotent DDL on every attempt), and an exemption whose "reason" is blank.
  test('a step only exists for a migration after the baseline, and an exemption has a reason', () => {
    const baseline = migrationNumber(workerSchemaBaseline)
    const afterBaseline = new Set(migrationFiles().filter((file) => migrationNumber(file) > baseline))

    for (const step of workerSchemaSteps) {
      expect(
        afterBaseline.has(`${step.id}.sql`),
        `${step.id} is registered as a worker-managed step but its migration is not after the baseline`
      ).toBe(true)
    }

    for (const [file, reason] of Object.entries(workerSchemaExemptions)) {
      expect(reason.trim().length, `${file} is exempted without a reason`).toBeGreaterThan(0)
    }
  })

  // The step declares the columns it adds, and the probe is generated from that
  // declaration. If the declaration and the migration's own DDL disagree, the probe watches
  // the wrong columns: a column the declaration left out is never asked about, so a step
  // whose probe answers "present" would skip its DDL and the column would stay missing on
  // every deployment that cannot run wrangler migrations. That is the same shape of outage
  // this mechanism exists to prevent, so the two lists have to be the same list.
  test('each step declares exactly the columns its migration adds', () => {
    // SQLite resolves table names case-insensitively for ASCII (and `pragma_table_info`
    // follows), so a migration that writes DAILY_USAGE names the same table; column names
    // stay case-sensitive because the probe's `name = ...` match is exact, and non-ASCII
    // letters are not folded at all (SQLite compares them byte for byte). NUL separates the
    // parts so a name containing " ON " cannot be mistaken for the separator.
    const key = (target: { table: string; column: string }) => `${target.column}\u0000${asciiFold(target.table)}`
    for (const step of workerSchemaSteps) {
      const file = readFileSync(join(migrationsDir, `${step.id}.sql`), 'utf8')
      const added = addedColumns(file)

      expect(added.length).toBeGreaterThan(0)
      expect(step.targets.map(key).sort()).toEqual(added.map(key).sort())
    }
  })

  // SQLite's identifier comparison folds A-Z only; a non-ASCII letter is compared byte for
  // byte, so CAFÉ and café are different tables (JS toLowerCase would hide that).
  test('the gate folds table names the way SQLite compares them', () => {
    expect(asciiFold('DAILY_USAGE')).toBe('daily_usage')
    expect(asciiFold('CAFÉ')).not.toBe(asciiFold('café'))
  })

  // SQLite writes the column in either form, and a commented-out example is not a column.
  test('the migration reader accepts both ALTER forms and ignores comments', () => {
    expect(addedColumns('ALTER TABLE t ADD COLUMN c INTEGER;')).toEqual([{ table: 't', column: 'c' }])
    expect(addedColumns('ALTER TABLE t ADD c INTEGER;')).toEqual([{ table: 't', column: 'c' }])
    expect(addedColumns('-- ALTER TABLE t ADD COLUMN ghost INTEGER;\nALTER TABLE t ADD real_x INTEGER;')).toEqual([
      { table: 't', column: 'real_x' }
    ])
    expect(addedColumns('/* ALTER TABLE t ADD COLUMN ghost INTEGER; */')).toEqual([])
    // A quoted identifier is the same name as an unquoted one: SQLite stores it unquoted.
    expect(addedColumns('ALTER TABLE "daily_usage" ADD COLUMN "unpriced" INTEGER;')).toEqual([
      { table: 'daily_usage', column: 'unpriced' }
    ])
    // DDL text inside a string literal is data, not DDL.
    expect(addedColumns("INSERT INTO x VALUES ('ALTER TABLE t ADD COLUMN ghost INTEGER');")).toEqual([])
    // A schema-qualified table is the table it names.
    expect(addedColumns('ALTER TABLE main.t ADD COLUMN c INTEGER;')).toEqual([{ table: 't', column: 'c' }])
    // Only `main` is dropped: another schema stays in the name so the gate fails loudly
    // rather than watching the main-schema table of the same name.
    expect(addedColumns('ALTER TABLE temp.t ADD COLUMN c INTEGER;')).toEqual([{ table: 'temp.t', column: 'c' }])
    // An apostrophe inside a quoted identifier is part of the name, not a literal opener.
    expect(addedColumns(`CREATE TABLE x ("it's" TEXT); ALTER TABLE t ADD COLUMN real_x INTEGER;`)).toEqual([
      { table: 't', column: 'real_x' }
    ])
    // The same holds for the other identifier quoting forms: a commented-out ALTER after
    // them is still a comment.
    expect(
      addedColumns(
        "CREATE TABLE x (`it's` TEXT);\n-- ALTER TABLE t ADD COLUMN ghost INTEGER;\nALTER TABLE t ADD COLUMN real_x INTEGER;"
      )
    ).toEqual([{ table: 't', column: 'real_x' }])
    // SQLite's tokenizer treats any byte >= 0x80 as part of a bare identifier, so a
    // non-ASCII name must not be truncated to its ASCII prefix.
    expect(addedColumns('ALTER TABLE t ADD COLUMN café INTEGER;')).toEqual([{ table: 't', column: 'café' }])
    expect(addedColumns('ALTER TABLE café ADD COLUMN c INTEGER;')).toEqual([{ table: 'café', column: 'c' }])
  })

  // The probe is what decides whether the DDL runs, so a probe that watches the wrong table
  // or column would either apply the statements forever or skip them when they are needed.
  // Applying a step's own statements must flip its probe from "pending" to "not pending".
  test('each step probe flips to applied once that step own statements are applied', async () => {
    for (const step of workerSchemaSteps) {
      const { path, db } = createDb(tempDirs, { withoutWorkerSteps: true })

      await expect(probeWorkerSchema(db)).resolves.toMatchObject({ pending: expect.arrayContaining([step.id]) })

      for (const statement of step.statements) runSql(path, statement)

      await expect(probeWorkerSchema(db)).resolves.toMatchObject({
        pending: expect.not.arrayContaining([step.id])
      })
    }
  })

  // A database migrated only through wrangler up to the last pre-feature migration is the
  // upstream deployment's shape: the probe must name every registered step as pending, and
  // the ensure call must add the columns without touching existing rows.
  test('applies the missing columns on a database that stopped before them', async () => {
    const { path, db } = createDb(tempDirs, { withoutWorkerSteps: true })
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
      pending: [
        '0042_unpriced_cost_marker',
        '0043_report_history_unpriced',
        '0044_device_installations_client_metadata'
      ]
    })

    await expect(ensureWorkerSchema(db)).resolves.toEqual({ ready: true, pending: [] })
    expect(pragmaColumnNames(path, 'daily_usage')).toContain('unpriced')
    expect(pragmaColumnNames(path, 'daily_usage_summary')).toContain('unpriced')
    expect(pragmaColumnNames(path, 'daily_report_history')).toContain('unpriced')
    expect(pragmaColumnNames(path, 'device_installations')).toContain('arch')
    expect(pragmaColumnNames(path, 'device_installations')).toContain('client_type')
    // The existing row survives; the added column takes its default.
    expect(runSql(path, `SELECT total_tokens || ':' || unpriced FROM daily_usage;`).trim()).toBe('10:0')
    await expect(probeWorkerSchema(db)).resolves.toEqual({ ready: true, pending: [] })
  })

  // Once the schema is present, a second call must not attempt any DDL: the probe is the
  // decision, so the Worker is a no-op on every deployment after the first. It must also not
  // ask the database twice for the same answer: one probe per step is the whole cost.
  test('does not run the statements when the probe already reports them applied', async () => {
    const { path, db } = createDb(tempDirs)
    resetWorkerSchemaStateForTests()
    const statements: string[] = []
    const recorded = recordingDb(db, statements)

    await expect(ensureWorkerSchema(recorded)).resolves.toEqual({ ready: true, pending: [] })

    expect(statements.some((sql) => /ALTER TABLE/i.test(sql))).toBe(false)
    expect(statements).toHaveLength(workerSchemaSteps.length)
    // The fully migrated database from the migration chain keeps its shape.
    expect(pragmaColumnNames(path, 'daily_usage')).toContain('unpriced')
  })

  // The Worker remembers "everything is present" so the request path does not ask the
  // database on every call. That memory must not outlive the observation: a database that
  // was restored, or a column that was dropped behind the Worker's back, would otherwise
  // stay broken for the life of the isolate.
  test('re-checks the schema after the memo expires', async () => {
    const { path, db } = createDb(tempDirs, { withoutWorkerSteps: true })
    resetWorkerSchemaStateForTests()
    vi.useFakeTimers({ toFake: ['Date'] })

    try {
      await ensureWorkerSchema(db)
      expect(pragmaColumnNames(path, 'daily_usage')).toContain('unpriced')

      // A repaired or restored database loses the column again.
      runSql(path, 'ALTER TABLE daily_usage DROP COLUMN unpriced;')

      // Inside the memo window the Worker trusts its own observation.
      await ensureWorkerSchema(db)
      expect(pragmaColumnNames(path, 'daily_usage')).not.toContain('unpriced')

      // Past the window it probes again and puts the column back.
      vi.setSystemTime(Date.now() + 16 * 60 * 1000)
      await ensureWorkerSchema(db)
      expect(pragmaColumnNames(path, 'daily_usage')).toContain('unpriced')
    } finally {
      vi.useRealTimers()
    }
  })

  // A database that will never accept the DDL (a table that does not exist, a table the
  // Worker may not write) must not turn into an endless retry storm: every failure waits
  // longer than the one before, so the attempt rate stays bounded no matter how many
  // isolates are running.
  test('backs off further after each failed attempt', async () => {
    const { db } = createDb(tempDirs, { withoutWorkerSteps: true })
    let attempts = 0
    const failingDb = {
      prepare(sql: string) {
        if (/ALTER TABLE/i.test(sql)) {
          attempts += 1
          return {
            bind: () => ({
              run: async () => {
                throw new Error('D1_ERROR: no such table: daily_usage')
              }
            })
          } as unknown as ReturnType<D1Database['prepare']>
        }
        return db.prepare(sql)
      },
      batch: db.batch?.bind(db)
    } as unknown as D1Database
    vi.useFakeTimers({ toFake: ['Date'] })

    try {
      await ensureWorkerSchema(failingDb)
      const first = attempts
      expect(first).toBeGreaterThan(0)

      // The backoff holds: no new attempt right away.
      await ensureWorkerSchema(failingDb)
      expect(attempts).toBe(first)

      // Past the first backoff: another attempt.
      vi.setSystemTime(Date.now() + 31_000)
      await ensureWorkerSchema(failingDb)
      const second = attempts
      expect(second).toBeGreaterThan(first)

      // The second backoff is longer, so 30 more seconds is not enough any more.
      vi.setSystemTime(Date.now() + 31_000)
      await ensureWorkerSchema(failingDb)
      expect(attempts).toBe(second)

      // Past the longer backoff: another attempt.
      vi.setSystemTime(Date.now() + 31_000)
      await ensureWorkerSchema(failingDb)
      expect(attempts).toBeGreaterThan(second)
    } finally {
      vi.useRealTimers()
    }
  })

  // One step's probe failing is not an answer about the other steps: the ones after it
  // still get their chance to be applied, or a single flaky read would hold the whole
  // schema back for a backoff window.
  test('a probe failure on one step does not stop the later steps', async () => {
    const { path, db } = createDb(tempDirs, { withoutWorkerSteps: true })
    const flakyDb = {
      prepare(sql: string) {
        if (/pragma_table_info\('daily_usage'\)/.test(sql)) {
          return {
            bind: () => ({
              first: async () => {
                throw new Error('D1_ERROR: transient read failure')
              }
            })
          } as unknown as ReturnType<D1Database['prepare']>
        }
        return db.prepare(sql)
      },
      batch: db.batch?.bind(db)
    } as unknown as D1Database
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await ensureWorkerSchema(flakyDb)
      // The later step was applied even though the earlier probe could not answer.
      expect(pragmaColumnNames(path, 'daily_report_history')).toContain('unpriced')
      const messages = consoleError.mock.calls.map((call) => String(call[0]))
      expect(messages.some((message) => /probing 0042_unpriced_cost_marker failed/.test(message))).toBe(true)
    } finally {
      consoleError.mockRestore()
    }
  })

  // Two isolates can race between the probe and the ALTER. The loser sees "duplicate column
  // name", which must not abort the remaining statements or the step — and must not be logged
  // as an error either, because it is the expected outcome of a race, not a failure.
  test('tolerates a column another writer added between probe and apply', async () => {
    const { path, db } = createDb(tempDirs, { withoutWorkerSteps: true })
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
    const { db } = createDb(tempDirs, { withoutWorkerSteps: true })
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
        pending: [
          '0042_unpriced_cost_marker',
          '0043_report_history_unpriced',
          '0044_device_installations_client_metadata'
        ]
      })
      const messages = consoleError.mock.calls.map((call) => String(call[0]))
      expect(messages.some((message) => /applying 0042_unpriced_cost_marker failed/.test(message))).toBe(true)
    } finally {
      consoleError.mockRestore()
    }
  })

  // A probe that fails is not an answer about the schema, so the step must not be reported
  // as missing: the two producers of "pending" have to agree on what an unknown probe means.
  test('a failed post-apply probe does not report the step as pending', async () => {
    const { db } = createDb(tempDirs, { withoutWorkerSteps: true })
    let probeCalls = 0
    const flakyDb = {
      prepare(sql: string) {
        if (/pragma_table_info/.test(sql)) {
          probeCalls += 1
          // The first probe of the 0042 step answers; the one after the apply throws.
          if (probeCalls === 2) {
            return {
              bind: () => ({
                first: async () => {
                  throw new Error('D1_ERROR: transient read failure')
                }
              })
            } as unknown as ReturnType<D1Database['prepare']>
          }
        }
        return db.prepare(sql)
      },
      batch: db.batch?.bind(db)
    } as unknown as D1Database
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      const status = await ensureWorkerSchema(flakyDb)
      expect(status.ready).toBeNull()
      expect(status.pending).not.toContain('0042_unpriced_cost_marker')
      const messages = consoleError.mock.calls.map((call) => String(call[0]))
      expect(messages.some((message) => /still pending after apply/.test(message) && message.includes('0042'))).toBe(
        false
      )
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
    const { path, db } = createDb(tempDirs, { withoutWorkerSteps: true })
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
