import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createSqliteD1, runSql } from '../test/sqlite-d1'
import { sha256Hex } from './crypto'
import {
  assertRateLimitAvailable,
  clientIpRateLimitSubject,
  edgeRateLimitedPolicyIds,
  edgeRateLimiter,
  edgeRateLimiterBindings,
  enforceRateLimit,
  enforceRequestRateLimit,
  pruneExpiredRateLimits,
  readRateLimitPolicies,
  windowExpiredSql,
  writeRateLimitPolicies,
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

describe('edge rate limiter', () => {
  const edgeRead: RateLimitPolicy = {
    id: 'public-card-read',
    maxRequests: 120,
    windowSeconds: 60
  }
  const edgeIngestIp: RateLimitPolicy = {
    id: 'ingest-ip',
    maxRequests: 300,
    windowSeconds: 60
  }
  function fakeLimiter(success: boolean) {
    const calls: string[] = []
    return {
      calls,
      limit: async ({ key }: { key: string }) => {
        calls.push(key)
        return { success }
      }
    }
  }

  function unusableDb(): D1Database {
    return {
      prepare: () => {
        throw new Error('the D1 counter must not be touched when a binding answers')
      }
    } as unknown as D1Database
  }

  test('an edge policy is counted by the binding, keyed by the hashed subject', async () => {
    const limiter = fakeLimiter(true)
    const now = new Date('2026-11-29T10:00:00.000Z')
    const result = await enforceRequestRateLimit(
      { DB: unusableDb(), RATE_LIMIT_120: limiter },
      { policy: edgeRead, subject: { kind: 'ip', value: '203.0.113.10' }, now }
    )
    expect(result).toEqual({ limit: 120, remaining: 0, resetAt: '2026-11-29T10:01:00.000Z' })
    // The key must hash the subject value itself: a wrong value would make different clients
    // share — or dodge — one counter.
    const expectedHash = await sha256Hex('203.0.113.10')
    expect(limiter.calls).toEqual([`rl:v1:public-card-read:ip:${expectedHash}`])
  })

  test('the 300-ceiling IP shield rides the 300 binding', async () => {
    const limiter = fakeLimiter(true)
    await enforceRequestRateLimit(
      { DB: unusableDb(), RATE_LIMIT_300: limiter },
      { policy: edgeIngestIp, subject: { kind: 'ip', value: '203.0.113.11' } }
    )
    expect(limiter.calls).toHaveLength(1)
  })

  test('a refusal is a 429 carrying the full window as Retry-After', async () => {
    const now = new Date('2026-11-29T10:00:00.000Z')
    await expect(
      enforceRequestRateLimit(
        { DB: unusableDb(), RATE_LIMIT_120: fakeLimiter(false) },
        { policy: edgeRead, subject: { kind: 'ip', value: '203.0.113.10' }, now }
      )
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      headers: { 'Retry-After': '60' }
    })
  })

  test('a write ceiling keeps the exact D1 count even when bindings are configured', async () => {
    const tempDirs: string[] = []
    try {
      const db = createRateLimitDb(tempDirs)
      const limiter = fakeLimiter(true)
      // The real ingest policy shares its (120, 60) pair with the read ceilings, so a binding
      // for it exists — only the policy id may keep it on the D1 counter. Removing that gate
      // would call the limiter here and skip the row below.
      const env = { DB: db, RATE_LIMIT_120: limiter } as never
      await expect(
        enforceRequestRateLimit(env, {
          policy: writeRateLimitPolicies.ingest,
          subject: { kind: 'upload-token', value: 'hash' }
        })
      ).resolves.toBeDefined()
      expect(limiter.calls).toHaveLength(0)
      const row = await db
        .prepare('SELECT count FROM api_rate_limits WHERE key LIKE ?')
        .bind('rl:v1:ingest:upload-token:%')
        .first<{ count: number }>()
      expect(Number(row?.count)).toBe(1)
    } finally {
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an edge policy without a binding falls back to the exact D1 counter, not to uncapped', async () => {
    const tempDirs: string[] = []
    try {
      const db = createRateLimitDb(tempDirs)
      const result = await enforceRequestRateLimit(
        { DB: db },
        { policy: edgeRead, subject: { kind: 'ip', value: '203.0.113.12' } }
      )
      expect(result.limit).toBe(120)
      // The fallback must really count: the row exists with one charge, which a
      // return-the-result-without-enforcing implementation would not produce.
      const row = await db
        .prepare('SELECT count FROM api_rate_limits WHERE key LIKE ?')
        .bind('rl:v1:public-card-read:ip:%')
        .first<{ count: number }>()
      expect(Number(row?.count)).toBe(1)
    } finally {
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a binding that throws fails the request instead of silently returning to D1', async () => {
    // Falling back on an error would hide a broken deployment behind pre-migration costs;
    // the failure has to be loud.
    await expect(
      enforceRequestRateLimit(
        {
          DB: unusableDb(),
          RATE_LIMIT_120: {
            limit: async () => {
              throw new Error('binding exploded')
            }
          }
        },
        { policy: edgeRead, subject: { kind: 'ip', value: '203.0.113.10' } }
      )
    ).rejects.toThrow('binding exploded')
  })

  test('the binding map, the policy list and the wrangler configs stay in step', () => {
    // Derive the expectation from the exported map instead of restating it: every edge policy
    // must resolve to the binding its (limit, window) pair names, and no non-edge policy may.
    const env = Object.fromEntries(
      [...new Set(Object.values(edgeRateLimiterBindings))].map((name) => [name, fakeLimiter(true)])
    ) as never
    const allPolicies = [...Object.values(writeRateLimitPolicies), ...Object.values(readRateLimitPolicies)]
    for (const policy of allPolicies) {
      const mapping = edgeRateLimiterBindings[`${policy.maxRequests}/${policy.windowSeconds}`]
      if (edgeRateLimitedPolicyIds.has(policy.id)) {
        expect(mapping).toBeDefined()
        expect(edgeRateLimiter(env, policy)).toBeDefined()
      } else {
        expect(edgeRateLimiter(env, policy)).toBeUndefined()
      }
    }
    // Pin the membership itself: the loop above derives its expectation from this very set, so
    // without a literal, removing an id (or adding a write policy) would keep every assertion
    // green while the policy silently changed backend. A change here is a decision, not a drift.
    expect([...edgeRateLimitedPolicyIds].sort()).toEqual(
      [
        'health-read',
        'ingest-check-ip',
        'ingest-ip',
        'model-pricing-read',
        'public-card-read',
        'public-leaderboard-read',
        'public-model-pricing-read',
        'public-report-read'
      ].sort()
    )
    // The binding name must not be a catch-all: a policy whose ceiling has no declared
    // binding falls back rather than borrowing another ceiling's binding.
    expect(edgeRateLimiter(env, { id: 'public-card-read', maxRequests: 77, windowSeconds: 60 })).toBeUndefined()

    const expectedBindings = new Map<string, { limit: number; period: number }>()
    for (const [pair, name] of Object.entries(edgeRateLimiterBindings)) {
      const [limit, period] = pair.split('/').map(Number)
      expect(expectedBindings.has(name)).toBe(false)
      expectedBindings.set(name, { limit, period })
    }
    for (const file of [
      '../../wrangler.jsonc',
      '../../wrangler.production.example.jsonc',
      '../../wrangler.production.jsonc'
    ]) {
      const url = new URL(file, import.meta.url)
      if (!existsSync(url)) continue
      const config = JSON.parse(stripJsonc(readFileSync(url, 'utf8'))) as {
        ratelimits?: { name: string; namespace_id: string; simple: { limit: number; period: number } }[]
      }
      const entries = config.ratelimits ?? []
      expect(new Map(entries.map((entry) => [entry.name, entry.simple]))).toEqual(expectedBindings)
      expect(new Set(entries.map((entry) => entry.namespace_id)).size).toBe(entries.length)
    }
  })
})

// JSONC support for reading the wrangler configs from a test: line and block comments outside
// strings are dropped so JSON.parse can read them.
function stripJsonc(value: string): string {
  let result = ''
  let inString = false
  let inLineComment = false
  let inBlockComment = false
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    const next = value[index + 1]
    if (inLineComment) {
      if (char === '\n') {
        inLineComment = false
        result += char
      }
      continue
    }
    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false
        index += 1
      }
      continue
    }
    if (inString) {
      result += char
      if (char === '\\') {
        result += next ?? ''
        index += 1
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      result += char
      continue
    }
    if (char === '/' && next === '/') {
      inLineComment = true
      index += 1
      continue
    }
    if (char === '/' && next === '*') {
      inBlockComment = true
      index += 1
      continue
    }
    result += char
  }
  return stripTrailingCommas(result)
}

function stripTrailingCommas(value: string): string {
  let result = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (inString) {
      result += char
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      result += char
      continue
    }
    if (char === ',') {
      let nextIndex = index + 1
      while (/\s/.test(value[nextIndex] ?? '')) nextIndex += 1
      if (value[nextIndex] === '}' || value[nextIndex] === ']') continue
    }
    result += char
  }
  return result
}
