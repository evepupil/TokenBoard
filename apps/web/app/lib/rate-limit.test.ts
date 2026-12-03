import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createSqliteD1, runSql } from '../test/sqlite-d1'
import {
  assertRateLimitAvailable,
  clientIpRateLimitSubject,
  enforceRateLimit,
  pruneExpiredRateLimits,
  windowExpiredSql,
  type RateLimitPolicy
} from './rate-limit'

describe('D1 rate limiter', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('blocks requests after the fixed window budget is exhausted', async () => {
    const db = createRateLimitDb(tempDirs)
    const policy: RateLimitPolicy = {
      id: 'ingest',
      maxRequests: 2,
      windowSeconds: 60
    }
    const now = new Date('2026-06-11T00:00:00.000Z')

    await expect(
      enforceRateLimit(db, {
        policy,
        subject: { kind: 'upload-token', value: 'secret-token-hash' },
        now
      })
    ).resolves.toMatchObject({ remaining: 1 })
    await expect(
      enforceRateLimit(db, {
        policy,
        subject: { kind: 'upload-token', value: 'secret-token-hash' },
        now
      })
    ).resolves.toMatchObject({ remaining: 0 })

    await expect(
      enforceRateLimit(db, {
        policy,
        subject: { kind: 'upload-token', value: 'secret-token-hash' },
        now
      })
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      headers: { 'Retry-After': '60' }
    })
  })

  test('checks an exhausted window without updating its stored timestamp', async () => {
    const db = createRateLimitDb(tempDirs)
    const policy: RateLimitPolicy = {
      id: 'read-only-check',
      maxRequests: 1,
      windowSeconds: 60
    }
    const now = new Date('2026-06-11T00:00:00.000Z')

    await enforceRateLimit(db, {
      policy,
      subject: { kind: 'ip', value: 'read-only-check' },
      now
    })
    const before = await db
      .prepare('SELECT count, reset_at AS resetAt, updated_at AS updatedAt FROM api_rate_limits LIMIT 1')
      .bind()
      .first<{ count: number; resetAt: string; updatedAt: string }>()

    await expect(
      assertRateLimitAvailable(db, {
        policy,
        subject: { kind: 'ip', value: 'read-only-check' },
        now
      })
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 })

    const after = await db
      .prepare('SELECT count, reset_at AS resetAt, updated_at AS updatedAt FROM api_rate_limits LIMIT 1')
      .bind()
      .first<{ count: number; resetAt: string; updatedAt: string }>()
    expect(after).toEqual(before)
  })

  // The single-statement limiter keeps rejections read-only through the `WHERE` guard on its
  // upsert: once the window holds `maxRequests`, the update is skipped and RETURNING yields no
  // row, so the counter is not written. The `Retry-After` still has to describe the stored
  // window, which is why the rejected path reads it back once.
  test('rejects past the ceiling without writing to the counter row', async () => {
    const db = createRateLimitDb(tempDirs)
    const policy: RateLimitPolicy = {
      id: 'no-write-reject',
      maxRequests: 1,
      windowSeconds: 60
    }
    const subject = { kind: 'ip' as const, value: 'no-write-reject' }
    await enforceRateLimit(db, { policy, subject, now: new Date('2026-06-11T00:00:00.000Z') })
    const before = await db
      .prepare('SELECT count, reset_at AS resetAt, updated_at AS updatedAt FROM api_rate_limits LIMIT 1')
      .bind()
      .first<{ count: number; resetAt: string; updatedAt: string }>()

    await expect(
      enforceRateLimit(db, { policy, subject, now: new Date('2026-06-11T00:00:30.000Z') })
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      // 30s left in the stored window — not the full window the request *would* have started.
      headers: { 'Retry-After': '30' }
    })

    const after = await db
      .prepare('SELECT count, reset_at AS resetAt, updated_at AS updatedAt FROM api_rate_limits LIMIT 1')
      .bind()
      .first<{ count: number; resetAt: string; updatedAt: string }>()
    expect(after).toEqual(before)
  })

  test('resets the budget after the fixed window expires and does not store raw subjects', async () => {
    const db = createRateLimitDb(tempDirs)
    const policy: RateLimitPolicy = {
      id: 'device-pair',
      maxRequests: 1,
      windowSeconds: 60
    }

    await enforceRateLimit(db, {
      policy,
      subject: { kind: 'ip', value: '203.0.113.10' },
      now: new Date('2026-06-11T00:00:00.000Z')
    })
    const result = await enforceRateLimit(db, {
      policy,
      subject: { kind: 'ip', value: '203.0.113.10' },
      now: new Date('2026-06-11T00:01:00.000Z')
    })
    const row = await db.prepare('SELECT key FROM api_rate_limits LIMIT 1').bind().first<{ key: string }>()

    expect(result.remaining).toBe(0)
    expect(row?.key).toMatch(/^rl:v1:device-pair:ip:/)
    expect(row?.key).not.toContain('203.0.113.10')
  })

  test('prunes expired windows without deleting active windows', async () => {
    const db = createRateLimitDb(tempDirs)
    const policy: RateLimitPolicy = {
      id: 'ingest',
      maxRequests: 2,
      windowSeconds: 60
    }

    await enforceRateLimit(db, {
      policy,
      subject: { kind: 'ip', value: 'expired' },
      now: new Date('2026-06-11T00:00:00.000Z')
    })
    await enforceRateLimit(db, {
      policy,
      subject: { kind: 'ip', value: 'active' },
      now: new Date('2026-06-11T00:02:00.000Z')
    })

    await pruneExpiredRateLimits(db, new Date('2026-06-11T00:01:30.000Z'))

    const rows = await db.prepare('SELECT key FROM api_rate_limits ORDER BY key').bind().all<{ key: string }>()

    expect(rows.results).toHaveLength(1)
    expect(rows.results[0]?.key).toMatch(/^rl:v1:ingest:ip:/)
  })

  test('repairs an invalid stored reset timestamp and resets the window', async () => {
    const db = createRateLimitDb(tempDirs)
    const policy: RateLimitPolicy = {
      id: 'invalid-reset',
      maxRequests: 1,
      windowSeconds: 90
    }
    const now = new Date('2026-06-11T00:00:00.000Z')

    await expect(
      enforceRateLimit(db, {
        policy,
        subject: { kind: 'ip', value: 'invalid-reset' },
        now
      })
    ).resolves.toBeDefined()
    await db
      .prepare('UPDATE api_rate_limits SET reset_at = ? WHERE key LIKE ?')
      .bind('not-a-timestamp', 'rl:v1:invalid-reset:%')
      .run()

    await expect(
      enforceRateLimit(db, {
        policy,
        subject: { kind: 'ip', value: 'invalid-reset' },
        now
      })
    ).resolves.toMatchObject({ remaining: 0, resetAt: '2026-06-11T00:01:30.000Z' })
    const row = await db
      .prepare('SELECT count, reset_at AS resetAt FROM api_rate_limits WHERE key LIKE ?')
      .bind('rl:v1:invalid-reset:%')
      .first<{ count: number; resetAt: string }>()
    expect(row).toEqual({ count: 1, resetAt: '2026-06-11T00:01:30.000Z' })
  })

  // Every stored `reset_at` this module writes is a `toISOString()` string. A damaged row must
  // not behave differently between the SQL guard and the read-only probe, and must not lock the
  // key out until the daily prune, so both sides treat anything else as an expired window and
  // start a fresh one. The inputs cover each way a value can miss: SQLite-only parsing
  // (`2040`), a SQLite-readable date that is not the format (`2040-01-01`), invalid calendar
  // fields (`julianday` NULL), trailing whitespace/garbage that only SQLite tolerates, a
  // space-separated timestamp JavaScript would read in the local zone, future values in a
  // near-miss shape — the case where a looser shape check would let the probe reject a request
  // the SQL guard repairs — hour-24 values SQLite folds into the next day while V8 rejects
  // them (`24:00:01`), or accepts them (`24:00:00`) where both sides must still agree they are
  // outside the shape this module writes, and NUL-bearing values that SQLite's text functions
  // truncate (making the prefix look live) while V8 sees the whole string.
  test.each([
    '2040',
    '2040-01-01',
    '2026-06-11T00:01:00Z',
    '2026-06-11T00:01:00.000Z ',
    '2026-13-45T00:00:00.000Z',
    '2026-06-11T00:00:00.000Z ',
    '2026-06-11T00:00:00.000Zgarbage',
    '2026-06-11 00:00:00',
    '2099-01-01T24:00:00.000Z',
    '2099-01-01T24:00:01.000Z',
    '2099-01-01T00:00:00.000Z\u0000',
    '2099-01-01T00:00:00.000Z\u0000garbage',
    // Day 1–31 in a month that does not have it: both parsers normalize these to a nearby
    // date, so the shape passes and only the canonical round-trip check catches them.
    '2099-02-30T00:00:00.000Z',
    '2099-04-31T00:00:00.000Z',
    '2100-02-29T00:00:00.000Z'
  ])('repairs a damaged reset timestamp %j', async (stored) => {
    const db = createRateLimitDb(tempDirs)
    const policy: RateLimitPolicy = {
      id: 'damaged-reset',
      maxRequests: 1,
      windowSeconds: 60
    }
    const subject = { kind: 'ip' as const, value: 'damaged-reset' }
    const now = new Date('2026-06-11T00:00:00.000Z')

    await enforceRateLimit(db, { policy, subject, now })
    await db
      .prepare('UPDATE api_rate_limits SET reset_at = ?, count = ? WHERE key LIKE ?')
      .bind(stored, 1, 'rl:v1:damaged-reset:%')
      .run()

    await expect(assertRateLimitAvailable(db, { policy, subject, now })).resolves.toBeUndefined()
    await expect(
      enforceRateLimit(db, { policy, subject, now: new Date('2026-06-11T00:00:10.000Z') })
    ).resolves.toMatchObject({ remaining: 0, resetAt: '2026-06-11T00:01:10.000Z' })
  })

  // The mid-range branches of the shape cannot be exercised by rows this module writes at the
  // test's fixed clock (their windows end at 00:01), so they are pinned with stored live
  // windows directly: hour tens and ones on both sides of the split between the two GLOB
  // patterns, both ends of the 20–23 pattern, and the tens/ones digits of minutes and seconds
  // in each pattern. A looser shape — either the regular expression or one of the GLOB
  // patterns drifting — would repair these rows instead of enforcing them and hand out a
  // fresh budget.
  test.each([
    '2026-06-11T10:05:05.999Z',
    '2026-06-11T19:59:59.999Z',
    '2026-06-11T20:00:00.000Z',
    '2026-06-11T22:59:59.999Z',
    '2026-06-11T23:00:00.000Z'
  ])('keeps a live window stored as %s', async (stored) => {
    const db = createRateLimitDb(tempDirs)
    const policy: RateLimitPolicy = {
      id: 'live-window',
      maxRequests: 1,
      windowSeconds: 60
    }
    const subject = { kind: 'ip' as const, value: 'live-window' }
    const now = new Date('2026-06-11T00:00:00.000Z')
    await enforceRateLimit(db, { policy, subject, now })
    await db
      .prepare('UPDATE api_rate_limits SET reset_at = ? WHERE key LIKE ?')
      .bind(stored, 'rl:v1:live-window:%')
      .run()

    await expect(assertRateLimitAvailable(db, { policy, subject, now })).rejects.toMatchObject({
      code: 'RATE_LIMITED'
    })
    await expect(enforceRateLimit(db, { policy, subject, now })).rejects.toMatchObject({
      code: 'RATE_LIMITED'
    })
  })

  // TEXT affinity keeps every value this module writes text, so a BLOB holding the same ISO
  // bytes is damaged. SQLite itself would still GLOB and julianday it as a live window while
  // the probe receives raw bytes and treats the row as damaged — repairing keeps the two
  // consumers in agreement.
  test('repairs a reset timestamp stored with a BLOB storage class', async () => {
    const db = createRateLimitDb(tempDirs)
    const policy: RateLimitPolicy = {
      id: 'blob-reset',
      maxRequests: 1,
      windowSeconds: 60
    }
    const subject = { kind: 'ip' as const, value: 'blob-reset' }
    const now = new Date('2026-06-11T00:00:00.000Z')
    await enforceRateLimit(db, { policy, subject, now })
    await db
      .prepare('UPDATE api_rate_limits SET reset_at = ?, count = ? WHERE key LIKE ?')
      .bind(new TextEncoder().encode('2099-01-01T00:00:00.000Z'), 1, 'rl:v1:blob-reset:%')
      .run()

    await expect(assertRateLimitAvailable(db, { policy, subject, now })).resolves.toBeUndefined()
    await expect(enforceRateLimit(db, { policy, subject, now })).resolves.toMatchObject({
      remaining: 0,
      resetAt: '2026-06-11T00:01:00.000Z'
    })
  })

  test('prunes invalid reset timestamps instead of retaining them forever', async () => {
    const db = createRateLimitDb(tempDirs)
    const policy: RateLimitPolicy = {
      id: 'invalid-prune',
      maxRequests: 1,
      windowSeconds: 60
    }

    await enforceRateLimit(db, {
      policy,
      subject: { kind: 'ip', value: 'invalid-prune' },
      now: new Date('2026-06-11T00:00:00.000Z')
    })
    await db
      .prepare('UPDATE api_rate_limits SET reset_at = ? WHERE key LIKE ?')
      .bind('not-a-timestamp', 'rl:v1:invalid-prune:%')
      .run()

    await pruneExpiredRateLimits(db, new Date('2026-06-11T00:00:00.000Z'))

    const row = await db
      .prepare('SELECT 1 AS present FROM api_rate_limits WHERE key LIKE ?')
      .bind('rl:v1:invalid-prune:%')
      .first<{ present: number }>()
    expect(row).toBeUndefined()
  })

  // D1 caps LIKE/GLOB patterns at 50 bytes ("pattern too complex"), while the node:sqlite
  // engine the tests run on uses the 50000-byte default. A single long pattern would pass
  // every test here and then fail every conflicting rate-limit upsert in production, so the
  // platform limit is asserted against the guard's own SQL. Every GLOB keyword must carry a
  // literal letter-for-letter pattern — a bound (`GLOB ?`), lower-case spelling, or a
  // concatenated pattern would slip past the capture — and the fragment must not build
  // patterns by concatenation at all.
  test('keeps every GLOB pattern in the guard within the D1 byte limit', () => {
    const keywords = [...windowExpiredSql.matchAll(/\bglob\b/gi)].length
    const patterns = [...windowExpiredSql.matchAll(/\bGLOB\s+'([^']*)'/g)].map((match) => match[1] ?? '')
    expect(patterns.length).toBe(keywords)
    expect(patterns.length).toBeGreaterThan(0)
    expect(windowExpiredSql).not.toContain('||')
    for (const pattern of patterns) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50)
    }
  })

  test('uses the expression index when pruning reset timestamps', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-rate-limit-plan-'))
    tempDirs.push(tempDir)
    const dbPath = join(tempDir, 'rate-limit.db')
    applyRateLimitMigrations(dbPath)

    const plan = runSql(
      dbPath,
      `EXPLAIN QUERY PLAN
       DELETE FROM api_rate_limits
       WHERE julianday(reset_at) IS NULL
          OR julianday(reset_at) <= julianday('2026-06-11T00:00:00.000Z');`
    )

    expect(plan).toContain('api_rate_limits_reset_julianday_idx')
  })
})

describe('client IP subject', () => {
  test('uses Cloudflare client IP as the trusted source', () => {
    const headers = new Headers({
      'cf-connecting-ip': '203.0.113.10',
      'x-forwarded-for': '198.51.100.20'
    })

    expect(clientIpRateLimitSubject(headers)).toEqual({ kind: 'ip', value: '203.0.113.10' })
  })

  test('uses an unknown bucket when the trusted Cloudflare header is absent', () => {
    const headers = new Headers({ 'x-forwarded-for': '198.51.100.20' })

    expect(clientIpRateLimitSubject(headers)).toEqual({ kind: 'ip', value: 'unknown' })
  })
})

function createRateLimitDb(tempDirs: string[]) {
  return createSqliteD1(applyRateLimitMigrations(tempDirForRateLimit(tempDirs)))
}

function tempDirForRateLimit(tempDirs: string[]) {
  const tempDir = mkdtempSync(join(tmpdir(), 'tokenboard-rate-limit-'))
  tempDirs.push(tempDir)
  return join(tempDir, 'rate-limit.db')
}

function applyRateLimitMigrations(dbPath: string) {
  for (const migration of [
    '0021_api_rate_limits.sql',
    '0033_rate_limit_reset_julianday_index.sql',
    '0034_drop_api_rate_limits_reset_index.sql'
  ]) {
    runSql(dbPath, readFileSync(`db/migrations/${migration}`, 'utf8'))
  }
  return dbPath
}
