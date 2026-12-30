import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test } from 'vitest'
import { sha256Hex } from '../../lib/crypto'
import { createSqliteD1, runSql } from '../../test/sqlite-d1'
import { getLeaderboard } from './service'

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../db/migrations')

/**
 * The viewer highlight against a real database.
 *
 * `listLeaderboard` used to take the viewer's `user_id` and resolve `isCurrentViewer` inside the
 * statement, which put that id in the Worker-cache key: every signed-in visitor needed their own
 * cached board, so each one paid for the whole ranked-window aggregate. The highlight is now
 * applied after the cache from the viewer's own slug, so one board serves everybody.
 *
 * That only preserves the privacy contract if the two ways of answering "is this me" agree, so
 * these tests compare the shipped behaviour against the old predicate evaluated independently —
 * the oracle is SQL run straight against the fixture, not the code under test.
 */
describe('leaderboard viewer highlight', () => {
  const tempDirs: string[] = []
  const originalCaches = globalThis.caches

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    globalThis.caches = originalCaches
  })

  // Every kind of viewer the board can be shown to. `carol` is public but opted out of the board,
  // `dave` is ranked-in but private, and `u_ghost` has no profile row at all: the old statement
  // flagged none of those three, because a row only exists when it survived
  // `is_public = 1 AND participates_in_leaderboards = 1` in the first place.
  test.each([
    { viewer: 'u_bob', label: 'a ranked public user' },
    { viewer: 'u_carol', label: 'a public user who opted out of the board' },
    { viewer: 'u_dave', label: 'a private user who opted in' },
    { viewer: 'u_ghost', label: 'a signed-in user with no profile row' },
    { viewer: null, label: 'an anonymous visitor' }
  ])('flags exactly the rows the pre-change predicate would flag: $label', async ({ viewer }) => {
    const { path, db } = createDb(tempDirs)
    const sqlite = new DatabaseSync(path)
    try {
      const view = await getLeaderboard(db, { period: 'monthly', viewerUserId: viewer }, now, {}, 'UTC')

      expect(view.entries.map((entry) => entry.slug)).toEqual(['alice', 'bob'])
      const expectedSlug = rankedViewerSlug(sqlite, viewer)
      const boardHasExpected = expectedSlug !== null && view.entries.some((entry) => entry.slug === expectedSlug)
      expect(view.entries.filter((entry) => entry.isCurrentViewer).map((entry) => entry.slug)).toEqual(
        boardHasExpected ? [expectedSlug] : []
      )
    } finally {
      sqlite.close()
    }
  })

  // The decoration matches on `slug`, so the whole argument rests on slug identifying exactly one
  // profile. Both halves of that are schema facts, and a future migration that let two users share
  // a slug would turn "flag my row" into "flag a stranger's row" — which no test here could tell
  // apart from correct unless the constraint itself is pinned.
  test('relies on a schema where slug maps to one user_id', async () => {
    const { path } = createDb(tempDirs)
    const sqlite = new DatabaseSync(path)
    try {
      const primaryKey = (
        sqlite.prepare(`PRAGMA table_info('profiles')`).all() as { name: string; pk: number }[]
      ).filter((column) => column.pk > 0)
      expect(primaryKey.map((column) => column.name)).toEqual(['user_id'])

      const uniqueOnSlugOnly = (
        sqlite.prepare(`PRAGMA index_list('profiles')`).all() as { name: string; unique: number }[]
      )
        .filter((index) => index.unique === 1)
        .some((index) => {
          const columns = sqlite.prepare(`PRAGMA index_info('${index.name}')`).all() as { name: string }[]
          return columns.length === 1 && columns[0]?.name === 'slug'
        })
      expect(uniqueOnSlugOnly).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  test('serves one shared board to every viewer without leaking a highlight', async () => {
    const entries = installCache()
    const { path, db, statements } = createDb(tempDirs)
    const sqlite = new DatabaseSync(path)
    try {
      const alice = await getLeaderboard(db, { period: 'monthly', viewerUserId: 'u_alice' }, now, {}, 'UTC')
      const aggregateReadsAfterAlice = boardStatements(statements).length
      expect(alice.entries.map((entry) => entry.isCurrentViewer)).toEqual([true, false])

      const bob = await getLeaderboard(db, { period: 'monthly', viewerUserId: 'u_bob' }, now, {}, 'UTC')

      // Bob's highlight is his own row, not the one Alice baked into the shared body.
      expect(bob.entries.map((entry) => [entry.slug, entry.isCurrentViewer])).toEqual([
        ['alice', false],
        ['bob', true]
      ])
      // The point of the change: the second viewer did not re-rank anything.
      expect(boardStatements(statements)).toHaveLength(aggregateReadsAfterAlice)
      expect(entries.size).toBe(1)

      // The stored body is viewer-neutral: nobody is flagged in it, so whichever viewer reads it
      // next still has to be decorated. The raw cache text is what a later viewer is served.
      const stored = JSON.parse([...entries.values()][0])
      expect(stored.entries.map((entry: { isCurrentViewer: boolean }) => entry.isCurrentViewer)).toEqual([false, false])

      // Nothing about a viewer reaches the other viewer's response or the shared body — neither
      // the internal id, nor the hashed id the old cache key carried.
      for (const payload of [JSON.stringify(bob), [...entries.values()][0], [...entries.keys()][0]]) {
        for (const userId of ['u_alice', 'u_bob']) {
          expect(payload).not.toContain(userId)
          expect(payload).not.toContain(await sha256Hex(userId))
        }
      }
      // And the highlight still cannot be bought with an unrelated profile: an anonymous visitor
      // inside the same window gets the same body with nobody flagged.
      const anonymous = await getLeaderboard(db, { period: 'monthly' }, now, {}, 'UTC')
      expect(anonymous.entries.map((entry) => entry.isCurrentViewer)).toEqual([false, false])
      expect(boardStatements(statements)).toHaveLength(aggregateReadsAfterAlice)
    } finally {
      sqlite.close()
    }
  })

  // The privacy promise is that a user who turns private keeps appearing for at most one TTL. That
  // bound is the entry's age, so the lifetime has to stay on the now-shared entry, and a hit must
  // not extend it.
  test('keeps the 30 second freshness window on the shared entry', async () => {
    const controls = installCacheControls()
    const { db } = createDb(tempDirs)

    await getLeaderboard(db, { period: 'monthly', viewerUserId: 'u_alice' }, now, {}, 'UTC')
    await getLeaderboard(db, { period: 'monthly', viewerUserId: 'u_bob' }, now, {}, 'UTC')

    expect([...controls.values()]).toEqual(['public, max-age=30'])
  })

  // A cache hit for a signed-in viewer reads the viewer's own profile row and nothing else: one
  // primary-key lookup replaces the full aggregate the keyed-by-viewer design cost per visitor.
  test('costs a cache hit one indexed profile read, and none for an anonymous viewer', async () => {
    installCache()
    const { db, statements } = createDb(tempDirs)

    await getLeaderboard(db, { period: 'monthly', viewerUserId: 'u_alice' }, now, {}, 'UTC')
    const afterMiss = statements.length

    await getLeaderboard(db, { period: 'monthly', viewerUserId: 'u_alice' }, now, {}, 'UTC')
    expect(statements.slice(afterMiss)).toHaveLength(1)
    expect(boardStatements(statements.slice(afterMiss))).toHaveLength(0)

    await getLeaderboard(db, { period: 'monthly' }, now, {}, 'UTC')
    expect(statements.slice(afterMiss + 1)).toHaveLength(0)
  })

  // The one thing the shared entry costs that the per-viewer key did not: `slug` is user-editable,
  // so inside an entry's lifetime a rename moves the highlight. These two cases pin that window and
  // its bound rather than let it be a claim in a comment. They describe shipped behaviour, so they
  // are here to catch anyone widening it (a longer TTL, or a body keyed so that a rename never
  // refreshes), not this commit.
  test('a rename loses the highlight for one entry lifetime and no longer', async () => {
    const entries = installCache()
    const { path, db } = createDb(tempDirs)

    const before = await getLeaderboard(db, { period: 'monthly', viewerUserId: 'u_alice' }, now, {}, 'UTC')
    expect(before.entries.map((entry) => [entry.slug, entry.isCurrentViewer])).toEqual([
      ['alice', true],
      ['bob', false]
    ])

    runSql(path, `UPDATE profiles SET slug = 'alice-renamed' WHERE user_id = 'u_alice';`)

    // The shared body still labels that row `alice`, and the caller's live slug is now a different
    // string, so nobody is flagged. Losing a personal marker is the whole damage: the totals on the
    // row were public to every visitor already.
    const stale = await getLeaderboard(db, { period: 'monthly', viewerUserId: 'u_alice' }, now, {}, 'UTC')
    expect(stale.entries.map((entry) => [entry.slug, entry.isCurrentViewer])).toEqual([
      ['alice', false],
      ['bob', false]
    ])

    // Clearing the map stands in for the entry aging past `max-age=30`. The next request re-ranks
    // from the live table, and the renamed row flags again — the loss cannot outlive the window.
    entries.clear()
    const fresh = await getLeaderboard(db, { period: 'monthly', viewerUserId: 'u_alice' }, now, {}, 'UTC')
    expect(fresh.entries.map((entry) => [entry.slug, entry.isCurrentViewer])).toEqual([
      ['alice-renamed', true],
      ['bob', false]
    ])
  })

  // The dual of the above, and the reason the window is worth spelling out: a released slug can be
  // claimed inside it, and then the flag lands on a row that belongs to somebody else in the body.
  test('a slug claimed inside the window takes the flag on the stale row', async () => {
    const entries = installCache()
    const { path, db } = createDb(tempDirs)

    // Prime the shared body while alice still owns `alice`.
    await getLeaderboard(db, { period: 'monthly' }, now, {}, 'UTC')

    // `slug` is unique, so the claim only becomes possible once alice has moved off it — which is
    // the same statement that makes the stale row's label a released handle.
    runSql(path, `UPDATE profiles SET slug = 'alice-renamed' WHERE user_id = 'u_alice';`)
    runSql(path, `UPDATE profiles SET slug = 'alice' WHERE user_id = 'u_bob';`)

    const bob = await getLeaderboard(db, { period: 'monthly', viewerUserId: 'u_bob' }, now, {}, 'UTC')

    // Bob's flag lands on the row the cached body still labels `alice` — Alice's totals under her
    // old handle — and not on his own, which the same body labels `bob`. Accepted, bounded by the
    // entry's age: it mislabels which row is "me", and exposes nothing the board does not already
    // rank in public.
    expect(bob.entries.map((entry) => [entry.slug, entry.isCurrentViewer])).toEqual([
      ['alice', true],
      ['bob', false]
    ])

    entries.clear()
    // Once the body is rebuilt, the handles are the live ones: the 300-token profile now reads
    // `alice-renamed` and Bob's reads `alice`, so his flag moves to his own row, ordered by totals.
    const refreshed = await getLeaderboard(db, { period: 'monthly', viewerUserId: 'u_bob' }, now, {}, 'UTC')
    expect(refreshed.entries.map((entry) => [entry.slug, entry.isCurrentViewer])).toEqual([
      ['alice-renamed', false],
      ['alice', true]
    ])
  })

  // The oracle's equivalence is only worth anything while the board still qualifies rows the way it
  // did, and that clause lives in another file. Pinned from the shipped source text rather than from a
  // note: a comment can be left behind, this fails. Reading the file (instead of importing a fragment
  // of the statement) keeps `queries.ts`' public surface exactly as it is.
  //
  // Three decisions the maintainer needs before editing this:
  // - One caliber for condition order, built once and applied to both places. Order carries no meaning
  //   in SQL, and the two assertions used to disagree (the outer pair accepted either order, the CTE
  //   pair only one), so an equivalent swap inside the CTE failed while the same swap outside did not.
  //   A guard that reds on a reformat is a guard someone deletes under pressure.
  // - Both copies get a right edge, and that edge is the point: it is what catches a *third* condition
  //   being appended (`AND total_tokens > 0`) — the edit that changes who may be ranked while leaving
  //   the pair intact. The outer block ends at `GROUP BY`, the CTE block at the `)` that closes it.
  //   Without the edge a prefix match succeeds on the appended form, which is precisely the hole this
  //   case was written to close; pinning the edge also pins the count to exactly two predicates.
  // - SQL comments are stripped before matching, so the edge costs nothing in robustness: inserting
  //   `-- both gates required` or `/* … */` inside a block no longer trips the guard, while appending a
  //   condition still does. `//` is deliberately *not* stripped: it is not a SQL comment, so inserting
  //   one inside the block makes the statement unparseable and the behaviour tests fail on the SQL
  //   error rather than this guard firing — no legitimate edit looks like that. Stripping it would also
  //   risk eating `https://` inside a string literal.
  test('the board still ranks only public, leaderboard-participating profiles', () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'queries.ts'), 'utf8')
    const normalized = source
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/--[^\n]*/g, ' ')
      .replace(/\s+/g, ' ')

    // Built once so the two places cannot drift in tolerance again; `columns` is the table qualifier.
    const pair = (columns: string) =>
      `${columns}is_public = 1 AND ${columns}participates_in_leaderboards = 1|${columns}participates_in_leaderboards = 1 AND ${columns}is_public = 1`

    const outerQualification = new RegExp(`WHERE (?:${pair('profiles\\.')})(?= GROUP BY)`)
    expect(
      outerQualification.test(normalized),
      'queries.ts: the outer qualification has to be exactly `profiles.is_public = 1` and ' +
        '`profiles.participates_in_leaderboards = 1`, in either order, with nothing between that pair ' +
        'and `GROUP BY`. If the board’s eligibility set really changed, update this case and the ' +
        '`rankedViewerSlug` oracle above in the same commit. If it did not, look at what now sits ' +
        'between the pair and `GROUP BY` — an extra condition there is the failure this edge exists ' +
        'for.'
    ).toBe(true)

    const cteQualification = new RegExp(`WHERE (?:${pair('')})(?= \\))`, 'g')
    expect(
      normalized.match(cteQualification)?.length,
      'queries.ts: the `public_leaderboard_usage` CTE that feeds the per-user detail aggregates has to ' +
        'carry exactly `is_public = 1` and `participates_in_leaderboards = 1` (unqualified columns), in ' +
        'either order, with nothing between that pair and the `)` closing the block, and it has to ' +
        'appear once. Both copies are load-bearing — the outer one ranks, this one scopes the ' +
        'aggregates — and the oracle assumes they agree. An appended condition inside this block ' +
        'changes who is ranked, which is why the edge is required here too.'
    ).toBe(1)
  })
})

// The oracle: which row the statement used to flag. Reads the fixture directly with the old
// predicate — `profiles.user_id = viewer`, restricted to profiles the board is allowed to rank —
// and returns that profile's slug, or `null` when the viewer is not a rankable profile.
//
// SYNC OBLIGATION: this is a hand-copy of the pre-change predicate, not a run of the old code. It is
// only an oracle while its qualification clause matches the board's own in `queries.ts` — the outer
// `WHERE profiles.is_public = 1 AND profiles.participates_in_leaderboards = 1` and the same pair on the
// CTE that feeds the detail aggregates. If that set gains, loses or moves a condition, change this copy
// in the same commit, or the equivalence table silently stops meaning anything.
//
// That drift is not left to diligence. `the board still ranks only public, leaderboard-participating
// profiles` reads the shipped statement and asserts both halves of the assumption: the outer pair must
// sit immediately before `GROUP BY` and the CTE pair immediately before the `)` that closes its block,
// so neither can pick up a third condition unnoticed.
//
// What that edge buys is the one class of change no behaviour test can see: a condition appended
// inside either block, or the pair relocated somewhere equivalent (into the join's `ON`), leaves
// today's rows identical — measured, the appended forms go red *here only* (CTE append: 1 failed /
// 11 passed single-file, 1 failed / 339 passed across three directories; outer append likewise), so for
// that direction this file is the only net.
//
// Removing a condition is the other direction and the claim stays off it: there this case is
// redundancy, not the only net, and the behaviour tests that fail with it differ by which copy was
// touched — dropping a condition from the outer `WHERE` also fails
// `only ranks public, leaderboard-participating profiles` (tokens / cost / tokens-without-cache-read,
// three cases), while dropping it from the CTE also fails
// `scopes both detail aggregates to public participants` in `queries.sqlite.test.ts` (two cases, the
// strict and the fallback variant). Either way the change is caught; this note exists so nobody reads
// this guard as more than the net it is. Text edits inside a block no longer trip it, since SQL
// comments are stripped before matching.
//
// Splicing the oracle from an exported fragment would be tidier, but the statement's privacy clause is
// not exported today and reshaping the module around a test would widen its public surface for no
// production caller.
function rankedViewerSlug(sqlite: DatabaseSync, viewerUserId: string | null): string | null {
  if (!viewerUserId) return null
  const rows = sqlite
    .prepare(
      `
      SELECT slug FROM profiles
      WHERE user_id = ? AND is_public = 1 AND participates_in_leaderboards = 1
    `
    )
    .all(viewerUserId) as { slug: string }[]
  return rows[0]?.slug ?? null
}

const now = new Date('2026-05-15T10:00:00.000Z')

function boardStatements(statements: string[]) {
  return statements.filter((sql) => sql.includes('public_leaderboard_usage'))
}

function installCache() {
  const entries = new Map<string, string>()
  globalThis.caches = {
    default: {
      async match(request: Request) {
        const body = entries.get(request.url)
        return body === undefined ? undefined : new Response(body, { headers: { 'content-type': 'application/json' } })
      },
      async put(request: Request, response: Response) {
        entries.set(request.url, await response.text())
      }
    }
  } as unknown as CacheStorage
  return entries
}

function installCacheControls() {
  const controls = new Map<string, string>()
  globalThis.caches = {
    default: {
      async match() {
        return undefined
      },
      async put(request: Request, response: Response) {
        controls.set(request.url, response.headers.get('cache-control') ?? '')
      }
    }
  } as unknown as CacheStorage
  return controls
}

function createDb(tempDirs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-leaderboard-viewer-'))
  tempDirs.push(dir)
  const path = join(dir, 'test.sqlite')
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
  runSql(path, files.map((file) => `.read ${join(migrationsDir, file)}`).join('\n'))

  // `u_ghost` is deliberately absent from `profiles`: only the authenticated boundaries create a
  // profile, and this page is public, so a signed-in visitor can legitimately have no row.
  const people = [
    { userId: 'u_alice', slug: 'alice', isPublic: 1, participates: 1, total: 300 },
    { userId: 'u_bob', slug: 'bob', isPublic: 1, participates: 1, total: 200 },
    { userId: 'u_carol', slug: 'carol', isPublic: 1, participates: 0, total: 5000 },
    { userId: 'u_dave', slug: 'dave', isPublic: 0, participates: 1, total: 6000 }
  ]
  for (const person of people) {
    runSql(
      path,
      `
      INSERT INTO users (id, email, name, image, created_at, updated_at)
      VALUES ('${person.userId}', NULL, NULL, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO profiles (user_id, slug, display_name, timezone, timezone_source, is_public, participates_in_leaderboards, created_at, updated_at)
      VALUES ('${person.userId}', '${person.slug}', '${person.slug}', 'UTC', 'user', ${person.isPublic}, ${person.participates}, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO daily_usage_summary (
        user_id, usage_date, source, model, timezone,
        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
        total_tokens, total_tokens_without_cache_read, cost_usd, session_count, updated_at
      ) VALUES (
        '${person.userId}', '2026-05-10', 'codex', 'gpt-5-codex', 'UTC',
        ${person.total}, 0, 0, 0, ${person.total}, ${person.total}, 1, 1, '2026-05-10T00:00:00Z'
      );
    `
    )
  }

  const statements: string[] = []
  const inner = createSqliteD1(path)
  const db = {
    prepare(sql: string) {
      statements.push(sql)
      return inner.prepare(sql)
    }
  } as unknown as D1Database

  return { path, db, statements }
}
