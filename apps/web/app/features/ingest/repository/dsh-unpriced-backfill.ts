import { prepareSummaryRefresh } from './refresh'
import {
  backfillLookahead,
  runStatementBatches,
  summaryKeyId,
  summaryRefreshCheckChunkSize,
  type UsageSummaryKey
} from './types'

export const dshPricingCutoverDate = '2026-12-28'
export const dshUnpricedBackfillStateId = `dsh-unpriced-backfill@${dshPricingCutoverDate}`
// At most two write statements per key (the row-level UPDATE plus a summary refresh when the
// summary row exists): 40 keys stay at or below 80 statements, under d1MaxBatchStatements (100).
// 40 rather than 50 leaves headroom for a page's two chunked summary reads, matching the
// derivation of dailySelfHealOrphanLimit.
export const dshUnpricedBackfillPageLimit = 40
// The candidate-select predicate fragment is exported so server.test.ts's fake D1 can route on
// the same text instead of hand-copying it.
export const dshUsageCandidateSqlFragment = "source = 'deepseek-harness' AND unpriced = 0"
// Exported so tests (including the sql rewrite gate) use this exact statement text.
export const dshUsageMarkUpdateSql = `UPDATE daily_usage SET unpriced = 1
WHERE user_id = ? AND usage_date = ? AND source = ? AND model = ?
  AND unpriced = 0 AND cost_usd = 0`

type DshUnpricedBackfillPhase = 'dsh-usage' | 'dsh-report' | 'done'
// One cursor shape serves both phases. `dsh-usage` fills all four columns with the daily_usage
// logical key; `dsh-report` fills three of them with the report key and leaves `model` null.
type DshUnpricedBackfillCursor = {
  userId: string
  usageDate: string
  source: string
  model: string | null
}
type DshReportKey = {
  userId: string
  reportDate: string
  scheduleSlot: string
}
type DshUnpricedBackfillState = {
  phase: DshUnpricedBackfillPhase
  cursor: DshUnpricedBackfillCursor | null
  completedAt: string | null
}
type DshUnpricedBackfillStateRow = {
  phase?: string | null
  cursorUserId?: string | null
  cursorUsageDate?: string | null
  cursorSource?: string | null
  cursorModel?: string | null
  completedAt?: string | null
}

const readStateSql = `
  SELECT phase, cursor_user_id as cursorUserId, cursor_usage_date as cursorUsageDate,
         cursor_source as cursorSource, cursor_model as cursorModel,
         completed_at as completedAt
  FROM usage_summary_backfill_state
  WHERE id = ?
`

const writeStateSql = `
  INSERT INTO usage_summary_backfill_state (
    id, phase, cursor_user_id, cursor_usage_date, cursor_source, cursor_model, completed_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    phase = excluded.phase,
    cursor_user_id = excluded.cursor_user_id,
    cursor_usage_date = excluded.cursor_usage_date,
    cursor_source = excluded.cursor_source,
    cursor_model = excluded.cursor_model,
    completed_at = excluded.completed_at,
    updated_at = excluded.updated_at
`

const usageCandidatesBaseSql = `
  SELECT DISTINCT user_id as userId, usage_date as usageDate, source, model
  FROM daily_usage
  WHERE ${dshUsageCandidateSqlFragment} AND cost_usd = 0 AND usage_date <= ?
    AND (input_tokens > 0 OR output_tokens > 0 OR cache_creation_tokens > 0
         OR cache_read_tokens > 0 OR total_tokens > 0)
`

const usageCandidatesInitialSql = `
  ${usageCandidatesBaseSql}
  ORDER BY user_id, usage_date, source, model
  LIMIT ?
`

const usageCandidatesCursorSql = `
  ${usageCandidatesBaseSql}
    AND (user_id, usage_date, source, model) > (?, ?, ?, ?)
  ORDER BY user_id, usage_date, source, model
  LIMIT ?
`

// Report cursor column mapping: cursor_user_id <- user_id, cursor_usage_date <- report_date,
// cursor_source <- schedule_slot, cursor_model <- NULL. The three used columns are unique per row
// (daily_report_history_user_date_slot_idx), so no DISTINCT. instr() instead of LIKE keeps the
// predicate below D1's 50-byte LIKE/GLOB pattern limit. Only the top-level source_split is
// matched: the per-model split nested under top_models.sourceSplit is not the report's total.
const reportCandidatesBaseSql = `
  SELECT user_id as userId, report_date as reportDate, schedule_slot as scheduleSlot
  FROM daily_report_history
  WHERE unpriced = 0 AND report_date <= ? AND instr(source_split, 'deepseek-harness') > 0
`

const reportCandidatesInitialSql = `
  ${reportCandidatesBaseSql}
  ORDER BY user_id, report_date, schedule_slot
  LIMIT ?
`

const reportCandidatesCursorSql = `
  ${reportCandidatesBaseSql}
    AND (user_id, report_date, schedule_slot) > (?, ?, ?)
  ORDER BY user_id, report_date, schedule_slot
  LIMIT ?
`

// Deliberately no cost_usd predicate here (unlike the usage update): a report's top-level cost is
// the mixed-source total, so requiring zero would skip exactly the priced-plus-DSH reports this
// phase exists for. Only the marker is written; updated_at and generated_at stay untouched.
const reportMarkUpdateSql = `UPDATE daily_report_history SET unpriced = 1
WHERE user_id = ? AND report_date = ? AND schedule_slot = ? AND unpriced = 0`

export async function runDshUnpricedBackfill(input: {
  db: D1Database
  now: Date
}): Promise<{ dshUsageMarked: number; dshReportsMarked: number }> {
  const startedAt = Date.now()
  const loaded = await readDshUnpricedBackfillState(input.db)
  if (loaded.completedAt !== null || loaded.phase === 'done') {
    console.info('dsh-unpriced-backfill sweep-complete phase=' + loaded.phase)
    return { dshUsageMarked: 0, dshReportsMarked: 0 }
  }
  if (loaded.phase === 'dsh-usage') {
    return runDshUsagePhase(input, loaded, startedAt)
  }
  return runDshReportPhase(input, loaded, startedAt)
}

async function runDshUsagePhase(
  input: { db: D1Database; now: Date },
  loaded: DshUnpricedBackfillState,
  startedAt: number
) {
  const db = input.db
  const cursor = usageCursor(loaded.cursor)
  const rows = await listDshUsageKeys(db, cursor)
  const keys = rows.slice(0, dshUnpricedBackfillPageLimit)
  const hasMore = rows.length > dshUnpricedBackfillPageLimit

  if (keys.length === 0) {
    console.info('dsh-unpriced-backfill no-work phase=dsh-usage')
    await writeDshUnpricedBackfillState(db, { phase: 'dsh-report', cursor: null, completedAt: null }, input.now)
    return { dshUsageMarked: 0, dshReportsMarked: 0 }
  }

  console.info(
    `dsh-unpriced-backfill page-read phase=dsh-usage keys=${keys.length} cursorUsageDate=${cursor?.usageDate ?? 'none'}`
  )

  const summaryUpdatedAt = await readSummaryUpdatedAt(db, keys)
  const statements: D1PreparedStatement[] = []
  const updateIndexes: number[] = []
  for (const key of keys) {
    updateIndexes.push(statements.length)
    statements.push(db.prepare(dshUsageMarkUpdateSql).bind(key.userId, key.usageDate, key.source, key.model))
    const updatedAt = summaryUpdatedAt.get(summaryKeyId(key))
    if (updatedAt !== undefined) {
      statements.push(prepareSummaryRefresh(db, key, updatedAt))
    }
  }

  const results = await runStatementBatches(db, statements)
  const marks = countMarks(results, updateIndexes)

  const lastKey = keys[keys.length - 1]
  const nextState: DshUnpricedBackfillState = hasMore
    ? {
        phase: 'dsh-usage',
        cursor: {
          userId: lastKey.userId,
          usageDate: lastKey.usageDate,
          source: lastKey.source,
          model: lastKey.model
        },
        completedAt: null
      }
    : { phase: 'dsh-report', cursor: null, completedAt: null }
  await writeDshUnpricedBackfillState(db, nextState, input.now)
  await logPageWritten({ db, loaded, phase: 'dsh-usage', marks, startedAt })
  return { dshUsageMarked: marks, dshReportsMarked: 0 }
}

// One bounded page of daily_report_history keys. The phase hands over to `done` on the page that
// runs out, stamping completed_at so every later tick short-circuits with zero writes.
async function runDshReportPhase(
  input: { db: D1Database; now: Date },
  loaded: DshUnpricedBackfillState,
  startedAt: number
) {
  const db = input.db
  const cursor = reportCursor(loaded.cursor)
  const rows = await listDshReportKeys(db, cursor)
  const keys = rows.slice(0, dshUnpricedBackfillPageLimit)
  const hasMore = rows.length > dshUnpricedBackfillPageLimit

  if (keys.length === 0) {
    console.info('dsh-unpriced-backfill no-work phase=dsh-report')
    await writeDshUnpricedBackfillState(
      db,
      { phase: 'done', cursor: null, completedAt: input.now.toISOString() },
      input.now
    )
    return { dshUsageMarked: 0, dshReportsMarked: 0 }
  }

  console.info(
    `dsh-unpriced-backfill page-read phase=dsh-report keys=${keys.length} cursorUsageDate=${cursor?.reportDate ?? 'none'}`
  )

  const statements: D1PreparedStatement[] = []
  const updateIndexes: number[] = []
  for (const key of keys) {
    updateIndexes.push(statements.length)
    statements.push(db.prepare(reportMarkUpdateSql).bind(key.userId, key.reportDate, key.scheduleSlot))
  }

  const results = await runStatementBatches(db, statements)
  const marks = countMarks(results, updateIndexes)

  const lastKey = keys[keys.length - 1]
  const nextState: DshUnpricedBackfillState = hasMore
    ? {
        phase: 'dsh-report',
        cursor: {
          userId: lastKey.userId,
          usageDate: lastKey.reportDate,
          source: lastKey.scheduleSlot,
          model: null
        },
        completedAt: null
      }
    : { phase: 'done', cursor: null, completedAt: input.now.toISOString() }
  await writeDshUnpricedBackfillState(db, nextState, input.now)
  const elapsed = await logPageWritten({ db, loaded, phase: 'dsh-report', marks, startedAt })
  if (!hasMore) {
    console.info(`dsh-unpriced-backfill complete pageMarks=${marks} tickElapsedMs=${elapsed}`)
  }
  return { dshUsageMarked: 0, dshReportsMarked: marks }
}

// Marks counts only the row-level UPDATEs registered while building the page: a page mixes keys
// with and without a summary refresh, so positional assumptions break, and counting the refresh
// would report a write that is not a marker. A missing or non-numeric changes value counts as 1.
function countMarks(results: D1Result<unknown>[], updateIndexes: number[]) {
  let marks = 0
  for (const index of updateIndexes) {
    const changes = results[index]?.meta?.changes
    // Same order of checks as `statementChanged` (repository/types.ts): test for an absent value
    // before coercing it. `Number(null)` is 0, which is finite, so coercing first would read a
    // missing count as "zero rows written" instead of counting it as one mark.
    const raw = changes === undefined || changes === null ? NaN : Number(changes)
    marks += Number.isFinite(raw) ? raw : 1
  }
  return marks
}

// cursorAdvanced is decided after the write by re-reading the state row: it says the row really
// changed (phase handover and cursor clear included), which a swallowed state write reports as
// false. Returns the tick elapsed milliseconds so the caller can reuse it in the next line.
async function logPageWritten(input: {
  db: D1Database
  loaded: DshUnpricedBackfillState
  phase: 'dsh-usage' | 'dsh-report'
  marks: number
  startedAt: number
}) {
  const reread = await readDshUnpricedBackfillState(input.db)
  const cursorAdvanced = !(reread.phase === input.loaded.phase && sameCursorColumns(reread.cursor, input.loaded.cursor))
  const elapsed = Date.now() - input.startedAt
  console.info(
    `dsh-unpriced-backfill page-written phase=${input.phase} marks=${input.marks} cursorAdvanced=${cursorAdvanced} elapsedMs=${elapsed}`
  )
  return elapsed
}

async function readDshUnpricedBackfillState(db: D1Database): Promise<DshUnpricedBackfillState> {
  const row = await db.prepare(readStateSql).bind(dshUnpricedBackfillStateId).first<DshUnpricedBackfillStateRow>()
  if (!row || row.phase === null || row.phase === undefined) {
    return { phase: 'dsh-usage', cursor: null, completedAt: null }
  }
  return {
    phase: dshUnpricedBackfillPhase(row.phase),
    cursor: cursorFromStateRow(row),
    completedAt: row.completedAt ?? null
  }
}

async function writeDshUnpricedBackfillState(db: D1Database, state: DshUnpricedBackfillState, now: Date) {
  await db
    .prepare(writeStateSql)
    .bind(
      dshUnpricedBackfillStateId,
      state.phase,
      state.cursor?.userId ?? null,
      state.cursor?.usageDate ?? null,
      state.cursor?.source ?? null,
      state.cursor?.model ?? null,
      state.completedAt,
      now.toISOString()
    )
    .run()
}

function dshUnpricedBackfillPhase(value: string): DshUnpricedBackfillPhase {
  if (value === 'dsh-usage' || value === 'dsh-report' || value === 'done') return value
  throw new Error(`dsh unpriced backfill: unknown phase ${String(value)}`)
}

function cursorFromStateRow(row: DshUnpricedBackfillStateRow): DshUnpricedBackfillCursor | null {
  const columns = [row.cursorUserId, row.cursorUsageDate, row.cursorSource, row.cursorModel]
  if (columns.every((value) => value === null || value === undefined)) return null
  const [userId, usageDate, source, model] = columns
  if (!userId || !usageDate || !source) {
    throw new Error('dsh unpriced backfill cursor is incomplete')
  }
  return { userId, usageDate, source, model: model ?? null }
}

function usageCursor(cursor: DshUnpricedBackfillCursor | null): UsageSummaryKey | null {
  if (!cursor) return null
  if (cursor.model === null) {
    throw new Error('dsh unpriced backfill cursor is incomplete')
  }
  return {
    userId: cursor.userId,
    usageDate: cursor.usageDate,
    source: cursor.source as UsageSummaryKey['source'],
    model: cursor.model
  }
}

// The report phase fills three cursor columns, so a leftover model value means the row was
// written by another phase or half-updated: refuse rather than skip reports with a wrong bound.
function reportCursor(cursor: DshUnpricedBackfillCursor | null): DshReportKey | null {
  if (!cursor) return null
  if (cursor.model !== null) {
    throw new Error('dsh unpriced backfill cursor is incomplete')
  }
  return { userId: cursor.userId, reportDate: cursor.usageDate, scheduleSlot: cursor.source }
}

function sameCursorColumns(a: DshUnpricedBackfillCursor | null, b: DshUnpricedBackfillCursor | null) {
  const left = a ? [a.userId, a.usageDate, a.source, a.model] : [null, null, null, null]
  const right = b ? [b.userId, b.usageDate, b.source, b.model] : [null, null, null, null]
  return left.every((value, index) => value === right[index])
}

async function listDshUsageKeys(db: D1Database, cursor: UsageSummaryKey | null) {
  const limit = dshUnpricedBackfillPageLimit + backfillLookahead
  const rows = cursor
    ? await db
        .prepare(usageCandidatesCursorSql)
        .bind(dshPricingCutoverDate, cursor.userId, cursor.usageDate, cursor.source, cursor.model, limit)
        .all<UsageSummaryKey>()
    : await db.prepare(usageCandidatesInitialSql).bind(dshPricingCutoverDate, limit).all<UsageSummaryKey>()
  return rows.results ?? []
}

async function listDshReportKeys(db: D1Database, cursor: DshReportKey | null) {
  const limit = dshUnpricedBackfillPageLimit + backfillLookahead
  const rows = cursor
    ? await db
        .prepare(reportCandidatesCursorSql)
        .bind(dshPricingCutoverDate, cursor.userId, cursor.reportDate, cursor.scheduleSlot, limit)
        .all<DshReportKey>()
    : await db.prepare(reportCandidatesInitialSql).bind(dshPricingCutoverDate, limit).all<DshReportKey>()
  return rows.results ?? []
}

async function readSummaryUpdatedAt(db: D1Database, keys: UsageSummaryKey[]) {
  const updatedAtByKey = new Map<string, string>()
  for (let index = 0; index < keys.length; index += summaryRefreshCheckChunkSize) {
    const chunk = keys.slice(index, index + summaryRefreshCheckChunkSize)
    const rows = await db
      .prepare(summaryTimestampSql(chunk.length))
      .bind(...chunk.flatMap((key) => [key.userId, key.usageDate, key.source, key.model]))
      .all<{ userId: string; usageDate: string; source: string; model: string; updatedAt: string }>()
    for (const row of rows.results ?? []) {
      updatedAtByKey.set(
        summaryKeyId({
          userId: row.userId,
          usageDate: row.usageDate,
          source: row.source as UsageSummaryKey['source'],
          model: row.model
        }),
        row.updatedAt
      )
    }
  }
  return updatedAtByKey
}

function summaryTimestampSql(keyCount: number) {
  const predicates = Array.from(
    { length: keyCount },
    () => '(user_id = ? AND usage_date = ? AND source = ? AND model = ?)'
  ).join(' OR ')
  return `
    SELECT user_id as userId, usage_date as usageDate, source, model, updated_at as updatedAt
    FROM daily_usage_summary
    WHERE ${predicates}
  `
}
