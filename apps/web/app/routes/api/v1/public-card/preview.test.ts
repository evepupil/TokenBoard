import { beforeEach, describe, expect, test, vi } from 'vitest'
import { requireSessionUser } from '../../../../features/auth/middleware'
import { ApiError } from '../../../../lib/errors'
import { enforceRequestRateLimit, writeRateLimitPolicies } from '../../../../lib/rate-limit'
import { POST } from './preview'

vi.mock('../../../../features/auth/middleware', () => ({
  requireSessionUser: vi.fn()
}))

// Every request costs a session lookup and a full SVG render, so the route charges a
// per-user ceiling before reading the body. Without it a signed-in user could drive the
// renderer unbounded.
vi.mock('../../../../lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/rate-limit')>()),
  enforceRequestRateLimit: vi.fn()
}))

const mockedRequireSessionUser = vi.mocked(requireSessionUser)
const mockedEnforceRequestRateLimit = vi.mocked(enforceRequestRateLimit)

function postRequest(payload: unknown) {
  return new Request('https://tokenboard.example/api/v1/public-card/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  })
}

describe('public card preview route', () => {
  beforeEach(() => {
    mockedRequireSessionUser.mockReset()
    mockedEnforceRequestRateLimit.mockReset()
    mockedEnforceRequestRateLimit.mockResolvedValue({ limit: 240, remaining: 239, resetAt: '2026-04-29T00:01:00.000Z' })
  })

  test('renders an authenticated no-store SVG preview without profile writes', async () => {
    const db = {
      prepare: vi.fn(() => {
        throw new Error('DB should not be queried')
      })
    }
    const context = {
      env: { DB: db },
      req: {
        raw: postRequest({
          displayName: 'Preview <User>',
          publicUrl: 'https://tokenboard.example/api/public/preview.svg',
          config: {
            language: 'en',
            theme: 'light',
            title: 'Usage <script>',
            subtitle: 'Public "preview"',
            metrics: ['todayTokensWithoutCacheRead', 'todayCost']
          }
        })
      }
    }

    mockedRequireSessionUser.mockResolvedValue({ id: 'user_1' } as never)

    const response = (await POST[0](context as never, async () => undefined)) as Response
    const svg = await response.text()

    expect(mockedRequireSessionUser).toHaveBeenCalledWith(context)
    expect(mockedEnforceRequestRateLimit).toHaveBeenCalledWith(context.env, {
      policy: expect.objectContaining(writeRateLimitPolicies.publicCardPreview),
      subject: { kind: 'user', value: 'user_1' }
    })
    expect(db.prepare).not.toHaveBeenCalled()
    expect(response.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(svg).toContain('Today No Cache Read')
    expect(svg).toContain('860')
    expect(svg).toContain('Usage &lt;script&gt;')
    expect(svg).toContain('Public &quot;preview&quot;')
    expect(svg).not.toContain('<script>')
  })

  test('rejects a non-string display name instead of coercing it', async () => {
    const context = {
      env: { DB: {} },
      req: { raw: postRequest({ displayName: { nested: true } }) },
      json: vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    }
    mockedRequireSessionUser.mockResolvedValue({ id: 'user_1' } as never)

    const response = (await POST[0](context as never, async () => undefined)) as Response

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: { code: 'BAD_REQUEST', message: 'Invalid request' } })
  })

  test('rejects a body whose config is not an object', async () => {
    const context = {
      env: { DB: {} },
      req: { raw: postRequest({ config: 'not-an-object' }) },
      json: vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    }
    mockedRequireSessionUser.mockResolvedValue({ id: 'user_1' } as never)

    const response = (await POST[0](context as never, async () => undefined)) as Response

    expect(response.status).toBe(400)
  })

  // The body is capped before parsing: a client that declares an over-limit size is
  // refused from the header alone, and one that understates it is cut off while
  // streaming — neither gets to materialise the platform body limit in memory.
  test('rejects an oversized body from its Content-Length before parsing', async () => {
    const context = {
      env: { DB: {} },
      req: {
        raw: new Request('https://tokenboard.example/api/v1/public-card/preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': String(16 * 1024 + 1) },
          body: '{}'
        })
      },
      json: vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    }
    mockedRequireSessionUser.mockResolvedValue({ id: 'user_1' } as never)

    const response = (await POST[0](context as never, async () => undefined)) as Response

    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' }
    })
  })

  test('rejects a rate-limited user before parsing the body', async () => {
    // A body stream that throws when pulled: reading it before the ceiling would
    // surface as a 500, so a 429 here proves the limiter runs first.
    const unreadable = new Request('https://tokenboard.example/api/v1/public-card/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new ReadableStream<Uint8Array>({
        pull() {
          throw new Error('the body must not be read before the rate limit')
        }
      }),
      duplex: 'half'
    } as RequestInit & { duplex: 'half' })
    const context = {
      env: { DB: {} },
      req: { raw: unreadable },
      json: vi.fn((body: unknown, status = 200, headers?: HeadersInit) => Response.json(body, { status, headers }))
    }
    mockedRequireSessionUser.mockResolvedValue({ id: 'user_1' } as never)
    mockedEnforceRequestRateLimit.mockRejectedValue(new ApiError('RATE_LIMITED', 'Too many requests', 429))

    const response = (await POST[0](context as never, async () => undefined)) as Response

    expect(response.status).toBe(429)
  })
})
