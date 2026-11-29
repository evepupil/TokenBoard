import { randomBytes } from 'node:crypto'
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The collector-recorded server floor between upload attempts (`Retry-After`), kept across
// runs so the scheduled retry chain does not re-collect on its own fixed cadence while the
// server asked it to wait longer. Shared by both clients: `packages/collector/src/
// upload-deferral.ts` and the Go `internal/upload/deferral.go` write it, this module and
// status.mjs read it.
//
//	{ "version": 1, "sources": { "all": { "resumeNotBefore": "...", "reason": "..." } } }
//
// The file is advisory. A malformed file, a missing file or an unparseable instant is
// treated as "no floor" — the retry chain falls back to its own schedule, which is what it
// did before the file existed.
export const uploadDeferralFileName = 'upload-deferral.json'
// Longest server floor the retry chain will sleep out itself. Past this the chain leaves
// the retry to the next natural trigger instead of holding the scheduled-sync process.
export const maxServerDeferralWaitMs = 5 * 60_000
// Read-side horizon. The collectors cap what they write at one day; a later instant can
// only come from a clock that moved backwards or a hand-edited/corrupt file, and treating
// it as a floor would disable the retry chain's in-chain retries for that long.
export const maxServerDeferralHorizonMs = 24 * 60 * 60 * 1000

// readServerDeferral reports the active floor for a source, or null when there is none.
// The scheduled retry chain runs for one source; a run that failed under `all` records its
// floor under `all`, so that key is consulted as a fallback for a per-source chain (and the
// later of the two wins — the strictest floor is what the server said).
export function readServerDeferral({ stateDir, source, now = Date.now, readFile = defaultReadFile }) {
  const sources = readDeferralSources({ stateDir, readFile })
  if (!sources) return null
  const keys = source === 'all' ? ['all'] : [source, 'all']
  let latest = null
  for (const key of keys) {
    const entry = sources[key]
    if (!entry) continue
    const at = Date.parse(entry.resumeNotBefore)
    if (!Number.isFinite(at) || at <= now()) continue
    if (at - now() > maxServerDeferralHorizonMs) continue
    if (latest === null || at > latest.at) {
      latest = { at, resumeNotBefore: new Date(at).toISOString(), reason: entry.reason }
    }
  }
  if (latest === null) return null
  return {
    resumeNotBefore: latest.resumeNotBefore,
    remainingMs: latest.at - now(),
    reason: latest.reason
  }
}

// clearServerDeferral drops the floor a successful upload has made stale. The collectors
// clear their own entry on success, but the file outlives a client that does not know it —
// an older binary during a mixed-version upgrade, or one restored from a backup — and
// then every natural trigger would keep deferring to an instant no failing upload still
// backs, up to the one-day horizon. A successful attempt proves the server accepts
// uploads again, so the chain clears the entry itself: for a per-source run its own entry,
// and for an `all` run every entry (it touched every source). Returns whether anything
// was removed; a missing or unreadable file is nothing to clear.
export function clearServerDeferral({
  stateDir,
  source,
  readFile = defaultReadFile,
  writeFile = defaultWriteFile,
  rename = defaultRename,
  unlink = defaultUnlink,
  now = Date.now
}) {
  const sources = readDeferralSources({ stateDir, readFile })
  if (!sources) return false
  const remaining = {}
  for (const [key, entry] of Object.entries(sources)) {
    if (source === 'all' || key === source) continue
    remaining[key] = entry
  }
  const target = join(stateDir, uploadDeferralFileName)
  if (Object.keys(remaining).length === 0) {
    try {
      unlink(target)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    return true
  }
  if (Object.keys(remaining).length === Object.keys(sources).length) return false
  // Same temp-and-rename as the other skill state writes: a hook collector may be
  // rewriting the file under the collector-run lock at this instant, and a torn write
  // would read as "no floor" — the safe failure, but avoidable.
  const tempPath = `${target}.tmp-${process.pid}-${now()}-${randomBytes(4).toString('hex')}`
  try {
    writeFile(tempPath, `${JSON.stringify({ version: 1, sources: remaining })}\n`, { flag: 'wx', mode: 0o600 })
    rename(tempPath, target)
  } catch (error) {
    try {
      unlink(tempPath)
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        throw new AggregateError(
          [error, cleanupError],
          `TokenBoard upload deferral could not be cleared: ${error.message}; cleanup failed: ${cleanupError.message}`
        )
      }
    }
    throw error
  }
  return true
}

// listServerDeferrals reports every active floor, keyed by source, for status.mjs. Only
// future instants are reported; an expired entry has nothing left to say.
export function listServerDeferrals({ stateDir, now = Date.now, readFile = defaultReadFile }) {
  const sources = readDeferralSources({ stateDir, readFile })
  if (!sources) return null
  const active = {}
  for (const [source, entry] of Object.entries(sources)) {
    const at = Date.parse(entry.resumeNotBefore)
    if (at <= now() || at - now() > maxServerDeferralHorizonMs) continue
    // No `reason`: it is collector error text, and status output never carries error
    // text (SKILL.md) — the same rule readUploadBackoff follows with lastErrorSummary.
    active[source] = { resumeNotBefore: entry.resumeNotBefore }
  }
  return Object.keys(active).length > 0 ? active : null
}

function readDeferralSources({ stateDir, readFile }) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) return null
  let parsed
  try {
    parsed = JSON.parse(readFile(join(stateDir, uploadDeferralFileName)))
  } catch {
    return null
  }
  if (!isRecord(parsed) || !isRecord(parsed.sources)) return null
  const sources = {}
  for (const [source, entry] of Object.entries(parsed.sources)) {
    if (!isRecord(entry) || typeof entry.resumeNotBefore !== 'string') continue
    if (!Number.isFinite(Date.parse(entry.resumeNotBefore))) continue
    sources[source] = {
      resumeNotBefore: entry.resumeNotBefore,
      reason: typeof entry.reason === 'string' ? entry.reason : ''
    }
  }
  return sources
}

function defaultReadFile(path) {
  return readFileSync(path, 'utf8')
}

function defaultWriteFile(path, value, options) {
  return writeFileSync(path, value, options)
}

function defaultRename(from, to) {
  return renameSync(from, to)
}

function defaultUnlink(path) {
  return unlinkSync(path)
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
