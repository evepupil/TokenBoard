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
type DshUnpricedBackfillCursor = {
  userId: string
  usageDate: string
  source: string
  model: string | null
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
  // The report-history lane fills in the dsh-report phase; the usage phase hands over with
  // phase 'dsh-report' and no cursor.
  return { dshUsageMarked: 0, dshReportsMarked: 0 }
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
  let marks = 0
  for (const index of updateIndexes) {
    const raw = Number(results[index]?.meta?.changes)
    marks += Number.isFinite(raw) ? raw : 1
  }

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

  const reread = await readDshUnpricedBackfillState(db)
  const cursorAdvanced = !(reread.phase === loaded.phase && sameCursorColumns(reread.cursor, loaded.cursor))
  const elapsed = Date.now() - startedAt
  console.info(
    `dsh-unpriced-backfill page-written phase=dsh-usage marks=${marks} cursorAdvanced=${cursorAdvanced} elapsedMs=${elapsed}`
  )
  return { dshUsageMarked: marks, dshReportsMarked: 0 }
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
