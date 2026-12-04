import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  clearUploadDeferral,
  loadUploadDeferral,
  recordUploadDeferral,
  uploadDeferralFileName
} from './upload-deferral'

describe('upload deferral', () => {
  test('records the server floor as an absolute instant and loads it back', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'upload-deferral-'))
    try {
      const now = new Date('2026-11-29T10:00:00.000Z')
      const entry = await recordUploadDeferral(
        stateDir,
        'all',
        { retryAfterMs: 60_000, reason: 'Upload failed with status 429' },
        now
      )
      expect(entry).toEqual({ resumeNotBefore: '2026-11-29T10:01:00.000Z', reason: 'Upload failed with status 429' })
      expect(await loadUploadDeferral(stateDir)).toEqual({
        version: 1,
        sources: { all: { resumeNotBefore: '2026-11-29T10:01:00.000Z', reason: 'Upload failed with status 429' } }
      })
      expect((await stat(join(stateDir, uploadDeferralFileName))).mode & 0o777).toBe(0o600)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  test('keeps the later of two recorded floors for the same source', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'upload-deferral-merge-'))
    try {
      const now = new Date('2026-11-29T10:00:00.000Z')
      await recordUploadDeferral(stateDir, 'all', { retryAfterMs: 120_000, reason: 'first' }, now)
      await recordUploadDeferral(stateDir, 'all', { retryAfterMs: 30_000, reason: 'second' }, now)
      expect((await loadUploadDeferral(stateDir))?.sources?.all).toEqual({
        resumeNotBefore: '2026-11-29T10:02:00.000Z',
        reason: 'first'
      })
      await recordUploadDeferral(stateDir, 'all', { retryAfterMs: 600_000, reason: 'third' }, now)
      expect((await loadUploadDeferral(stateDir))?.sources?.all).toEqual({
        resumeNotBefore: '2026-11-29T10:10:00.000Z',
        reason: 'third'
      })
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  test('clears one source and removes the file once the last entry is gone', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'upload-deferral-clear-'))
    try {
      const now = new Date('2026-11-29T10:00:00.000Z')
      await recordUploadDeferral(stateDir, 'all', { retryAfterMs: 60_000, reason: 'rate limited' }, now)
      await recordUploadDeferral(stateDir, 'codex', { retryAfterMs: 60_000, reason: 'rate limited' }, now)
      await clearUploadDeferral(stateDir, 'all')
      expect(Object.keys((await loadUploadDeferral(stateDir))?.sources ?? {})).toEqual(['codex'])
      await clearUploadDeferral(stateDir, 'codex')
      expect(await loadUploadDeferral(stateDir)).toBeNull()
      await expect(stat(join(stateDir, uploadDeferralFileName))).rejects.toThrow()
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  test('ignores entries without a parseable resumeNotBefore and tolerates a missing file', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'upload-deferral-malformed-'))
    try {
      expect(await loadUploadDeferral(stateDir)).toBeNull()
      await writeFile(
        join(stateDir, uploadDeferralFileName),
        JSON.stringify({
          version: 1,
          sources: {
            all: { resumeNotBefore: 'not-a-date', reason: 'x' },
            codex: { resumeNotBefore: '2026-11-29T10:01:00.000Z' }
          }
        })
      )
      expect(await loadUploadDeferral(stateDir)).toEqual({
        version: 1,
        sources: { codex: { resumeNotBefore: '2026-11-29T10:01:00.000Z', reason: '' } }
      })
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  test('reads the Go client spelling without milliseconds', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'upload-deferral-go-'))
    try {
      await writeFile(
        join(stateDir, uploadDeferralFileName),
        JSON.stringify({ version: 1, sources: { all: { resumeNotBefore: '2026-11-29T10:01:00Z', reason: '' } } })
      )
      expect(await loadUploadDeferral(stateDir)).toEqual({
        version: 1,
        sources: { all: { resumeNotBefore: '2026-11-29T10:01:00Z', reason: '' } }
      })
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  test('writes the shared file shape the Go client and skill scripts read', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'upload-deferral-shape-'))
    try {
      await recordUploadDeferral(
        stateDir,
        'all',
        { retryAfterMs: 60_000, reason: 'Upload failed with status 429' },
        new Date('2026-11-29T10:00:00.000Z')
      )
      const raw = JSON.parse(await readFile(join(stateDir, uploadDeferralFileName), 'utf8'))
      expect(raw).toEqual({
        version: 1,
        sources: { all: { resumeNotBefore: '2026-11-29T10:01:00.000Z', reason: 'Upload failed with status 429' } }
      })
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })
})
