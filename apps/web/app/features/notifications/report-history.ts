import { randomId } from '../../lib/crypto'
import type { Bindings } from '../../lib/db'
import { localIsoDate, toIsoDate } from '../../lib/time'
import type { DailyTokenReport } from './adapters'
import { dailyReportUrl, toDailyReportHistoryItem, type DailyReportHistoryRow } from './report-history-item'

export const defaultDailyReportHistoryDays = 30
export const maxDailyReportHistoryDays = 31

// Abuse valve for the list query, not a derived bound: history rows outlive
// subscription deletion and schedule edits, so an account can accumulate more
// distinct slots per day than the current subscription ceilings allow. 5000
// covers a month of normal use plus generous churn (≈156 rows/day); only an
// account far beyond that loses its oldest in-window rows from the card. The
// same value bounds the display cap by default for the same reason: any smaller
// fixed window (say, the ceilings' rows-per-day) silently hides rows that can
// still be acted on, and rows outlive the ceilings they were derived from.
export const reportHistoryCandidateCap = 5000

export type DailyReportHistoryEnv = Pick<Bindings, 'TOKENBOARD_DAILY_REPORT_HISTORY_DAYS'>
export { dailyReportUrl, type DailyReportHistoryItem, type DailyReportHistoryRow } from './report-history-item'

type DailyReportHistorySaveRow = {
  id: string
  shareRevokedAt?: string | null
  isNew: boolean
}

type DailyReportHistoryShareRow = {
  id: string
  shareRevokedAt?: string | null
}

export function dailyReportHistoryRetentionDays(env: DailyReportHistoryEnv) {
  if (env.TOKENBOARD_DAILY_REPORT_HISTORY_DAYS === undefined) return defaultDailyReportHistoryDays
  const raw = env.TOKENBOARD_DAILY_REPORT_HISTORY_DAYS.trim()
  if (!raw) throw invalidRetentionError()
  if (!/^\d+$/.test(raw)) throw invalidRetentionError()

  const days = Number(raw)
  if (!Number.isSafeInteger(days) || days < 1 || days > maxDailyReportHistoryDays) {
    throw invalidRetentionError()
  }
  return days
}

export async function saveDailyReportHistory(input: {
  db: D1Database
  userId: string
  report: DailyTokenReport
  scheduleSlot: string
  generatedAt: Date
  id?: string
  origin?: string
}) {
  const id = input.id ?? randomId('drr')
  const generatedAt = input.generatedAt.toISOString()

  const row = await insertDailyReportHistory(input, id, generatedAt)
  const saved = row ?? (await updateDailyReportHistory(input, generatedAt))

  if (!saved) {
    throw new Error('Daily report history was not persisted')
  }

  return {
    id: saved.id,
    reportUrl: dailyReportUrl(saved.id, input.origin),
    isNew: saved.isNew,
    shareRevokedAt: saved.shareRevokedAt ?? null
  }
}

export async function prepareDailyReportHistoryShare(input: {
  db: D1Database
  userId: string
  report: DailyTokenReport
  scheduleSlot: string
  generatedAt: Date
  id?: string
  origin?: string
}) {
  const id = input.id ?? randomId('drr')
  const generatedAt = input.generatedAt.toISOString()
  const row = await insertDailyReportHistory(input, id, generatedAt)
  const share = row ?? (await getDailyReportHistoryShare(input))

  if (!share) {
    throw new Error('Daily report history share was not prepared')
  }

  return {
    id: share.id,
    reportUrl: dailyReportUrl(share.id, input.origin),
    isNew: Boolean(row),
    shareRevokedAt: share.shareRevokedAt ?? null
  }
}

async function insertDailyReportHistory(
  input: {
    db: D1Database
    userId: string
    report: DailyTokenReport
    scheduleSlot: string
  },
  id: string,
  generatedAt: string
) {
  const row = await input.db
    .prepare(
      `
        INSERT INTO daily_report_history (
          id,
          user_id,
          report_date,
          schedule_slot,
          display_name,
          timezone,
          dashboard_url,
          total_tokens,
          total_tokens_without_cache_read,
          cache_read_rate,
          cost_usd,
          unpriced,
          session_count,
          source_split,
          top_models,
          share_revoked_at,
          generated_at,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, report_date, schedule_slot) DO NOTHING
        RETURNING
          id,
          share_revoked_at as shareRevokedAt,
          1 as isNew
      `
    )
    .bind(
      id,
      input.userId,
      input.report.reportDate,
      input.scheduleSlot,
      input.report.displayName,
      input.report.timezone,
      input.report.dashboardUrl,
      input.report.totalTokens,
      input.report.totalTokensWithoutCacheRead,
      input.report.cacheReadRate ?? 0,
      input.report.costUsd,
      input.report.unpriced ? 1 : 0,
      input.report.sessionCount,
      JSON.stringify(input.report.sourceSplit),
      JSON.stringify(input.report.topModels),
      null,
      generatedAt,
      generatedAt
    )
    .first<DailyReportHistorySaveRow>()

  return row ? { ...row, isNew: Boolean(row.isNew) } : null
}

async function updateDailyReportHistory(
  input: {
    db: D1Database
    userId: string
    report: DailyTokenReport
    scheduleSlot: string
  },
  generatedAt: string
) {
  const row = await input.db
    .prepare(
      `
        UPDATE daily_report_history
        SET
          display_name = ?,
          timezone = ?,
          dashboard_url = ?,
          total_tokens = ?,
          total_tokens_without_cache_read = ?,
          cache_read_rate = ?,
          cost_usd = ?,
          unpriced = ?,
          session_count = ?,
          source_split = ?,
          top_models = ?,
          generated_at = ?,
          updated_at = ?
        WHERE user_id = ?
          AND report_date = ?
          AND schedule_slot = ?
        RETURNING
          id,
          share_revoked_at as shareRevokedAt,
          0 as isNew
      `
    )
    .bind(
      input.report.displayName,
      input.report.timezone,
      input.report.dashboardUrl,
      input.report.totalTokens,
      input.report.totalTokensWithoutCacheRead,
      input.report.cacheReadRate ?? 0,
      input.report.costUsd,
      input.report.unpriced ? 1 : 0,
      input.report.sessionCount,
      JSON.stringify(input.report.sourceSplit),
      JSON.stringify(input.report.topModels),
      generatedAt,
      generatedAt,
      input.userId,
      input.report.reportDate,
      input.scheduleSlot
    )
    .first<DailyReportHistorySaveRow>()

  return row ? { ...row, isNew: Boolean(row.isNew) } : null
}

async function getDailyReportHistoryShare(input: {
  db: D1Database
  userId: string
  report: DailyTokenReport
  scheduleSlot: string
}) {
  return input.db
    .prepare(
      `
        SELECT
          id,
          share_revoked_at as shareRevokedAt
        FROM daily_report_history
        WHERE user_id = ?
          AND report_date = ?
          AND schedule_slot = ?
        LIMIT 1
      `
    )
    .bind(input.userId, input.report.reportDate, input.scheduleSlot)
    .first<DailyReportHistoryShareRow>()
}

export async function listDailyReportHistory(input: {
  db: D1Database
  userId: string
  limit?: number
  retentionDays?: number
  now?: Date
}) {
  const retentionDays = input.retentionDays ?? defaultDailyReportHistoryDays
  const now = input.now ?? new Date()
  // Display cap defaults to the abuse valve: the card must show every row its
  // owner can still act on, and the SQL candidate list is already bounded by it.
  const limit = input.limit ?? reportHistoryCandidateCap
  // The precise retention decision runs per row in JS (each row's cutoff
  // follows its own timezone), so SQL must not cut a row that filter would
  // keep. Every local "today" lies within one day of the UTC date, so the
  // earliest per-row cutoff is (UTC today - retentionDays); that date bound
  // excludes exactly the rows no timezone can still read. The remaining cap
  // is a pure abuse valve (see reportHistoryCandidateCap).
  const lowerBound = new Date(now.getTime())
  lowerBound.setUTCDate(lowerBound.getUTCDate() - retentionDays)
  const rows = await input.db
    .prepare(
      `
        SELECT
          id,
          display_name as displayName,
          report_date as reportDate,
          schedule_slot as scheduleSlot,
          timezone,
          dashboard_url as dashboardUrl,
          total_tokens as totalTokens,
          total_tokens_without_cache_read as totalTokensWithoutCacheRead,
          cache_read_rate as cacheReadRate,
          cost_usd as costUsd,
          unpriced,
          session_count as sessionCount,
          source_split as sourceSplit,
          top_models as topModels,
          share_revoked_at as shareRevokedAt,
          generated_at as generatedAt,
          updated_at as updatedAt
        FROM daily_report_history
        WHERE user_id = ?
          AND report_date >= ?
        ORDER BY generated_at DESC, schedule_slot DESC
        LIMIT ?
      `
    )
    .bind(input.userId, toIsoDate(lowerBound), reportHistoryCandidateCap)
    .all<DailyReportHistoryRow>()

  // Apply the same per-owner cutoff as the detail read so the card can never
  // link a row the read path rejects; the caller's limit caps display only.
  return (rows.results ?? [])
    .filter((row) => row.reportDate >= ownerRetentionCutoffDate(row, now, retentionDays))
    .slice(0, limit)
    .map(toDailyReportHistoryItem)
}

export async function pruneExpiredDailyReportHistory(input: {
  db: D1Database
  userId: string
  reportDate: string
  retentionDays: number
}) {
  const cutoffDate = retentionCutoffDate(input.reportDate, input.retentionDays)
  await input.db
    .prepare('DELETE FROM daily_report_history WHERE user_id = ? AND report_date < ?')
    .bind(input.userId, cutoffDate)
    .run()
}

/**
 * Sweeps expired report history for every user, independent of delivery.
 *
 * The per-delivery prune only runs when a webhook is enabled and a delivery succeeds, so a user
 * who turns their webhook off (or deletes it) would keep rows past the retention the settings card
 * promises. `referenceDate` is the caller's "today"; callers pass a date no user is ahead of, so a
 * row still inside the window in any timezone is never dropped.
 */
export async function pruneExpiredDailyReportHistoryForAllUsers(input: {
  db: D1Database
  referenceDate: string
  retentionDays: number
}) {
  const cutoffDate = retentionCutoffDate(input.referenceDate, input.retentionDays)
  await input.db.prepare('DELETE FROM daily_report_history WHERE report_date < ?').bind(cutoffDate).run()
}

// A date no user's timezone is ahead of: any local "today" is at least the
// previous UTC day, so pruning/evaluating against it can never drop a row a
// west-of-UTC window still covers.
export function previousUtcIsoDate(now: Date) {
  return new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10)
}

export function retentionCutoffDate(reportDate: string, retentionDays: number) {
  const cutoff = new Date(`${reportDate}T00:00:00.000Z`)
  cutoff.setUTCDate(cutoff.getUTCDate() - retentionDays + 1)
  return toIsoDate(cutoff)
}

/**
 * The stored `report_date` is a date in the row's own timezone, so the read-side
 * retention cutoff must be anchored to the owner-side "today". The sweep keeps the
 * oldest in-window row on purpose; a UTC-anchored read cutoff instead hid that row
 * (and the history card linked it) for a west-of-UTC owner between 00:00Z and their
 * local midnight. Fall back to the UTC date only when the stored timezone cannot be
 * parsed.
 */
export function ownerRetentionCutoffDate(row: { timezone: string }, now: Date, retentionDays: number) {
  try {
    return retentionCutoffDate(localIsoDate(now, row.timezone), retentionDays)
  } catch {
    return retentionCutoffDate(toIsoDate(now), retentionDays)
  }
}

function invalidRetentionError() {
  return new Error(`TOKENBOARD_DAILY_REPORT_HISTORY_DAYS must be an integer from 1 to ${maxDailyReportHistoryDays}`)
}
