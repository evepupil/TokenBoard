import type { ClientMetadata } from '../client-metadata'
import { runStatementBatches } from './types'

export async function markIngestSynced(
  db: D1Database,
  input: {
    uploadTokenHash: string
    deviceId: string | null
    installationId?: string | null
    syncedAt: string
    // What the client said about itself on this upload. Absent headers are null and leave
    // the stored value alone; the row keeps what pairing or an earlier upload recorded.
    clientMetadata?: ClientMetadata | null
  }
) {
  const syncedAt = normalizeSyncedAt(input.syncedAt)
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE upload_tokens
       SET last_used_at = ?
       WHERE token_hash = ?
         AND (
           last_used_at IS NULL
           OR julianday(last_used_at) IS NULL
           OR julianday(last_used_at) <= julianday(?)
         )`
      )
      .bind(syncedAt, input.uploadTokenHash, syncedAt)
  ]

  if (input.deviceId) {
    // `devices.platform` starts from the pairing request; refreshing it here keeps the card
    // label aligned with the installation row on a best-effort basis. The two rows carry
    // different guards (`devices.last_synced_at` vs `device_installations.last_seen_at`), so a
    // device with several installations can straddle one upload; the next upload heals it.
    statements.push(
      db
        .prepare(
          `UPDATE devices
         SET last_synced_at = ?, updated_at = ?, platform = COALESCE(?, platform)
         WHERE id = ?
           AND (
             last_synced_at IS NULL
             OR julianday(last_synced_at) IS NULL
             OR julianday(last_synced_at) <= julianday(?)
           )
           AND user_id = (
             SELECT user_id FROM upload_tokens WHERE token_hash = ? LIMIT 1
           )`
        )
        .bind(
          syncedAt,
          syncedAt,
          input.clientMetadata?.platform ?? null,
          input.deviceId,
          syncedAt,
          input.uploadTokenHash
        )
    )
  }

  if (input.installationId) {
    const client = input.clientMetadata ?? null
    // The last_seen guard is not just a stale-write guard for the timestamp: an upload
    // that loses the race also leaves every metadata column as it was, so an out-of-order
    // batch cannot roll the recorded client back to an older version.
    statements.push(
      db
        .prepare(
          `
          UPDATE device_installations
          SET last_seen_at = ?,
              updated_at = ?,
              client_version = COALESCE(?, client_version),
              platform = COALESCE(?, platform),
              arch = COALESCE(?, arch),
              client_type = COALESCE(?, client_type)
          WHERE id = ?
            AND (
              last_seen_at IS NULL
              OR julianday(last_seen_at) IS NULL
              OR julianday(last_seen_at) <= julianday(?)
            )
            AND user_id = (
              SELECT user_id FROM upload_tokens WHERE token_hash = ? LIMIT 1
            )
        `
        )
        .bind(
          syncedAt,
          syncedAt,
          client?.clientVersion ?? null,
          client?.platform ?? null,
          client?.arch ?? null,
          client?.clientType ?? null,
          input.installationId,
          syncedAt,
          input.uploadTokenHash
        )
    )
  }
  await runStatementBatches(db, statements)
}

export function normalizeSyncedAt(value: string) {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) {
    throw new Error('Invalid syncedAt timestamp')
  }
  return new Date(timestamp).toISOString()
}
