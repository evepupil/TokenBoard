import { describe, expect, test, vi } from 'vitest'
import { serverVersion } from '../../../lib/version'
import { GET } from './health'

describe('health route', () => {
  test('reports ok with the deployment version and stays uncacheable', async () => {
    const header = vi.fn()
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    // Empty env: no rate-limit bindings, so the health answer must say the edge path is off.
    const response = (await GET[0](
      healthContext({ header, json, env: {} }) as never,
      async () => undefined
    )) as Response

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      ok: true,
      name: 'TokenBoard',
      version: serverVersion,
      rateLimitEdge: false,
      // No DB binding: the probe cannot answer, which is distinct from "a step is pending".
      schema: { ready: null, pending: [] }
    })
    expect(header).toHaveBeenCalledWith('Cache-Control', 'no-store')
  })

  // The schema block is the deployment-side answer to "did the migration reach this
  // database": the upstream pipeline publishes code without running wrangler, so a merge can
  // go live against a database one migration behind.
  test('reports the live schema readiness from the database', async () => {
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    const appliedDb = probeDb(() => 1)
    const applied = (await GET[0](
      healthContext({
        header: vi.fn(),
        json,
        env: { DB: appliedDb, RATE_LIMIT_120: permissiveLimiter(), RATE_LIMIT_300: permissiveLimiter() }
      }) as never,
      async () => undefined
    )) as Response
    await expect(applied.json()).resolves.toMatchObject({ schema: { ready: true, pending: [] } })

    // `daily_usage_summary` is the step's second column: the first can exist while the step
    // is still incomplete, and the probe must report the step, not the column.
    const partialDb = probeDb((sql) => (sql.includes('daily_usage_summary') ? 0 : 1))
    const partial = (await GET[0](
      healthContext({
        header: vi.fn(),
        json,
        env: { DB: partialDb, RATE_LIMIT_120: permissiveLimiter(), RATE_LIMIT_300: permissiveLimiter() }
      }) as never,
      async () => undefined
    )) as Response
    await expect(partial.json()).resolves.toMatchObject({
      schema: { ready: false, pending: ['0042_unpriced_cost_marker'] }
    })
  })

  // The schema block costs two D1 reads per request and the endpoint is anonymous, so
  // without a ceiling anyone could turn health checks into unbounded reads.
  test('caps the anonymous reads the schema probe costs', async () => {
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    const limiter = { limit: async () => ({ success: false }) }
    const response = (await GET[0](
      healthContext({
        header: vi.fn(),
        json,
        req: { raw: { headers: new Headers({ 'cf-connecting-ip': '203.0.113.7' }) } },
        env: { RATE_LIMIT_120: limiter, RATE_LIMIT_300: limiter, DB: probeDb(() => 1) }
      }) as never,
      async () => undefined
    )) as Response

    expect(response.status).toBe(429)
  })

  // The bindings are the difference between the edge ceilings and the pre-migration D1
  // counter; a config missing them deploys cleanly and silently falls back, so health has to
  // be the place that tells the two deployments apart.
  test('reports whether the edge rate-limit bindings are configured', async () => {
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    const limiter = { limit: async () => ({ success: true }) }
    const response = (await GET[0](
      healthContext({ header: vi.fn(), json, env: { RATE_LIMIT_120: limiter, RATE_LIMIT_300: limiter } }) as never,
      async () => undefined
    )) as Response

    await expect(response.json()).resolves.toMatchObject({ rateLimitEdge: true })
  })
})

// The edge binding answers the ceiling without touching the database, which is what a real
// deployment does; the fake database only has to serve the probe.
function permissiveLimiter() {
  return { limit: async () => ({ success: true }) }
}

// The route reads the client address for its ceiling, so every fake context carries the
// request headers the limiter looks at.
function healthContext(parts: Record<string, unknown>) {
  return { req: { raw: { headers: new Headers() } }, ...parts }
}

function probeDb(okFor: (sql: string) => number) {
  return {
    prepare(sql: string) {
      return {
        bind() {
          return {
            async first() {
              return { ok: okFor(sql) }
            }
          }
        }
      }
    }
  } as unknown as D1Database
}
