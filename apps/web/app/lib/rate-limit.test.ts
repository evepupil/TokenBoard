import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createSqliteD1, runSql } from '../test/sqlite-d1'
import {
  assertRateLimitAvailable,
  clientIpRateLimitSubject,
  edgeRateLimiter,
  enforceRateLimit,
  enforceRequestRateLimit,
  pruneExpiredRateLimits,
  readRateLimitPolicies,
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
  const policies = {
    read: { id: 'public-card-read', maxRequests: 120, windowSeconds: 60 },
    notifications: { id: 'notifications-form', maxRequests: 60, windowSeconds: 60 },
    devicePair: { id: 'device-pair', maxRequests: 20, windowSeconds: 15 * 60 }
  } satisfies Record<string, RateLimitPolicy>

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

  test('a 60-second policy is counted by the binding, keyed per policy and subject', async () => {
    const limiter = fakeLimiter(true)
    const now = new Date('2026-11-29T10:00:00.000Z')
    const result = await enforceRequestRateLimit(
      { DB: unusableDb(), RATE_LIMIT_120: limiter },
      { policy: policies.read, subject: { kind: 'ip', value: '203.0.113.10' }, now }
    )
    expect(result).toEqual({ limit: 120, remaining: 0, resetAt: '2026-11-29T10:01:00.000Z' })
    expect(limiter.calls).toHaveLength(1)
    expect(limiter.calls[0]).toMatch(/^rl:v1:public-card-read:ip:[0-9a-f]{64}$/)
  })

  test('a refusal is a 429 carrying the full window as Retry-After', async () => {
    const now = new Date('2026-11-29T10:00:00.000Z')
    await expect(
      enforceRequestRateLimit(
        { DB: unusableDb(), RATE_LIMIT_120: fakeLimiter(false) },
        { policy: policies.read, subject: { kind: 'ip', value: '203.0.113.10' }, now }
      )
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      headers: { 'Retry-After': '60' }
    })
  })

  test('a 15-minute policy keeps the D1 counter even when bindings exist', async () => {
    // The fallback is what the binding cannot express; with a real D1 this call succeeds.
    const tempDirs: string[] = []
    try {
      const db = createRateLimitDb(tempDirs)
      const limiter = fakeLimiter(true)
      const result = await enforceRequestRateLimit(
        { DB: db, RATE_LIMIT_120: limiter },
        { policy: policies.devicePair, subject: { kind: 'user', value: 'user_1' } }
      )
      expect(result.limit).toBe(20)
      expect(limiter.calls).toHaveLength(0)
    } finally {
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a deployment without the binding falls back to the D1 counter', async () => {
    const tempDirs: string[] = []
    try {
      const db = createRateLimitDb(tempDirs)
      const result = await enforceRequestRateLimit(
        { DB: db },
        { policy: policies.notifications, subject: { kind: 'user', value: 'user_1' } }
      )
      expect(result.limit).toBe(60)
    } finally {
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the binding map and the wrangler configs stay in step', () => {
    const bindings: Record<string, number> = {
      RATE_LIMIT_60: 60,
      RATE_LIMIT_120: 120,
      RATE_LIMIT_240: 240,
      RATE_LIMIT_300: 300
    }
    // Every 60-second policy must resolve to a declared binding — a new policy whose ceiling
    // has no binding would silently fall back to the D1 counter — and no sub-minute binding
    // may exist without a policy that selects it.
    const env = Object.fromEntries(Object.keys(bindings).map((name) => [name, fakeLimiter(true)])) as never
    for (const policy of [...Object.values(writeRateLimitPolicies), ...Object.values(readRateLimitPolicies)]) {
      if (policy.windowSeconds !== 60) {
        expect(edgeRateLimiter(env, policy)).toBeUndefined()
        continue
      }
      expect(edgeRateLimiter(env, policy)).toBeDefined()
    }
    expect(edgeRateLimiter(env, { id: 'odd', maxRequests: 77, windowSeconds: 60 })).toBeUndefined()
    for (const file of ['wrangler.jsonc', 'wrangler.production.example.jsonc']) {
      const raw = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n')
      const config = JSON.parse(raw) as {
        ratelimits: { name: string; simple: { limit: number; period: number } }[]
      }
      for (const entry of config.ratelimits) {
        expect(entry.simple.period).toBe(60)
        expect(entry.simple.limit).toBe(bindings[entry.name])
      }
      expect(config.ratelimits.map((entry) => entry.name).sort()).toEqual(Object.keys(bindings).sort())
    }
  })
})
