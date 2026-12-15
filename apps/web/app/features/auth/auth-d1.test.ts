import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { applyLocalMigrations, createLocalSqliteD1 } from '../../lib/local-dev-adapter'
import { createAuth } from './auth'

// Better Auth's own unit tests never run here: the rest of the auth suite mocks
// `createAuth`, so a D1-incompatible upgrade (dialect detection, schema differences, state
// or session writes) would ship green. This test drives the real instance against a
// SQLite-backed D1 shim and the full migration chain, with GitHub's OAuth endpoints
// stubbed, so the D1 path `database: env.DB` uses in production is exercised end to end.

const migrationsDir = fileURLToPath(new URL('../../../db/migrations', import.meta.url))
const origin = 'https://tokenboard.test'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  vi.unstubAllGlobals()
})

function createTestAuth() {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-auth-d1-'))
  tempDirs.push(dir)
  const dbPath = join(dir, 'auth.sqlite')
  applyLocalMigrations(dbPath, migrationsDir)
  const db = createLocalSqliteD1(dbPath)
  const env = {
    DB: db,
    BETTER_AUTH_SECRET: 'test-secret-for-d1-integration',
    BETTER_AUTH_URL: origin,
    GITHUB_CLIENT_ID: 'github-client-id',
    GITHUB_CLIENT_SECRET: 'github-client-secret'
  }
  const auth = createAuth(env as never, new Request(`${origin}/api/auth/sign-in/social`))
  return { auth, db }
}

type OutgoingRequest = { url: string; method: string; body: string; authorization: string | null }

function stubGithubOauth() {
  const calls: OutgoingRequest[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : undefined
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers ?? request?.headers)
      const rawBody = init?.body
      const body =
        typeof rawBody === 'string'
          ? rawBody
          : rawBody instanceof URLSearchParams
            ? rawBody.toString()
            : rawBody instanceof Uint8Array
              ? new TextDecoder().decode(rawBody)
              : request && request.body !== null
                ? await request.clone().text()
                : ''
      calls.push({
        url,
        method: init?.method ?? request?.method ?? 'GET',
        body,
        authorization: headers.get('authorization')
      })
      if (url === 'https://github.com/login/oauth/access_token') {
        return Response.json({ access_token: 'gho_test', token_type: 'bearer', scope: 'read:user,user:email' })
      }
      if (url === 'https://api.github.com/user') {
        return Response.json({
          id: 12345,
          login: 'octocat',
          name: 'Octo Cat',
          email: 'octo@example.test',
          avatar_url: 'https://avatars.example.test/u/1'
        })
      }
      if (url === 'https://api.github.com/user/emails') {
        return Response.json([{ email: 'octo@example.test', primary: true, verified: true }])
      }
      throw new Error(`unexpected fetch during auth flow: ${url}`)
    })
  )
  return calls
}

async function countRows(db: D1Database, table: string) {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

async function startGithubSignIn(auth: ReturnType<typeof createAuth>, ip = '203.0.113.7') {
  return auth.handler(
    new Request(`${origin}/api/auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, 'cf-connecting-ip': ip },
      body: JSON.stringify({ provider: 'github', callbackURL: '/' })
    })
  )
}

describe('auth on D1', () => {
  test('starts a GitHub sign-in and stores the OAuth state in D1', async () => {
    const { auth, db } = createTestAuth()

    const response = await startGithubSignIn(auth)

    expect(response.status).toBe(200)
    const body = (await response.json()) as { url: string }
    expect(body.url.startsWith('https://github.com/login/oauth/authorize?')).toBe(true)
    const state = new URL(body.url).searchParams.get('state')
    expect(state).toBeTruthy()
    const stored = await db
      .prepare('SELECT COUNT(*) AS n FROM verifications WHERE identifier = ?')
      .bind(`auth-state:${state}`)
      .first<{ n: number }>()
    expect(Number(stored?.n ?? 0)).toBe(1)
  }, 30000)

  test('completes the callback into users, accounts, and sessions and serves the session', async () => {
    const calls = stubGithubOauth()
    const { auth, db } = createTestAuth()

    const start = await startGithubSignIn(auth)
    expect(start.status).toBe(200)
    const state = new URL(((await start.json()) as { url: string }).url).searchParams.get('state')
    expect(state).toBeTruthy()
    // The database-backed state is paired with a signed state cookie set at sign-in;
    // the callback must present both, exactly as a browser would.
    const startCookies = start.headers.getSetCookie().map((cookie) => cookie.split(';')[0])
    expect(startCookies.length).toBeGreaterThan(0)

    const callback = await auth.handler(
      new Request(`${origin}/api/auth/callback/github?code=test-code&state=${state}`, {
        headers: { origin, cookie: startCookies.join('; ') }
      })
    )

    expect(callback.status).toBe(302)
    const tokenCall = calls.find((call) => call.url === 'https://github.com/login/oauth/access_token')
    expect(tokenCall?.method).toBe('POST')
    expect(tokenCall?.body).toContain('code=test-code')
    expect(tokenCall?.body).toContain('client_id=github-client-id')
    const userCall = calls.find((call) => call.url === 'https://api.github.com/user')
    expect(userCall?.authorization).toBe('Bearer gho_test')

    const cookies = callback.headers.getSetCookie().map((cookie) => cookie.split(';')[0])
    expect(cookies.some((cookie) => cookie.includes('session_token'))).toBe(true)
    expect(await countRows(db, 'users')).toBe(1)
    expect(await countRows(db, 'accounts')).toBe(1)
    expect(await countRows(db, 'sessions')).toBe(1)

    const sessionResponse = await auth.handler(
      new Request(`${origin}/api/auth/get-session`, { headers: { cookie: cookies.join('; ') } })
    )
    expect(sessionResponse.status).toBe(200)
    const session = (await sessionResponse.json()) as { user?: { email?: string } }
    expect(session.user?.email).toBe('octo@example.test')
  }, 30000)

  test('rate-limits sign-in through the D1 storage', async () => {
    const { auth } = createTestAuth()

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await startGithubSignIn(auth, '203.0.113.9')
      expect(response.status).toBe(200)
    }
    const limited = await startGithubSignIn(auth, '203.0.113.9')
    expect(limited.status).toBe(429)
    expect(limited.headers.get('x-retry-after')).toMatch(/^\d+$/)

    const otherCaller = await startGithubSignIn(auth, '203.0.113.10')
    expect(otherCaller.status).toBe(200)
  }, 30000)
})
