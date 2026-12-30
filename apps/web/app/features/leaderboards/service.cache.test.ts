import { afterEach, describe, expect, test, vi } from 'vitest'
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

// Collects `console.warn` for the degradation cases. Callers must `restore()` in a `finally`, so a
// leaked spy cannot make a later test's warning invisible.
function captureWarnings() {
  const lines: string[] = []
  const spy = vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
    lines.push(String(line))
  })
  return { lines, restore: () => spy.mockRestore() }
}

// Two counters, because a request now costs the ranked aggregate plus, for a signed-in viewer,
// one profile lookup. What the cache exists to remove is the aggregate, so the tests that talk
// about reuse count that one; the lookup is checked where its cost is the subject.
// `lookup.fail` flips the profile read into an error partway through a test, which is how the
// degradation cases reach a database that fails for the decoration only.
function countingDb(rows: unknown[] = [], lookup: { fail?: boolean } = {}) {
  let aggregates = 0
  let profileReads = 0
  const db = {
    prepare(sql: string) {
      const isAggregate = sql.includes('public_leaderboard_usage')
      if (isAggregate) aggregates += 1
      else profileReads += 1
      return {
        bind(...values: unknown[]) {
          return {
            async all() {
              return { results: rows }
            },
            // The profile lookup binds the viewer's user id. Answer it the way the table would,
            // so one test can hand two viewers two different slugs.
            async first() {
              if (lookup.fail) throw new Error('profile lookup failed')
              return { slug: String(values[0] ?? '').replace(/^u_/, '') }
            }
          }
        }
      }
    }
  } as unknown as D1Database
  return { db, aggregates: () => aggregates, profileReads: () => profileReads }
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
  // A flag column in a row means nothing to the mapping any more; the highlight is applied by the
  // service from the viewer's own profile. Keeping it here proves a stray value cannot leak in.
  isCurrentViewer: 1,
  primaryModel: 'claude-sonnet-4-6',
  sourceTokens: JSON.stringify([{ source: 'claude-code', totalTokens: 123_456_789 }])
}

// Two ranked rows, so a test can tell "whose row is this" apart from "is the body shared".
function boardRow(slug: string, totalTokens = 100) {
  return { ...leaderboardRow, slug, displayName: slug, totalTokens }
}

const now = new Date('2026-05-01T10:00:00.000Z')

describe('leaderboard worker cache', () => {
  test('reuses the stored board for a repeated request', async () => {
    const { entries, cacheControls } = installCache()
    const { db, aggregates } = countingDb()
    const first = await getLeaderboard(db, { period: 'daily', metric: 'tokens' }, now, {}, 'Asia/Shanghai')
    const second = await getLeaderboard(db, { period: 'daily', metric: 'tokens' }, now, {}, 'Asia/Shanghai')

    expect(aggregates()).toBe(1)
    expect(entries.size).toBe(1)
    expect(second).toEqual(first)
    // The lifetime is the freshness/privacy window for the whole branch: without it a board
    // could serve revoke-then-visible transitions for far longer, or never be reused at all.
    expect([...cacheControls.values()]).toEqual(['public, max-age=30'])
  })

  test('returns the cached board with every field intact', async () => {
    installCache()
    const { db, aggregates } = countingDb([leaderboardRow])

    const fresh = await getLeaderboard(db, { period: 'daily' }, now, {}, 'Asia/Shanghai')
    const cached = await getLeaderboard(db, { period: 'daily' }, now, {}, 'Asia/Shanghai')

    expect(aggregates()).toBe(1)
    expect(cached).toEqual(fresh)
    expect(typeof cached.entries[0].totalTokens).toBe('number')
    // Nobody is flagged in a board fetched without a viewer, and the row's stray flag column
    // does not survive the mapping -- the body that gets cached must not depend on who asked.
    expect(cached.entries[0].isCurrentViewer).toBe(false)
    expect(cached.entries[0].sourceBreakdown).toEqual([{ source: 'claude-code', share: 1 }])
    expect(typeof cached.entries[0].sourceBreakdown[0].share).toBe('number')
  })

  // The board is ranked over everybody or nobody, so one entry serves every viewer and each one
  // still sees only their own row highlighted. Keying the entry by the viewer instead made the
  // site's heaviest aggregate run once per signed-in visitor per TTL.
  test('serves two viewers from one entry and flags each their own row', async () => {
    const { entries } = installCache()
    const { db, aggregates } = countingDb([
      { ...leaderboardRow, slug: 'alice', displayName: 'Alice' },
      { ...leaderboardRow, slug: 'bob', displayName: 'Bob', totalTokens: 100 }
    ])

    const alice = await getLeaderboard(db, { viewerUserId: 'u_alice' }, now, {}, 'Asia/Shanghai')
    const bob = await getLeaderboard(db, { viewerUserId: 'u_bob' }, now, {}, 'Asia/Shanghai')

    expect(aggregates()).toBe(1)
    expect(entries.size).toBe(1)
    expect(alice.entries.map((entry) => [entry.slug, entry.isCurrentViewer])).toEqual([
      ['alice', true],
      ['bob', false]
    ])
    expect(bob.entries.map((entry) => [entry.slug, entry.isCurrentViewer])).toEqual([
      ['alice', false],
      ['bob', true]
    ])

    // The stored body flags nobody, so whichever viewer reads it next still has to be decorated;
    // it cannot be an answer that already belongs to somebody else.
    const body = JSON.parse([...entries.values()][0])
    expect(body.entries.map((entry: { isCurrentViewer: boolean }) => entry.isCurrentViewer)).toEqual([false, false])
    // No viewer of any kind reaches the key: not the raw id, not a hash of it, not a `viewer`
    // parameter that would stand for one.
    for (const key of entries.keys()) {
      expect(key).not.toContain('u_alice')
      expect(key).not.toContain('u_bob')
      expect(key).not.toContain('viewer=')
    }
    expect(JSON.stringify(bob)).not.toContain('u_alice')
  })

  // The highlight is decoration — the panel draws one "我" marker on a row whose totals everybody
  // already sees. So a profile lookup that fails has to cost that marker and nothing else: not the
  // board, and not the cached copy of it. Both paths need their own case, because they fail
  // differently. On a miss the lookup runs alongside the aggregate, so an uncaught rejection used to
  // throw the whole request and `cache.put` never ran: the board that had already been aggregated
  // was computed and then thrown away, and the next viewer re-aggregated it too.
  test('a failed profile lookup still renders the board and stores it', async () => {
    const { entries } = installCache()
    const { db, aggregates } = countingDb([boardRow('alice'), boardRow('bob')], { fail: true })
    const warnings = captureWarnings()

    try {
      const view = await getLeaderboard(db, { viewerUserId: 'u_alice' }, now, {}, 'Asia/Shanghai')

      expect(aggregates()).toBe(1)
      expect(view.entries.map((entry) => entry.slug)).toEqual(['alice', 'bob'])
      expect(view.entries.map((entry) => entry.isCurrentViewer)).toEqual([false, false])
      expect(entries.size).toBe(1)
      const stored = JSON.parse([...entries.values()][0])
      expect(stored.entries.map((entry: { slug: string }) => entry.slug)).toEqual(['alice', 'bob'])

      // And the failure is visible. A lookup that fails forever (a migration that dropped the
      // column, a permission gap) would otherwise mean the 「我」marker is quietly missing for
      // every signed-in viewer, with a healthy board and a healthy cache and no surface to spot it.
      expect(warnings.lines).toHaveLength(1)
      expect(warnings.lines[0]).toContain('highlight')
      // Worker logs are not where a viewer's internal identity goes, so the line names the failure
      // without naming the viewer.
      expect(warnings.lines[0]).not.toContain('u_alice')
    } finally {
      warnings.restore()
    }
  })

  // On a hit the lookup runs inside the cache block, so a rejection used to be swallowed as a
  // "cache fault" and fall through to the database — quietly turning a cached read back into the
  // aggregate the cache exists to remove.
  test('a failed profile lookup on a hit serves the cached board without re-aggregating', async () => {
    const { entries } = installCache()
    const lookup: { fail?: boolean } = {}
    const { db, aggregates } = countingDb([boardRow('alice'), boardRow('bob')], lookup)
    const warnings = captureWarnings()

    try {
      const first = await getLeaderboard(db, { viewerUserId: 'u_alice' }, now, {}, 'Asia/Shanghai')
      expect(first.entries.map((entry) => entry.isCurrentViewer)).toEqual([true, false])
      expect(warnings.lines).toHaveLength(0)

      lookup.fail = true
      const second = await getLeaderboard(db, { viewerUserId: 'u_alice' }, now, {}, 'Asia/Shanghai')

      // Degraded to no highlight, and still a hit.
      expect(aggregates()).toBe(1)
      expect(second.entries.map((entry) => entry.slug)).toEqual(['alice', 'bob'])
      expect(second.entries.map((entry) => entry.isCurrentViewer)).toEqual([false, false])
      expect(entries.size).toBe(1)
      // The hit path is the one a silent catch would hide worst: the body is healthy, so nothing on
      // the page distinguishes "this viewer has no row" from "the read that finds their row broke".
      expect(warnings.lines).toHaveLength(1)
    } finally {
      warnings.restore()
    }
  })

  test('keys the entry by the whole ranked window and the summary mode', async () => {
    installCache()
    const { db, aggregates } = countingDb()

    await getLeaderboard(db, { period: 'daily' }, now, {}, 'Asia/Shanghai')
    await getLeaderboard(db, { period: 'monthly' }, now, {}, 'Asia/Shanghai')
    await getLeaderboard(db, { period: 'daily', metric: 'cost' }, now, {}, 'Asia/Shanghai')
    await getLeaderboard(db, { period: 'daily' }, now, {}, 'America/Los_Angeles')
    await getLeaderboard(db, { period: 'daily' }, now, { TOKENBOARD_USAGE_SUMMARY_STRICT: 'true' }, 'Asia/Shanghai')

    expect(aggregates()).toBe(5)
  })

  test("crossing local midnight misses yesterday's entry", async () => {
    installCache()
    const { db, aggregates } = countingDb()

    // 15:59:59Z is 23:59:59 in Shanghai; a second later the local date has rolled over.
    await getLeaderboard(db, { period: 'daily' }, new Date('2026-05-01T15:59:59.000Z'), {}, 'Asia/Shanghai')
    await getLeaderboard(db, { period: 'daily' }, new Date('2026-05-01T16:00:01.000Z'), {}, 'Asia/Shanghai')

    expect(aggregates()).toBe(2)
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
    const { db, aggregates } = countingDb()

    const view = await getLeaderboard(db, { period: 'daily' }, now, {}, 'Asia/Shanghai')

    expect(aggregates()).toBe(1)
    expect(view.period).toBe('daily')
  })

  test('skips the cache when the runtime has none', async () => {
    globalThis.caches = undefined as unknown as CacheStorage
    const { db, aggregates } = countingDb()

    await getLeaderboard(db, {}, now, {}, 'Asia/Shanghai')
    await getLeaderboard(db, {}, now, {}, 'Asia/Shanghai')

    expect(aggregates()).toBe(2)
  })
})
