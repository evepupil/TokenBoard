import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { renameAtomic } from './rename-atomic'

// The server's own floor between upload attempts, kept across runs. A rate-limited or
// overloaded server says when it expects to be ready again (`Retry-After`); the upload
// call only sleeps at most five seconds of that in-process, so the rest lives here for
// the scheduled runner to read before it re-collects. Shared with the Go client — same
// file, same shape — and with the skill scripts (`upload-deferral.mjs`), which are the
// only readers.
//
// The file is advisory: the collector never refuses to upload because of it (that would
// let one malformed header stall a machine), it only tells the retry chain when the
// server asked it back. Uploads succeeding clear the entry.
//
// The read-modify-write has no lock of its own: every writer runs under the collector-run
// lock, or two writers could each keep their own snapshot's floor and lose the later one.
export const uploadDeferralFileName = 'upload-deferral.json'

export type UploadDeferralEntry = {
  resumeNotBefore: string
  reason: string
}

export type UploadDeferralFile = {
  version?: number
  sources?: Record<string, UploadDeferralEntry>
}

export async function loadUploadDeferral(stateDir: string): Promise<UploadDeferralFile | null> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(join(stateDir, uploadDeferralFileName), 'utf8'))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const file = parsed as { version?: unknown; sources?: unknown }
  const sources: Record<string, UploadDeferralEntry> = {}
  if (typeof file.sources === 'object' && file.sources !== null && !Array.isArray(file.sources)) {
    for (const [source, entry] of Object.entries(file.sources)) {
      if (typeof entry !== 'object' || entry === null) continue
      const resumeNotBefore = (entry as { resumeNotBefore?: unknown }).resumeNotBefore
      if (typeof resumeNotBefore !== 'string' || !Number.isFinite(Date.parse(resumeNotBefore))) continue
      const reason = (entry as { reason?: unknown }).reason
      sources[source] = {
        resumeNotBefore,
        reason: typeof reason === 'string' ? reason : ''
      }
    }
  }
  if (Object.keys(sources).length === 0 && typeof file.version !== 'number') return null
  return { version: typeof file.version === 'number' ? file.version : 1, sources }
}

export async function recordUploadDeferral(
  stateDir: string,
  source: string,
  options: { retryAfterMs: number; reason: string },
  now = new Date()
): Promise<UploadDeferralEntry> {
  const resumeNotBefore = new Date(now.getTime() + Math.max(0, options.retryAfterMs)).toISOString()
  const previous = await loadUploadDeferral(stateDir)
  const sources = { ...(previous?.sources ?? {}) }
  const previousEntry = sources[source]
  // Two runs can race (a hook and a scheduled pass); the strictest active floor wins, so
  // a later report can only move the instant forward, never pull it back.
  if (previousEntry && Date.parse(previousEntry.resumeNotBefore) >= Date.parse(resumeNotBefore)) {
    return previousEntry
  }
  const entry: UploadDeferralEntry = { resumeNotBefore, reason: options.reason }
  sources[source] = entry
  await writeState(stateDir, { version: 1, sources })
  return entry
}

export async function clearUploadDeferral(stateDir: string, source: string): Promise<void> {
  const previous = await loadUploadDeferral(stateDir)
  if (!previous?.sources?.[source]) return
  const sources = { ...previous.sources }
  delete sources[source]
  if (Object.keys(sources).length === 0) {
    await rm(join(stateDir, uploadDeferralFileName), { force: true })
    return
  }
  await writeState(stateDir, { version: 1, sources })
}

async function writeState(stateDir: string, state: UploadDeferralFile) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const target = join(stateDir, uploadDeferralFileName)
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
  await renameAtomic(tmp, target)
}
