import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
// @ts-expect-error The executable route checker is intentionally JavaScript.
import * as routeChecker from './scripts/check-production-route.mjs'

const { findAccessibleZone, readProductionRoute, stripJsonc, verifyProductionRoute, wranglerAuthPaths } = routeChecker

describe('production route preflight', () => {
  test('preserves comma-like text inside JSONC strings while removing structural trailing commas', () => {
    const parsed = JSON.parse(stripJsonc('{"note":"keep, } and , ]","items":[1,],}'))

    expect(parsed).toEqual({ note: 'keep, } and , ]', items: [1] })
  })

  test('reads the enabled custom domain from JSONC', () => {
    const fixture = createProductionRouteFixture()
    try {
      expect(readProductionRoute(fixture.path)).toBe('tokenboard.chaosyn.com')
    } finally {
      fixture.cleanup()
    }
  })

  test.each(['tokenboard..chaosyn.com', '-tokenboard.chaosyn.com', 'tokenboard-.chaosyn.com', 'tokenboard.chaosyn..'])(
    'rejects invalid custom domain hostnames: %s',
    (pattern) => {
      const fixture = createProductionRouteFixture(pattern)
      try {
        expect(() => readProductionRoute(fixture.path)).toThrow('Production custom domain route is invalid')
      } finally {
        fixture.cleanup()
      }
    }
  )

  test('accepts one optional trailing dot in a custom domain hostname', () => {
    const fixture = createProductionRouteFixture('tokenboard.chaosyn.com.')
    try {
      expect(readProductionRoute(fixture.path)).toBe('tokenboard.chaosyn.com')
    } finally {
      fixture.cleanup()
    }
  })

  test('rejects unterminated JSONC block comments', () => {
    expect(() => stripJsonc('/* missing terminator')).toThrow('Unterminated JSONC block comment')
  })

  test('matches the accessible parent zone without exposing credentials', async () => {
    const requested: string[] = []
    const zone = await findAccessibleZone(
      'tokenboard.chaosyn.com',
      'test-token',
      async (url: RequestInfo | URL, init?: RequestInit) => {
        requested.push(`${url} ${new Headers(init?.headers).get('authorization') ?? ''}`)
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            result: [{ id: 'zone-1', name: 'chaosyn.com', status: 'active' }]
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' }
          }
        )
      }
    )

    expect(zone).toEqual({ id: 'zone-1', name: 'chaosyn.com', status: 'active' })
    expect(requested[0]).toContain('name=tokenboard.chaosyn.com')
    expect(requested[0]).toContain('Bearer test-token')
  })

  test('fails closed when the current credentials cannot access any parent zone', async () => {
    const fixture = createProductionRouteFixture()
    try {
      await expect(
        verifyProductionRoute({
          configPath: fixture.path,
          token: 'test-token',
          fetcher: async () =>
            new Response(JSON.stringify({ success: true, errors: [], result: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
        })
      ).rejects.toThrow('is not accessible')
    } finally {
      fixture.cleanup()
    }
  })

  test('rejects Cloudflare authentication failures', async () => {
    await expect(
      findAccessibleZone('tokenboard.chaosyn.com', 'test-token', async () => new Response('{}', { status: 403 }))
    ).rejects.toThrow('credentials were rejected')
  })
})

// The preflight reads the oauth token from wherever wrangler would have written it. Getting
// this wrong fails closed — the deploy refuses to start even though `wrangler login` succeeded —
// so the search has to mirror wrangler's own resolution.
describe('wrangler auth file resolution', () => {
  const noneDirectory = () => false

  test('honours XDG_CONFIG_HOME, which wrangler reads but this script used to skip', () => {
    const paths = wranglerAuthPaths(
      { XDG_CONFIG_HOME: '/custom/xdg' },
      { home: '/home/me', isDirectory: noneDirectory }
    )

    expect(paths).toContain('/custom/xdg/.wrangler/config/default.toml')
  })

  test('falls back to the macOS config directory when XDG_CONFIG_HOME is unset', () => {
    const paths = wranglerAuthPaths({}, { home: '/Users/me', platform: 'darwin', isDirectory: noneDirectory })

    expect(paths).toContain('/Users/me/Library/Preferences/.wrangler/config/default.toml')
  })

  test('falls back to ~/.config on Linux', () => {
    const paths = wranglerAuthPaths({}, { home: '/home/me', platform: 'linux', isDirectory: noneDirectory })

    expect(paths).toContain('/home/me/.config/.wrangler/config/default.toml')
  })

  // wrangler prefers the legacy `~/.wrangler` directory whenever it exists, so the search has to
  // cover it before the XDG-derived paths or a login from an older install would be missed.
  test('searches the legacy ~/.wrangler directory when it exists', () => {
    const paths = wranglerAuthPaths(
      { XDG_CONFIG_HOME: '/custom/xdg' },
      { home: '/home/me', platform: 'linux', isDirectory: (path: string) => path === '/home/me/.wrangler' }
    )

    expect(paths.indexOf('/home/me/.wrangler/config/default.toml')).toBeLessThan(
      paths.indexOf('/custom/xdg/.wrangler/config/default.toml')
    )
  })

  test('every candidate is an absolute path ending in the auth file name', () => {
    const paths = wranglerAuthPaths(
      { XDG_CONFIG_HOME: '/custom/xdg' },
      { home: '/home/me', isDirectory: noneDirectory }
    )

    for (const path of paths) {
      expect(path.startsWith('/')).toBe(true)
      expect(path.endsWith('/config/default.toml')).toBe(true)
    }
  })

  test('returns no duplicates', () => {
    const paths = wranglerAuthPaths(
      { XDG_CONFIG_HOME: '/home/me/.config' },
      { home: '/home/me', platform: 'linux', isDirectory: noneDirectory }
    )

    expect(new Set(paths).size).toBe(paths.length)
  })
})

function createProductionRouteFixture(pattern = 'tokenboard.chaosyn.com') {
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-production-route-'))
  const path = join(directory, 'wrangler.production.jsonc')
  writeFileSync(
    path,
    `{
  // The test only needs the route fields consumed by the preflight checker.
  "routes": [{ "pattern": "${pattern}", "custom_domain": true }]
}
`
  )
  return {
    path,
    cleanup: () => rmSync(directory, { recursive: true, force: true })
  }
}

// The checker is a deploy gate: `deploy.mjs` reads its exit status and publishes on success, so
// an entry guard that misses a symlinked invocation would skip the preflight and report success.
// A bare `resolve()` compare does exactly that — it does not follow symlinks while Node resolves
// `import.meta.url` through them. Run the file through a symlink and assert it still executes.
describe('production route preflight entry guard', () => {
  test('runs when reached through a symlinked path', () => {
    const directory = mkdtempSync(join(tmpdir(), 'tokenboard-route-symlink-'))
    try {
      const config = join(directory, 'wrangler.production.jsonc')
      writeFileSync(
        config,
        JSON.stringify({ routes: [{ pattern: 'tokenboard.example.com', custom_domain: true }] })
      )
      const link = join(directory, 'check-linked.mjs')
      symlinkSync(fileURLToPath(new URL('./scripts/check-production-route.mjs', import.meta.url)), link)

      // The repository does not carry a production config in CI, so point the checker at a
      // temporary one; without it the run stops at config resolution and never reaches the
      // credential branch this test means to exercise.
      const result = spawnSync(process.execPath, [link], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { PATH: process.env.PATH, HOME: directory, TOKENBOARD_WRANGLER_CONFIG: config }
      })

      // No Cloudflare credentials in a test environment, so the real check fails and exits
      // non-zero — the point is that it ran at all, rather than exiting 0 having done nothing.
      expect(result.status).not.toBe(0)
      expect(`${result.stdout}${result.stderr}`).toContain('Cloudflare')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
