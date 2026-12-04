import { describe, expect, test, vi } from 'vitest'
import { serverVersion } from '../../../lib/version'
import { GET } from './health'

describe('health route', () => {
  test('reports ok with the deployment version and stays uncacheable', async () => {
    const header = vi.fn()
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    // Empty env: no rate-limit bindings, so the health answer must say the edge path is off.
    const response = (await GET[0]({ header, json, env: {} } as never, async () => undefined)) as Response

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      ok: true,
      name: 'TokenBoard',
      version: serverVersion,
      rateLimitEdge: false
    })
    expect(header).toHaveBeenCalledWith('Cache-Control', 'no-store')
  })

  // The bindings are the difference between the edge ceilings and the pre-migration D1
  // counter; a config missing them deploys cleanly and silently falls back, so health has to
  // be the place that tells the two deployments apart.
  test('reports whether the edge rate-limit bindings are configured', async () => {
    const json = vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    const limiter = { limit: async () => ({ success: true }) }
    const response = (await GET[0](
      { header: vi.fn(), json, env: { RATE_LIMIT_120: limiter, RATE_LIMIT_300: limiter } } as never,
      async () => undefined
    )) as Response

    await expect(response.json()).resolves.toMatchObject({ rateLimitEdge: true })
  })
})
