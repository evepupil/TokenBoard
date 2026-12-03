import { afterEach, describe, expect, test } from 'vitest'
import { getLeaderboard } from './service'

// The service consults the Worker cache when the runtime provides one; these tests install a
// minimal Cache over a Map, the same shape server.test.ts uses for the public API cache.
const originalCaches = globalThis.caches

afterEach(() => {
  globalThis.caches = originalCaches
})

function installCache() {
  const entries = new Map<string, string>()
  const cacheControls = new Map<string, string>()
  globalThis.caches = {
    default: {
      async match(request: Request) {
        const body = entries.get(request.url)
        return body === undefined ? undefined : new Response(body, { headers: { 'content-type': 'application/json' } })
      },
      async put(request: Request, response: Response) {
        entries.set(request.url, await response.text())
        cacheControls.set(request.url, response.headers.get('cache-control') ?? '')
      }
    }
  } as unknown as CacheStorage
  return { entries, cacheControls }
}

function countingDb(rows: unknown[] = []) {
  let queries = 0
  const db = {
    prepare() {
      queries += 1
      return {
        bind() {
          return {
            async all() {
              return { results: rows }
            }
          }
        }
      }
    }
  } as unknown as D1Database
  return { db, queries: () => queries }
}

// One realistic row, shaped like the leaderboard statement's projection, so the cache round trip
// is exercised on the fields a viewer sees: numbers must stay numbers, the boolean must stay a
// boolean, and the source breakdown must come back as the same object array.
const leaderboardRow = {
  slug: 'eve-1234',
  displayName: 'Eve',
  totalTokens: 123_456_789,
  totalTokensWithoutCacheRead: 45_678_901,
  costUsd: 12.34,
  costAvailable: 1,
  isCurrentViewer: 1,
  primaryModel: 'claude-sonnet-4-6',
  sourceTokens: JSON.stringify([{ source: 'claude-code', totalTokens: 123_456_789 }])
}

const now = new Date('2026-05-01T10:00:00.000Z')

describe('leaderboard worker cache', () => {
  test('reuses the stored board for a repeated request', async () => {
    const { entries, cacheControls } = installCache()
    const { db, queries } = countingDb()
    const first = await getLeaderboard(db, { period: 'daily', metric: 'tokens' }, now, {}, 'Asia/Shanghai')
    const second = await getLeaderboard(db, { period: 'daily', metric: 'tokens' }, now, {}, 'Asia/Shanghai')

    expect(queries()).toBe(1)
    expect(entries.size).toBe(1)
    expect(second).toEqual(first)
    // The lifetime is the freshness/privacy window for the whole branch: without it a board
    // could serve revoke-then-visible transitions for far longer, or never be reused at all.
    expect([...cacheControls.values()]).toEqual(['public, max-age=30'])
  })

  test('returns the cached board with every field intact', async () => {
    installCache()
    const { db, queries } = countingDb([leaderboardRow])

    const fresh = await getLeaderboard(db, { period: 'daily' }, now, {}, 'Asia/Shanghai')
    const cached = await getLeaderboard(db, { period: 'daily' }, now, {}, 'Asia/Shanghai')

    expect(queries()).toBe(1)
    expect(cached).toEqual(fresh)
    expect(typeof cached.entries[0].totalTokens).toBe('number')
    expect(cached.entries[0].isCurrentViewer).toBe(true)
    expect(cached.entries[0].sourceBreakdown).toEqual([{ source: 'claude-code', share: 1 }])
    expect(typeof cached.entries[0].sourceBreakdown[0].share).toBe('number')
  })

  test("keeps one viewer's highlight out of another viewer's board", async () => {
    const { entries } = installCache()
    const { db, queries } = countingDb()

    await getLeaderboard(db, { viewerUserId: 'user_a' }, now, {}, 'Asia/Shanghai')
    await getLeaderboard(db, { viewerUserId: 'user_b' }, now, {}, 'Asia/Shanghai')
    expect(queries()).toBe(2)
    expect(entries.size).toBe(2)

    await getLeaderboard(db, { viewerUserId: 'user_a' }, now, {}, 'Asia/Shanghai')
    expect(queries()).toBe(2)
    // The raw id never appears in the cache key.
    expect([...entries.keys()].some((key) => key.includes('user_a'))).toBe(false)
  })

  test('keys the entry by the whole ranked window and the summary mode', async () => {
    installCache()
    const { db, queries } = countingDb()

    await getLeaderboard(db, { period: 'daily' }, now, {}, 'Asia/Shanghai')
    await getLeaderboard(db, { period: 'monthly' }, now, {}, 'Asia/Shanghai')
    await getLeaderboard(db, { period: 'daily', metric: 'cost' }, now, {}, 'Asia/Shanghai')
    await getLeaderboard(db, { period: 'daily' }, now, {}, 'America/Los_Angeles')
    await getLeaderboard(db, { period: 'daily' }, now, { TOKENBOARD_USAGE_SUMMARY_STRICT: 'true' }, 'Asia/Shanghai')

    expect(queries()).toBe(5)
  })

  test("crossing local midnight misses yesterday's entry", async () => {
    installCache()
    const { db, queries } = countingDb()

    // 15:59:59Z is 23:59:59 in Shanghai; a second later the local date has rolled over.
    await getLeaderboard(db, { period: 'daily' }, new Date('2026-05-01T15:59:59.000Z'), {}, 'Asia/Shanghai')
    await getLeaderboard(db, { period: 'daily' }, new Date('2026-05-01T16:00:01.000Z'), {}, 'Asia/Shanghai')

    expect(queries()).toBe(2)
  })

  test('renders from the database when the worker cache faults', async () => {
    globalThis.caches = {
      default: {
        async match() {
          throw new Error('cache unavailable')
        },
        async put() {
          throw new Error('cache unavailable')
        }
      }
    } as unknown as CacheStorage
    const { db, queries } = countingDb()

    const view = await getLeaderboard(db, { period: 'daily' }, now, {}, 'Asia/Shanghai')

    expect(queries()).toBe(1)
    expect(view.period).toBe('daily')
  })

  test('skips the cache when the runtime has none', async () => {
    globalThis.caches = undefined as unknown as CacheStorage
    const { db, queries } = countingDb()

    await getLeaderboard(db, {}, now, {}, 'Asia/Shanghai')
    await getLeaderboard(db, {}, now, {}, 'Asia/Shanghai')

    expect(queries()).toBe(2)
  })
})
