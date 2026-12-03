import { afterEach, describe, expect, test, vi } from 'vitest'
import { ApiError } from '../../lib/errors'
import {
  MODEL_PRICING_CLIENT_CACHE_CONTROL,
  MODEL_PRICING_WORKER_CACHE_CONTROL,
  createCachedModelPricingResponse,
  createModelPricingResponse
} from './http'
import { getModelPricing } from './service'

// The rejection and hit paths below must never reach the catalogue, so the service is replaced
// with a spy that answers nothing useful; the assertions are on whether it was called at all.
vi.mock('./service', () => ({ getModelPricing: vi.fn() }))

const mockedGetModelPricing = vi.mocked(getModelPricing)

const originalCaches = globalThis.caches

// A success carries the catalogue's own cache policy, but a failure is not a cacheable
// representation of the catalogue at all. Caching the 503 that a transient upstream problem
// produces would turn a momentary fault into a sustained one for as long as the entry lives,
// and the same applies to a 400 for a malformed query. The validation path is reachable
// without a database, so the invalid-limit case pins the behaviour.
describe('model pricing error responses', () => {
  const db = {} as D1Database

  test('does not let an error response inherit the catalogue cache policy', async () => {
    const response = await createModelPricingResponse({
      db,
      searchParams: new URLSearchParams({ limit: '0' })
    })

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('cache-control')).not.toBe(MODEL_PRICING_CLIENT_CACHE_CONTROL)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'BAD_REQUEST' } })
  })

  test('rejects a non-numeric limit the same way', async () => {
    const response = await createModelPricingResponse({
      db,
      searchParams: new URLSearchParams({ limit: 'abc' })
    })

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
  })
})

// The zone the app is deployed on rewrites a short positive `max-age` to the four-hour
// Browser Cache TTL, so the previous `max-age=60` reached clients as `max-age=14400`.
// `max-age=0, must-revalidate` is passed through untouched — the same policy the public
// cards already ship with — and the generation-bound ETag turns the revalidation into a 304.
describe('model pricing cache policy', () => {
  test('tells clients to revalidate rather than accept a rewritten lifetime', () => {
    expect(MODEL_PRICING_CLIENT_CACHE_CONTROL).toBe('public, max-age=0, must-revalidate')
    // A positive max-age is exactly what the zone overrides, so it must not come back.
    expect(MODEL_PRICING_CLIENT_CACHE_CONTROL).not.toMatch(/max-age=(?!0\b)\d+/)
  })

  test('keeps the Worker cache entry separate from what the client is told', () => {
    // One constant for both would mean either an edge entry that expires immediately or a
    // client told a lifetime this code never chose.
    expect(MODEL_PRICING_WORKER_CACHE_CONTROL).not.toBe(MODEL_PRICING_CLIENT_CACHE_CONTROL)
    expect(MODEL_PRICING_WORKER_CACHE_CONTROL).toContain('max-age=300')
  })
})

// The anonymous ceiling is placed inside this function, after the cache lookup: a hit reads no
// rows, so charging it would spend the caller's budget on the response the cache exists to make
// free. A miss still pays the ceiling before any catalogue read.
describe('cached catalogue rate limiting', () => {
  afterEach(() => {
    globalThis.caches = originalCaches
    mockedGetModelPricing.mockReset()
  })

  test('charges a miss before the catalogue is read', async () => {
    installEmptyCache()
    mockedGetModelPricing.mockResolvedValue({ state: null, models: [], nextCursor: null } as never)
    const rateLimit = vi.fn(async () => {})

    const response = await createCachedModelPricingResponse({
      db: {} as D1Database,
      url: new URL('https://tokenboard.example/api/public/model-pricing'),
      rateLimit
    })

    expect(response.status).toBe(200)
    expect(rateLimit).toHaveBeenCalledOnce()
    expect(mockedGetModelPricing).toHaveBeenCalledOnce()
  })

  test('answers a cache hit without charging or reading the catalogue', async () => {
    globalThis.caches = {
      default: {
        match: vi.fn(async () =>
          Response.json(
            { models: [], nextCursor: null },
            { headers: { 'cache-control': MODEL_PRICING_WORKER_CACHE_CONTROL } }
          )
        ),
        put: vi.fn(async () => undefined)
      }
    } as unknown as CacheStorage
    const rateLimit = vi.fn(async () => {})

    const response = await createCachedModelPricingResponse({
      db: {} as D1Database,
      url: new URL('https://tokenboard.example/api/public/model-pricing'),
      rateLimit
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe(MODEL_PRICING_CLIENT_CACHE_CONTROL)
    expect(rateLimit).not.toHaveBeenCalled()
    expect(mockedGetModelPricing).not.toHaveBeenCalled()
  })

  test('renders a ceiling rejection as an uncacheable 429 without reading the catalogue', async () => {
    installEmptyCache()
    const rateLimit = vi.fn(async () => {
      throw new ApiError('RATE_LIMITED', 'Too many requests', 429, { 'Retry-After': '30' })
    })

    const response = await createCachedModelPricingResponse({
      db: {} as D1Database,
      url: new URL('https://tokenboard.example/api/public/model-pricing'),
      rateLimit
    })

    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('30')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(mockedGetModelPricing).not.toHaveBeenCalled()
  })
})

function installEmptyCache() {
  globalThis.caches = {
    default: {
      match: vi.fn(async () => undefined),
      put: vi.fn(async () => undefined)
    }
  } as unknown as CacheStorage
}
