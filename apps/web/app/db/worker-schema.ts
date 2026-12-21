// Worker-applied schema steps.
//
// The upstream Workers Builds pipeline publishes Worker code on every master merge but never
// runs `apps/web/scripts/deploy.mjs`, so the wrangler migrations in `db/migrations/` do not
// reach that deployment's D1. A migration that must land through the code-only pipeline is
// registered here as well: the Worker applies its statements idempotently on the first
// request (and on every scheduled tick), and `/api/v1/health` reports whether each step's
// schema is actually present in the live database.
//
// The statements are imported from the same migration files wrangler applies, so the two
// paths cannot drift; `probe` is written per step and answers "is this schema present?" from
// the database itself, never from bookkeeping. A migration the Worker must not apply goes
// into `workerSchemaExemptions` with a reason, and the test fails when a migration is
// neither registered nor exempted — the mechanism is only as good as the next registration.
//
// The Worker writes the columns without a row in wrangler's `d1_migrations` ledger, so on a
// code-only deployment "the column exists but the ledger has no row for this migration" is
// the expected state. Running `wrangler d1 migrations apply` against that same database
// afterwards fails on the duplicate column — SQLite's ADD COLUMN has no IF NOT EXISTS — and
// the command aborts the whole batch, so the migrations after it do not land either. That
// database can therefore never be migrated by wrangler again: it is the price of a
// deployment pipeline that cannot run migrations at all.
import migration0042 from '../../db/migrations/0042_unpriced_cost_marker.sql?raw'
import migration0043 from '../../db/migrations/0043_report_history_unpriced.sql?raw'
import migration0044 from '../../db/migrations/0044_device_installations_client_metadata.sql?raw'

export type WorkerSchemaTarget = {
  /** The table the step adds a column to. */
  table: string
  /** The column the step adds. */
  column: string
}

export type WorkerSchemaStep = {
  /** Matches the migration file's basename, so a pending report names the file to look at. */
  id: string
  /**
   * The columns this step adds. The probe is generated from them, so the question the
   * Worker asks the database and the question the deploy gate mirrors cannot drift apart.
   */
  targets: WorkerSchemaTarget[]
  /** The probe: a single row whose `ok` is truthy when every target column is present. */
  probe: string
  /** DDL from the migration file, applied in order only when the probe says it is missing. */
  statements: string[]
}

/**
 * The newest migration that was applied on every deployment before this mechanism existed.
 * Migrations after it must be registered in `workerSchemaSteps`, because the pipeline that
 * publishes the upstream deployment cannot run wrangler migrations at all.
 */
export const workerSchemaBaseline = '0041_drop_daily_usage_user_date_index.sql'

/**
 * Migrations the Worker deliberately leaves to wrangler, each with the reason. The key is
 * the migration file's basename — the same name the step ids use. An entry here is a
 * decision that shows up in the diff, which is the point: "forgot to register" must not
 * look the same as "decided not to register".
 */
export const workerSchemaExemptions: Record<string, string> = {}

/**
 * Builds the probe for a step's targets: one row whose `ok` is true when every target
 * column exists. The table-valued pragma form is what the deploy gate also exercises on the
 * real D1, because node:sqlite accepts it but only the remote engine decides the deployment.
 */
export function probeSql(targets: WorkerSchemaTarget[]): string {
  const checks = targets.map(
    (target) => `EXISTS (SELECT 1 FROM pragma_table_info('${target.table}') WHERE name = '${target.column}')`
  )
  return `SELECT (${checks.join('\n        AND ')}) AS ok`
}

/**
 * The columns a migration file adds, read from its own `ALTER TABLE … ADD COLUMN`
 * statements. SQLite accepts both the long form (`ADD COLUMN <name>`) and the short one
 * (`ADD <name>`), an identifier may be quoted (as `"name"`, `` `name` `` or `[name]`), carry
 * `$`, or contain non-ASCII letters (SQLite's tokenizer allows any byte >= 0x80), and the
 * table may be written `schema.table`. Comments are stripped and string literals are masked
 * first so DDL text quoted inside either is not counted as a column; the names come back
 * without their quotes, the way `pragma_table_info` reports them.
 */
export function addedColumns(migrationSql: string): { table: string; column: string }[] {
  const identifier = '(?:"(?:[^"]|"")+"|`(?:[^`]|``)+`|\\[[^\\]]+\\]|[A-Za-z0-9_$\\u0080-\\uFFFF]+)'
  const pattern = new RegExp(
    `ALTER\\s+TABLE\\s+(?:(${identifier})\\s*\\.\\s*)?(${identifier})\\s+ADD(?:\\s+COLUMN)?\\s+(${identifier})`,
    'gi'
  )
  return [...maskSqlStringLiterals(stripSqlComments(migrationSql)).matchAll(pattern)].map((match) => ({
    table: qualifyTable(match[1], match[2]),
    column: unquoteIdentifier(match[3])
  }))
}

/**
 * `main` is the schema every D1 migration addresses, so it is dropped from the name the
 * probe asks about. Any other qualifier stays with the name: the probe would otherwise watch
 * the main-schema table of the same name while the migration's own DDL names another schema,
 * and the mismatch must fail the registration gate instead of passing silently.
 */
function qualifyTable(schema: string | undefined, table: string): string {
  const name = unquoteIdentifier(table)
  if (schema === undefined) return name
  const schemaName = unquoteIdentifier(schema)
  return asciiFold(schemaName) === 'main' ? name : `${schemaName}.${name}`
}

/**
 * Folds ASCII letters the way SQLite compares identifiers: `sqlite3_stricmp` maps only A–Z,
 * and a non-ASCII name is compared byte for byte. JS `toLowerCase()` also folds non-ASCII,
 * which would make `CAFÉ` and `café` look equal to the gate while SQLite treats them as
 * different tables (`pragma_table_info('café')` finds nothing for `CAFÉ`).
 */
export function asciiFold(name: string): string {
  return name.replace(/[A-Z]/g, (char) => char.toLowerCase())
}

/**
 * Replaces every string literal with spaces, leaving the rest of the text in place so match
 * offsets stay meaningful. A literal is data: an `ALTER TABLE` sample quoted in a default
 * value or an INSERT is not DDL. Quoted identifiers are copied intact — an apostrophe inside
 * `"it's"` is part of the name, not the start of a literal — so the masking cannot swallow
 * the real statements that follow.
 */
function maskSqlStringLiterals(source: string): string {
  let out = ''
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === '"' || char === '`' || char === '[') {
      const close = char === '[' ? ']' : char
      out += char
      index += 1
      while (index < source.length) {
        out += source[index]
        if (source[index] === close) {
          // `"` and `` ` `` escape themselves by doubling; `[...]` has no escape.
          if (close !== ']' && source[index + 1] === close) {
            out += source[index + 1]
            index += 2
            continue
          }
          break
        }
        index += 1
      }
      continue
    }
    if (char !== "'") {
      out += char
      continue
    }
    out += ' '
    index += 1
    while (index < source.length) {
      if (source[index] === "'") {
        if (source[index + 1] === "'") {
          out += '  '
          index += 2
          continue
        }
        break
      }
      out += ' '
      index += 1
    }
    out += ' '
  }
  return out
}

/** Strips the quoting SQLite allows around an identifier: `"a"`, `` `a` `` or `[a]`. */
function unquoteIdentifier(identifier: string): string {
  if (identifier.startsWith('"') && identifier.endsWith('"')) {
    return identifier.slice(1, -1).replaceAll('""', '"')
  }
  if (identifier.startsWith('`') && identifier.endsWith('`')) {
    return identifier.slice(1, -1).replaceAll('``', '`')
  }
  if (identifier.startsWith('[') && identifier.endsWith(']')) {
    return identifier.slice(1, -1)
  }
  return identifier
}

/** The number a migration file carries, used to order the chain and to place the baseline. */
export function migrationNumber(file: string): number {
  const match = /^(\d+)/.exec(file)
  return match ? Number(match[1]) : -1
}

// The character that closes the region opened by each quoting form SQLite accepts for
// literals and identifiers. `[...]` has no escape; the other three escape their closer by
// doubling it.
const quoteClosers = new Map([
  ["'", "'"],
  ['"', '"'],
  ['`', '`'],
  ['[', ']']
])

export const workerSchemaSteps: WorkerSchemaStep[] = [
  {
    id: '0042_unpriced_cost_marker',
    targets: [
      { table: 'daily_usage', column: 'unpriced' },
      { table: 'daily_usage_summary', column: 'unpriced' }
    ],
    probe: '',
    statements: splitSqlStatements(migration0042)
  },
  {
    id: '0043_report_history_unpriced',
    targets: [{ table: 'daily_report_history', column: 'unpriced' }],
    probe: '',
    statements: splitSqlStatements(migration0043)
  },
  {
    id: '0044_device_installations_client_metadata',
    targets: [
      { table: 'device_installations', column: 'arch' },
      { table: 'device_installations', column: 'client_type' }
    ],
    probe: '',
    statements: splitSqlStatements(migration0044)
  }
].map((step) => ({ ...step, probe: probeSql(step.targets) }))

export type WorkerSchemaStatus = {
  /** `null` when the database could not be asked (no binding, or a probe itself failed). */
  ready: boolean | null
  pending: string[]
}

/**
 * Removes the comments from a SQL file and keeps everything else byte for byte: line
 * comments, block comments, and the text inside string literals or quoted identifiers (a
 * comment marker inside one is data, not a comment). A comment becomes a newline so the
 * statements around it stay on separate lines.
 */
export function stripSqlComments(source: string): string {
  let out = ''
  // The closing character of the region being copied, so a `'` inside `` `it's` `` is part of
  // the name rather than the start of a literal.
  let close: string | null = null
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (close) {
      out += char
      if (char === close) {
        if (close !== ']' && source[index + 1] === close) {
          out += source[index + 1]
          index += 1
        } else {
          close = null
        }
      }
      continue
    }
    const regionClose = quoteClosers.get(char)
    if (regionClose !== undefined) {
      close = regionClose
      out += char
      continue
    }
    if (char === '-' && source[index + 1] === '-') {
      while (index < source.length && source[index] !== '\n') index += 1
      out += '\n'
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      index = (end === -1 ? source.length : end + 2) - 1
      out += '\n'
      continue
    }
    out += char
  }
  return out
}

/**
 * Splits a migration file into executable statements.
 *
 * Comments are dropped first: they are prose about the change, and a trailing comment must
 * not swallow the next statement. The split itself is quote-aware — a default value or a
 * trigger body may contain a semicolon, and cutting a statement in half would leave broken
 * SQL whose failure the apply path swallows (the step would just stay pending).
 */
export function splitSqlStatements(source: string): string[] {
  const statements: string[] = []
  let current = ''
  let close: string | null = null
  let word = ''
  // A trigger body holds statements of its own: the semicolons inside it do not end the
  // migration's statement, and wrangler lets SQLite parse the whole file as one script, so a
  // splitter that cut here would run different SQL than the private deploy did. `BEGIN` only
  // opens a body inside a CREATE TRIGGER, so a transaction's BEGIN stays an ordinary
  // statement; a CASE expression inside the body carries its own END, so the body only closes
  // on an END that no CASE is waiting for.
  let triggerBodyDepth = 0
  let caseDepth = 0
  let createsTrigger = false

  const flushWord = () => {
    if (!word) return
    const upper = word.toUpperCase()
    if (upper === 'TRIGGER' && /\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(current)) {
      createsTrigger = true
    } else if (upper === 'CASE') {
      caseDepth += 1
    } else if (upper === 'BEGIN') {
      if (createsTrigger) triggerBodyDepth += 1
    } else if (upper === 'END') {
      if (caseDepth > 0) caseDepth -= 1
      else if (triggerBodyDepth > 0) triggerBodyDepth -= 1
    }
    word = ''
  }

  const stripped = stripSqlComments(source)
  for (let index = 0; index < stripped.length; index += 1) {
    const char = stripped[index]
    if (close) {
      current += char
      if (char === close) {
        if (close !== ']' && stripped[index + 1] === close) {
          current += stripped[index + 1]
          index += 1
        } else {
          close = null
        }
      }
      continue
    }
    const regionClose = quoteClosers.get(char)
    if (regionClose !== undefined) {
      flushWord()
      close = regionClose
      current += char
      continue
    }
    if (/[A-Za-z0-9_$]/.test(char)) {
      word += char
      current += char
      continue
    }
    flushWord()
    if (char === ';' && triggerBodyDepth === 0) {
      statements.push(current)
      current = ''
      createsTrigger = false
      caseDepth = 0
      continue
    }
    current += char
  }
  flushWord()
  statements.push(current)
  return statements.map((statement) => statement.trim()).filter((statement) => statement.length > 0)
}

type ProbeRow = { ok?: unknown }

async function probeStep(db: D1Database, step: WorkerSchemaStep): Promise<boolean> {
  const row = await db.prepare(step.probe).bind().first<ProbeRow>()
  return Number(row?.ok) === 1
}

/**
 * Reads the live schema for every registered step. A probe that fails is not an answer, so
 * the step stays unknown and the result is `ready: null` — "cannot tell" rather than a
 * guess. Nothing is logged here: the health route is polled, and the apply path (which is
 * the one that needs a diagnostic) logs under its own backoff.
 */
export async function probeWorkerSchema(db: D1Database): Promise<WorkerSchemaStatus> {
  // No binding means no database to ask: "cannot tell" is the honest answer, and it is the
  // same shape the health route reports for a deployment without D1.
  if (!db) return { ready: null, pending: [] }
  const pending: string[] = []
  let unknown = false
  for (const step of workerSchemaSteps) {
    try {
      if (!(await probeStep(db, step))) pending.push(step.id)
    } catch {
      unknown = true
    }
  }
  return { ready: unknown ? null : pending.length === 0, pending }
}

type EnsureState = {
  /** Until when the "every step is present" observation is trusted. */
  readyUntil: number
  lastStatus: WorkerSchemaStatus | null
  /** A failed attempt waits until this moment before trying again. */
  nextAttemptAt: number
  /** How many attempts failed in a row; the backoff grows with it. */
  failureCount: number
}

// The memo is per isolate: once every step is present the request path stops asking the
// database. It expires so a database that was restored, or a column dropped behind the
// Worker's back, is noticed again instead of staying broken for the life of the isolate.
const ensureState: EnsureState = { readyUntil: 0, lastStatus: null, nextAttemptAt: 0, failureCount: 0 }
const readyMemoTtlMs = 15 * 60 * 1000
const initialBackoffMs = 30_000
const maxBackoffMs = 15 * 60 * 1000

/** Test seam: the memo is per isolate, so a test suite that swaps databases must reset it. */
export function resetWorkerSchemaStateForTests() {
  ensureState.readyUntil = 0
  ensureState.lastStatus = null
  ensureState.nextAttemptAt = 0
  ensureState.failureCount = 0
}

/**
 * Applies the registered steps that are missing, then reports the live schema. Never throws:
 * a database that refuses the DDL leaves the affected routes failing exactly as they would
 * without this call, while `/api/v1/health` names the pending step.
 */
export async function ensureWorkerSchema(db: D1Database): Promise<WorkerSchemaStatus> {
  // Nothing to apply to and nothing to ask: a deployment without the D1 binding is not a
  // failure, and it must not spend a probe (or a log line) on every request.
  if (!db) return { ready: null, pending: [] }
  const now = Date.now()
  if (now < ensureState.readyUntil) return { ready: true, pending: [] }
  if (now < ensureState.nextAttemptAt && ensureState.lastStatus) return ensureState.lastStatus
  let status: WorkerSchemaStatus
  try {
    status = await applyMissingSteps(db)
  } catch (error) {
    console.error('worker schema: probe failed', error)
    status = { ready: null, pending: [] }
  }
  // The clock is read after the attempt: a slow apply must not eat into the memo window or
  // the backoff it just earned.
  const finishedAt = Date.now()
  ensureState.lastStatus = status
  if (status.ready === true) {
    ensureState.readyUntil = finishedAt + readyMemoTtlMs
    ensureState.nextAttemptAt = 0
    ensureState.failureCount = 0
  } else {
    ensureState.readyUntil = 0
    ensureState.failureCount += 1
    ensureState.nextAttemptAt = finishedAt + backoffMs(ensureState.failureCount)
  }
  return status
}

/**
 * Each failure waits longer than the one before, so a database that will never accept the
 * DDL does not turn into an endless retry storm across every isolate.
 */
function backoffMs(failureCount: number) {
  return Math.min(initialBackoffMs * 2 ** (failureCount - 1), maxBackoffMs)
}

async function applyMissingSteps(db: D1Database): Promise<WorkerSchemaStatus> {
  const pending: string[] = []
  let unknown = false
  for (const step of workerSchemaSteps) {
    let present: boolean
    try {
      present = await probeStep(db, step)
    } catch (error) {
      // A probe that cannot answer is not an answer: this step stays unknown, and the steps
      // after it still get their chance to be applied.
      unknown = true
      console.error(`worker schema: probing ${step.id} failed`, error)
      continue
    }
    if (present) continue
    for (const statement of step.statements) {
      try {
        await db.prepare(statement).bind().run()
      } catch (error) {
        // Another isolate may have applied the statement between our probe and this run;
        // that is the one idempotent failure. Anything else is worth naming, and the probe
        // below decides the actual state either way.
        if (!isDuplicateColumnError(error)) {
          console.error(`worker schema: applying ${step.id} failed`, error)
        }
      }
    }
    let applied: boolean | null
    try {
      applied = await probeStep(db, step)
    } catch (error) {
      // The apply may well have worked; the probe just cannot say. Reporting the step as
      // missing would be a guess, so it stays unknown and the answer is "cannot tell".
      unknown = true
      applied = null
      console.error(`worker schema: probing ${step.id} failed`, error)
    }
    if (applied === false) {
      pending.push(step.id)
      console.error(`worker schema: step ${step.id} is still pending after apply`)
    }
  }
  return { ready: unknown ? null : pending.length === 0, pending }
}

function isDuplicateColumnError(error: unknown) {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error !== null && 'message' in error
        ? String((error as { message: unknown }).message)
        : String(error)
  return /duplicate column name/i.test(message)
}
