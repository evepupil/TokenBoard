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
      schema: { ready: null, pending: [] },
      // Same for the pricing sync: no database means no answer, not a healthy one.
      modelPricing: {
        enabled: false,
        status: 'unknown',
        lastSuccessAt: null,
        modelCount: null,
        hoursSinceSuccess: null
      }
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

  // The ceiling stays on the edge binding: the D1 fallback would write to the very database
  // this endpoint reports on, so a health check would become a write path.
  test('the ceiling never writes to the database it reports on', async () => {
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    const written: string[] = []
    const recordingDb = {
      prepare(sql: string) {
        if (/^\s*INSERT/i.test(sql)) written.push(sql)
        return probeDb(() => 1).prepare(sql)
      }
    } as unknown as D1Database
    // The configuration the reviewer named: a database but no edge bindings. The D1 counter
    // fallback would write the counter row here.
    const response = (await GET[0](
      healthContext({ header: vi.fn(), json, env: { DB: recordingDb } }) as never,
      async () => undefined
    )) as Response

    expect(response.status).toBe(200)
    expect(written).toEqual([])
  })

  // A database that is down is exactly what the endpoint has to report: the answer is
  // "cannot tell", not a 500 from the limiter's own counter.
  test('answers "cannot tell" when the database is unreachable', async () => {
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    const brokenDb = {
      prepare() {
        throw new Error('D1_ERROR: network')
      }
    } as unknown as D1Database
    const response = (await GET[0](
      healthContext({ header: vi.fn(), json, env: { DB: brokenDb } }) as never,
      async () => undefined
    )) as Response

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ schema: { ready: null, pending: [] } })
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

  // The December 2026 outage left no signal a monitor could read: a console.error on the cron
  // path and a `status` column nothing queried, for roughly nine days (private deployment
  // 2026-12-19T23:30:54Z, public 2026-12-20T06:00:02Z, measured to 2026-12-29T00:00Z).
  // This block is the surface a monitor can poll -- polling is still on the reader.
  test('reports model pricing sync age', async () => {
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    const db = stateAwareDb({
      status: 'success',
      sourceUrl: 'https://models.dev/api.json',
      lastStartedAt: '2026-12-29T00:17:00.000Z',
      lastSuccessAt: '2026-12-27T00:00:00.000Z',
      lastFailureAt: null,
      lastSourceUpdatedAt: '2026-12-26',
      modelCount: 10_431,
      activeGeneration: 'generation-one',
      lastError: null,
      updatedAt: '2026-12-29T00:17:00.000Z'
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      // 48h17m, not a round 48: an exact-hour fixture would pass with no rounding at all.
      vi.setSystemTime(new Date('2026-12-29T00:17:00.000Z'))
      const response = (await GET[0](
        healthContext({
          header: vi.fn(),
          json,
          env: {
            DB: db,
            RATE_LIMIT_120: permissiveLimiter(),
            RATE_LIMIT_300: permissiveLimiter(),
            TOKENBOARD_MODEL_PRICING_SYNC_ENABLED: 'true'
          }
        }) as never,
        async () => undefined
      )) as Response

      // Whole-block equality, not a subset: this endpoint is anonymous, so every field added here
      // later has to be a deliberate act rather than something a `toMatchObject` absorbed silently.
      const body = (await response.json()) as { modelPricing: Record<string, unknown> }
      expect(body.modelPricing).toEqual({
        enabled: true,
        status: 'success',
        lastSuccessAt: '2026-12-27T00:00:00.000Z',
        modelCount: 10_431,
        hoursSinceSuccess: 48.28
      })
    } finally {
      vi.useRealTimers()
    }
  })

  // A row whose success column is empty is the never-succeeded shape, and it is exactly the case
  // the alert criterion's `hoursSinceSuccess === null` branch exists for. It has to be reported,
  // not swallowed: the status still comes from the row, the age is unknown.
  test('reports an unknown age for a row that has never succeeded', async () => {
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    const db = stateAwareDb({
      status: 'running',
      sourceUrl: 'https://models.dev/api.json',
      lastStartedAt: '2026-12-29T00:00:00.000Z',
      lastSuccessAt: null,
      lastFailureAt: null,
      lastSourceUpdatedAt: null,
      modelCount: 0,
      activeGeneration: null,
      lastError: null,
      updatedAt: '2026-12-29T00:00:00.000Z'
    })

    const response = (await GET[0](
      healthContext({
        header: vi.fn(),
        json,
        env: {
          DB: db,
          RATE_LIMIT_120: permissiveLimiter(),
          RATE_LIMIT_300: permissiveLimiter(),
          TOKENBOARD_MODEL_PRICING_SYNC_ENABLED: 'true'
        }
      }) as never,
      async () => undefined
    )) as Response

    expect(response.status).toBe(200)
    const body = (await response.json()) as { modelPricing: Record<string, unknown> }
    expect(body.modelPricing).toEqual({
      enabled: true,
      status: 'running',
      lastSuccessAt: null,
      modelCount: 0,
      hoursSinceSuccess: null
    })
  })

  // A future-dated success timestamp (clock skew) yields a negative age, and `negative > 48` is
  // false forever: the alert would go silent precisely when the clock is untrustworthy. Reporting
  // "this age is not usable" routes it into the same branch as never-ran. Clamping to 0 instead
  // would read a broken clock as "synced a moment ago".
  test('reports an unusable age for a future-dated success timestamp', async () => {
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    const db = stateAwareDb({
      status: 'success',
      sourceUrl: 'https://models.dev/api.json',
      lastStartedAt: '2026-12-29T00:00:00.000Z',
      lastSuccessAt: '2026-12-31T00:00:00.000Z',
      lastFailureAt: null,
      lastSourceUpdatedAt: null,
      modelCount: 10_431,
      activeGeneration: 'generation-one',
      lastError: null,
      updatedAt: '2026-12-29T00:00:00.000Z'
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'))
      const response = (await GET[0](
        healthContext({
          header: vi.fn(),
          json,
          env: {
            DB: db,
            RATE_LIMIT_120: permissiveLimiter(),
            RATE_LIMIT_300: permissiveLimiter(),
            TOKENBOARD_MODEL_PRICING_SYNC_ENABLED: 'true'
          }
        }) as never,
        async () => undefined
      )) as Response

      const body = (await response.json()) as { modelPricing: Record<string, unknown> }
      expect(body.modelPricing.hoursSinceSuccess).toBeNull()
      expect(body.modelPricing.status).toBe('success')
      // The alert criterion fires on this row: null is a trigger, not a pass.
      const enabled = body.modelPricing.enabled === true
      const age = body.modelPricing.hoursSinceSuccess
      expect(enabled && (age === null || Number(age) > 48)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  // A deployment that switched the sync off on purpose must not read as a broken sync, and a
  // failed one must not read as healthy: `status` and `enabled` are the two halves of that.
  test('never reports model pricing sync failures as healthy', async () => {
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    const db = stateAwareDb({
      status: 'failed',
      sourceUrl: 'https://models.dev/api.json',
      lastStartedAt: '2026-12-29T00:00:00.000Z',
      lastSuccessAt: '2026-12-19T23:30:00.000Z',
      lastFailureAt: '2026-12-29T00:00:00.000Z',
      lastSourceUpdatedAt: '2026-12-19',
      modelCount: 9_904,
      activeGeneration: 'generation-one',
      lastError: 'Model pricing source returned 10431 models; refusing the catalogue',
      updatedAt: '2026-12-29T00:00:00.000Z'
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      // Pinned so the age is exact: 2026-12-19T23:30 -> 2026-12-29T00:00 is 216.5 hours.
      vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'))
      const response = (await GET[0](
        healthContext({
          header: vi.fn(),
          json,
          env: {
            DB: db,
            RATE_LIMIT_120: permissiveLimiter(),
            RATE_LIMIT_300: permissiveLimiter(),
            TOKENBOARD_MODEL_PRICING_SYNC_ENABLED: 'true'
          }
        }) as never,
        async () => undefined
      )) as Response
      const body = (await response.json()) as { modelPricing: Record<string, unknown> }

      expect(response.status).toBe(200)
      expect(body.modelPricing).toEqual({
        enabled: true,
        status: 'failed',
        lastSuccessAt: '2026-12-19T23:30:00.000Z',
        modelCount: 9_904,
        hoursSinceSuccess: 216.5
      })
    } finally {
      vi.useRealTimers()
    }
  })

  // The endpoint is anonymous. The stored failure text carries the upstream URL and a response
  // excerpt, so it is reported as a status only, never as a message.
  test('model pricing diagnostics never leak the stored error text', async () => {
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    const db = stateAwareDb({
      status: 'failed',
      sourceUrl: 'https://models.dev/api.json',
      lastStartedAt: '2026-12-29T00:00:00.000Z',
      lastSuccessAt: '2026-12-19T23:30:00.000Z',
      lastFailureAt: '2026-12-29T00:00:00.000Z',
      lastSourceUpdatedAt: null,
      modelCount: 9_904,
      activeGeneration: null,
      lastError: 'synthetic-marker-do-not-leak',
      updatedAt: '2026-12-29T00:00:00.000Z'
    })
    const response = (await GET[0](
      healthContext({
        header: vi.fn(),
        json,
        env: { DB: db, RATE_LIMIT_120: permissiveLimiter(), RATE_LIMIT_300: permissiveLimiter() }
      }) as never,
      async () => undefined
    )) as Response
    const body = (await response.json()) as { modelPricing: Record<string, unknown> }

    expect(body.modelPricing.status).toBe('failed')
    expect(JSON.stringify(body)).not.toContain('synthetic-marker-do-not-leak')
  })

  // Every way the diagnostic can fail to answer — no row, no binding, a database that throws —
  // has to come back as "unknown" with a 200, because the endpoint exists to report uncertainty
  // rather than to become the outage it is asked about.
  test('answers unknown model pricing diagnostics without a usable state row', async () => {
    const cases: Array<{ label: string; env: Record<string, unknown> }> = [
      { label: 'no state row', env: { DB: stateAwareDb(null) } },
      { label: 'no DB binding', env: {} },
      {
        label: 'state read throws',
        env: {
          DB: {
            prepare() {
              throw new Error('D1_ERROR: cannot read model_pricing_sync_state')
            }
          } as unknown as D1Database
        }
      }
    ]

    for (const testCase of cases) {
      const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
      const response = (await GET[0](
        healthContext({
          header: vi.fn(),
          json,
          env: { RATE_LIMIT_120: permissiveLimiter(), RATE_LIMIT_300: permissiveLimiter(), ...testCase.env }
        }) as never,
        async () => undefined
      )) as Response
      const body = (await response.json()) as { modelPricing: Record<string, unknown> }

      expect(response.status, `HTTP status for ${testCase.label}`).toBe(200)
      expect(body.modelPricing.status).toBe('unknown')
      expect(body.modelPricing.hoursSinceSuccess).toBeNull()
      expect(body.modelPricing.modelCount).toBeNull()
      expect(body.modelPricing.lastSuccessAt).toBeNull()
    }
  })
})

// Serves the schema probe and the pricing state read from one fake database: the probe asks
// `pragma_table_info`, the state read selects from `model_pricing_sync_state`.
function stateAwareDb(stateRow: Record<string, unknown> | null) {
  return {
    prepare(sql: string) {
      return {
        bind() {
          return {
            async first() {
              if (sql.includes('model_pricing_sync_state')) return stateRow
              return { ok: 1 }
            },
            async run() {
              return { success: true, meta: { changes: 0 } }
            }
          }
        }
      }
    }
  } as unknown as D1Database
}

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
