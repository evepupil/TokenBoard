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
// the database itself, never from bookkeeping. A probe-less migration stays wrangler-only and
// must not be merged into a pipeline that cannot run migrations.
import migration0042 from '../../db/migrations/0042_unpriced_cost_marker.sql?raw'
import migration0043 from '../../db/migrations/0043_report_history_unpriced.sql?raw'

export type WorkerSchemaStep = {
  /** Matches the migration file's basename, so a pending report names the file to look at. */
  id: string
  /** Returns a single row whose `ok` is truthy when the step's schema is present. */
  probe: string
  /** DDL from the migration file, applied in order only when the probe says it is missing. */
  statements: string[]
}

export const workerSchemaSteps: WorkerSchemaStep[] = [
  {
    id: '0042_unpriced_cost_marker',
    probe: `
      SELECT (
        EXISTS (SELECT 1 FROM pragma_table_info('daily_usage') WHERE name = 'unpriced')
        AND EXISTS (SELECT 1 FROM pragma_table_info('daily_usage_summary') WHERE name = 'unpriced')
      ) AS ok
    `,
    statements: splitSqlStatements(migration0042)
  },
  {
    id: '0043_report_history_unpriced',
    probe: `SELECT EXISTS (SELECT 1 FROM pragma_table_info('daily_report_history') WHERE name = 'unpriced') AS ok`,
    statements: splitSqlStatements(migration0043)
  }
]

export type WorkerSchemaStatus = {
  /** `null` when the database could not be asked (no binding, or the probe itself failed). */
  ready: boolean | null
  pending: string[]
}

/**
 * Splits a migration file into executable statements. `--` line comments are dropped: they
 * are prose about the change, and D1 would carry them through fine but the split has to keep
 * a trailing comment from swallowing the next statement.
 */
export function splitSqlStatements(source: string): string[] {
  return source
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0)
}

type ProbeRow = { ok?: unknown }

async function probeStep(db: D1Database, step: WorkerSchemaStep): Promise<boolean> {
  const row = await db.prepare(step.probe).bind().first<ProbeRow>()
  return Number(row?.ok) === 1
}

/** Reads the live schema for every registered step. */
export async function probeWorkerSchema(db: D1Database): Promise<WorkerSchemaStatus> {
  // No binding means no database to ask: "cannot tell" is the honest answer, and it is the
  // same shape the health route reports for a deployment without D1.
  if (!db) return { ready: null, pending: [] }
  const pending: string[] = []
  for (const step of workerSchemaSteps) {
    if (!(await probeStep(db, step))) pending.push(step.id)
  }
  return { ready: pending.length === 0, pending }
}

type EnsureState = {
  ready: boolean
  lastStatus: WorkerSchemaStatus | null
  /** A failed attempt backs off so a broken database is not probed on every request. */
  nextAttemptAt: number
}

// Per-isolate memo: once every step is present the probes are not repeated until a new
// deployment loads this module again (a new step then runs the loop afresh).
const ensureState: EnsureState = { ready: false, lastStatus: null, nextAttemptAt: 0 }
const ensureRetryDelayMs = 30_000

/** Test seam: the memo is per isolate, so a test suite that swaps databases must reset it. */
export function resetWorkerSchemaStateForTests() {
  ensureState.ready = false
  ensureState.lastStatus = null
  ensureState.nextAttemptAt = 0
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
  if (ensureState.ready) return { ready: true, pending: [] }
  const now = Date.now()
  if (ensureState.nextAttemptAt > now && ensureState.lastStatus) return ensureState.lastStatus
  let status: WorkerSchemaStatus
  try {
    status = await applyMissingSteps(db)
  } catch (error) {
    console.error('worker schema: probe failed', error)
    status = { ready: null, pending: workerSchemaSteps.map((step) => step.id) }
  }
  if (status.ready === true) {
    ensureState.ready = true
    ensureState.lastStatus = status
  } else {
    ensureState.lastStatus = status
    ensureState.nextAttemptAt = now + ensureRetryDelayMs
  }
  return status
}

async function applyMissingSteps(db: D1Database): Promise<WorkerSchemaStatus> {
  for (const step of workerSchemaSteps) {
    if (await probeStep(db, step)) continue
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
    if (!(await probeStep(db, step))) {
      console.error(`worker schema: step ${step.id} is still pending after apply`)
    }
  }
  return probeWorkerSchema(db)
}

function isDuplicateColumnError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /duplicate column name/i.test(message)
}
