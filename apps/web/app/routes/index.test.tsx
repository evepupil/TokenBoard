import { renderToString } from 'hono/jsx/dom/server'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { getOptionalUser } from '../features/auth/middleware'
import { costUnavailableSourceNames } from '../features/usage/source-format'
import handler from './index'

vi.mock('../features/auth/middleware', () => ({
  getOptionalUser: vi.fn()
}))

// The real renderer, counted: the specimen cards are built on the first landing render and
// reused, not rebuilt per request.
vi.mock('../features/public-card/svg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../features/public-card/svg')>()
  return { renderUsageCardSvg: vi.fn(actual.renderUsageCardSvg) }
})

const mockedGetOptionalUser = vi.mocked(getOptionalUser)

describe('home route', () => {
  beforeEach(() => {
    mockedGetOptionalUser.mockReset()
  })

  test('redirects authenticated users to the dashboard', async () => {
    mockedGetOptionalUser.mockResolvedValue({ id: 'user_1', email: 'user@example.com' } as never)

    const response = (await handler[0](homeContext() as never, async () => undefined)) as Response

    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/dashboard')
  })

  // The page reads the session to decide between the marketing copy and a redirect to the
  // dashboard, so a shared browser cache must not replay either branch to the next visitor.
  test('does not let the page be cached', async () => {
    mockedGetOptionalUser.mockResolvedValue(null)

    const response = (await handler[0](homeContext() as never, async () => undefined)) as Response

    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  // The specimens render from a fixed input and the page is no-store, so building them per
  // request wasted CPU; building them at module scope would charge every isolate's startup.
  // They are built on the first landing render and reused, not rebuilt per request. The fresh
  // module graph makes the counterfactual real: an eager module-scope build would show three
  // renders before the first request, and a per-request build would show six after the second.
  test('builds the specimen cards once and reuses them', async () => {
    vi.resetModules()
    // The svg module mock is shared across module graphs, so its counter must be cleared before
    // the fresh route module is imported — otherwise an eager build at import time would be
    // indistinguishable from a build during the first render.
    const freshSvg = await import('../features/public-card/svg')
    const renderSpy = vi.mocked(freshSvg.renderUsageCardSvg)
    renderSpy.mockClear()

    const freshHandler = (await import('./index')).default
    const freshAuth = await import('../features/auth/middleware')
    vi.mocked(freshAuth.getOptionalUser).mockResolvedValue(null)

    expect(renderSpy).not.toHaveBeenCalled()

    const response = (await freshHandler[0](homeContext() as never, async () => undefined)) as Response
    expect(renderSpy).toHaveBeenCalledTimes(3)

    const html = await response.text()
    expect(html).toContain('data:image/svg+xml')

    await freshHandler[0](homeContext() as never, async () => undefined)
    expect(renderSpy).toHaveBeenCalledTimes(3)
  })

  test('keeps hero copy wrapped inside narrow mobile viewports', async () => {
    mockedGetOptionalUser.mockResolvedValue(null)

    const response = (await handler[0](homeContext() as never, async () => undefined)) as Response
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(html).toContain('grid-cols-[minmax(0,1fr)]')
    expect(html).toContain('lg:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)]')
    expect(html).toContain('relative z-10 min-w-0')
    expect(html).toContain('relative z-10 min-w-0 max-w-full overflow-hidden')
    expect(html).toContain('flex flex-wrap justify-between gap-2')
    expect(html).toContain('[overflow-wrap:anywhere] sm:max-w-4xl')
    expect(html).toContain('[overflow-wrap:anywhere] sm:max-w-2xl')
  })

  // The cost paragraph must name whatever the shared contract declares unavailable. A written-out
  // list would still print DeepSeek Harness here after the server widened the set, and the page
  // would then promise a label the surfaces no longer render.
  test('names the cost-unavailable sources from the shared contract', async () => {
    mockedGetOptionalUser.mockResolvedValue(null)

    const response = (await handler[0](homeContext() as never, async () => undefined)) as Response
    const html = await response.text()

    const listed = html.match(/对于 (.*?) 等不提供官方费用的来源/)?.[1]
    // Both pins below compare the rendered value: they catch the set going stale (DeepSeek Harness
    // back in the list, or the sentence dropped) and they catch the contract moving while this
    // expectation was not updated. Neither one catches the *shape* — a page that hand-wrote
    // `Antigravity、Grok Build` passes both, and would keep passing after a later widening. The
    // sentinel test below is what guards against that.
    expect(listed).toBe('Antigravity、Grok Build')
    expect(listed).toBe(costUnavailableSourceNames().join('、'))
    // The widening landed on a fixed release, so this is a historical anchor: `v0.6.0` stays a
    // literal. Rendering it from `serverVersion` would rewrite the sentence on the next behaviour
    // deploy and turn it into a false date, silently and away from every version gate.
    expect(html).toContain('DeepSeek Harness 自服务端 v0.6.0')
  })

  // Structural half of the guard above: render the route against a contract that returns a set no
  // hand-written copy could contain, and require the paragraph to follow it. Hardcoding the source
  // list here keeps printing the old names and fails, which the value pins above cannot see.
  test('renders the source list from the contract rather than written-out copy', async () => {
    vi.resetModules()
    vi.doMock('../features/usage/source-format', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../features/usage/source-format')>()
      return { ...actual, costUnavailableSourceNames: () => ['Zephyr Watch'] }
    })

    try {
      const freshHandler = (await import('./index')).default
      const freshAuth = await import('../features/auth/middleware')
      vi.mocked(freshAuth.getOptionalUser).mockResolvedValue(null)

      const response = (await freshHandler[0](homeContext() as never, async () => undefined)) as Response
      const html = await response.text()

      expect(html.match(/对于 (.*?) 等不提供官方费用的来源/)?.[1]).toBe('Zephyr Watch')
    } finally {
      vi.doUnmock('../features/usage/source-format')
      vi.resetModules()
    }
  })
})

function homeContext() {
  const headers = new Headers()
  return {
    header: (name: string, value: string) => {
      headers.set(name, value)
    },
    render: vi.fn(async (body: unknown) => new Response(await renderToString(body as never), { headers })),
    redirect: vi.fn((location: string, status = 302) => new Response(null, { status, headers: { location } }))
  }
}
