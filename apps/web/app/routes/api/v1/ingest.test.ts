import { beforeEach, describe, expect, test, vi } from 'vitest'
import { verifyUploadToken } from '../../../features/auth/middleware'
import { ApiError } from '../../../lib/errors'
import { clientIpRateLimitSubject, enforceRequestRateLimit } from '../../../lib/rate-limit'
import { POST, maxIngestBodyBytes } from './ingest'

vi.mock('../../../features/auth/middleware', () => ({
  verifyUploadToken: vi.fn()
}))

vi.mock('../../../lib/rate-limit', () => ({
  clientIpRateLimitSubject: vi.fn((headers: Headers) => ({
    kind: 'ip',
    value: headers.get('cf-connecting-ip') ?? 'unknown'
  })),
  enforceRequestRateLimit: vi.fn(),
  writeRateLimitPolicies: {
    ingest: { id: 'ingest', maxRequests: 120, windowSeconds: 60 },
    ingestIp: { id: 'ingest-ip', maxRequests: 300, windowSeconds: 60 }
  }
}))

const mockedVerifyUploadToken = vi.mocked(verifyUploadToken)
const mockedClientIpRateLimitSubject = vi.mocked(clientIpRateLimitSubject)
const mockedEnforceRequestRateLimit = vi.mocked(enforceRequestRateLimit)

describe('ingest route', () => {
  beforeEach(() => {
    mockedVerifyUploadToken.mockReset()
    mockedClientIpRateLimitSubject.mockClear()
    mockedEnforceRequestRateLimit.mockReset()
  })

  test('rate limits by client IP before upload token lookup', async () => {
    const request = new Request('https://tokenboard.example/api/v1/ingest', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.10' }
    })
    const context = {
      env: { DB: {} },
      req: {
        raw: request,
        header: vi.fn(() => 'Bearer token'),
        json: vi.fn(async () => ({ snapshots: [] }))
      },
      json: vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    }

    mockedVerifyUploadToken.mockResolvedValue({
      id: 'user_1',
      uploadTokenHash: 'token_hash',
      deviceId: null,
      installationId: null
    })
    mockedEnforceRequestRateLimit.mockRejectedValueOnce(
      new ApiError('RATE_LIMITED', 'Too many requests. Try again later.', 429)
    )

    const response = (await POST[0](context as never, async () => undefined)) as Response

    expect(response.status).toBe(429)
    expect(mockedClientIpRateLimitSubject).toHaveBeenCalledWith(request.headers)
    expect(mockedVerifyUploadToken).not.toHaveBeenCalled()
    expect(context.req.json).not.toHaveBeenCalled()
  })

  // The schema ceiling must hold at the HTTP boundary: a snapshot dated beyond tomorrow is a
  // 400 before anything touches the database, not a row no dashboard can ever surface.
  test('rejects snapshots whose usage date is beyond the ceiling with 400', async () => {
    const request = new Request('https://tokenboard.example/api/v1/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        snapshots: [
          {
            source: 'codex',
            usageDate: '2099-01-01',
            timezone: 'UTC',
            model: 'gpt-5',
            inputTokens: 1,
            outputTokens: 1,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
            totalTokens: 2,
            costUsd: 0,
            sessionCount: 1,
            collectedAt: '2026-10-07T00:00:00.000Z'
          }
        ]
      })
    })
    const context = {
      env: { DB: {} },
      req: {
        raw: request,
        header: vi.fn(() => 'Bearer token')
      },
      json: vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    }

    mockedVerifyUploadToken.mockResolvedValue({
      id: 'user_1',
      uploadTokenHash: 'token_hash',
      deviceId: null,
      installationId: null
    })

    const response = (await POST[0](context as never, async () => undefined)) as Response

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: {
        code: 'BAD_REQUEST',
        message: 'Invalid request',
        details: [{ index: 0, path: 'snapshots.0.usageDate', code: 'usage-date-too-far-future' }]
      }
    })
  })

  // An element that is not an object only has a two-segment path; the client isolates rows by
  // index, so the element-level path must still carry index 0.
  test('reports an element-level issue with its row index', async () => {
    const context = {
      env: { DB: {} },
      req: {
        raw: new Request('https://tokenboard.example/api/v1/ingest', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ snapshots: [null] })
        }),
        header: vi.fn(() => 'Bearer token')
      },
      json: vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    }

    mockedVerifyUploadToken.mockResolvedValue({
      id: 'user_1',
      uploadTokenHash: 'token_hash',
      deviceId: null,
      installationId: null
    })

    const response = (await POST[0](context as never, async () => undefined)) as Response

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: {
        code: 'BAD_REQUEST',
        message: 'Invalid request',
        details: [{ index: 0, path: 'snapshots.0', code: 'invalid-type' }]
      }
    })
  })

  // A body that is not JSON never reaches the schema; it keeps the plain 400 the collector
  // already knows, and the client falls back to treating the whole batch as rejected.
  test('keeps the plain 400 for a body that is not JSON', async () => {
    const context = {
      env: { DB: {} },
      req: {
        raw: new Request('https://tokenboard.example/api/v1/ingest', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: 'not json at all'
        }),
        header: vi.fn(() => 'Bearer token')
      },
      json: vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    }

    mockedVerifyUploadToken.mockResolvedValue({
      id: 'user_1',
      uploadTokenHash: 'token_hash',
      deviceId: null,
      installationId: null
    })

    const response = (await POST[0](context as never, async () => undefined)) as Response

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: { code: 'BAD_REQUEST', message: 'Invalid request' } })
  })

  // Parsing is what materialises the body in memory, so a declared size past the ceiling is
  // refused from the header alone: a 500-snapshot batch is ~200 KB, and anything at the cap is
  // a client that is not this collector.
  test('rejects an oversized body from its Content-Length before parsing', async () => {
    const declared = String(maxIngestBodyBytes + 1)
    const context = {
      env: { DB: {} },
      req: {
        raw: new Request('https://tokenboard.example/api/v1/ingest', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': declared },
          body: '{}'
        }),
        header: vi.fn(() => 'Bearer token')
      },
      json: vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    }

    mockedVerifyUploadToken.mockResolvedValue({
      id: 'user_1',
      uploadTokenHash: 'token_hash',
      deviceId: null,
      installationId: null
    })

    const response = (await POST[0](context as never, async () => undefined)) as Response

    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' }
    })
  })

  // A missing (or understated) Content-Length must not bypass the ceiling: the stream itself
  // is counted and reading stops as soon as the cap is crossed instead of materialising the
  // whole body.
  test('rejects an over-limit streamed body that declares no Content-Length', async () => {
    let pulls = 0
    const chunk = 'x'.repeat(512 * 1024)
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        if (pulls > 8) {
          controller.close()
          return
        }
        controller.enqueue(new TextEncoder().encode(chunk))
      }
    })
    const context = {
      env: { DB: {} },
      req: {
        raw: new Request('https://tokenboard.example/api/v1/ingest', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: stream,
          duplex: 'half'
        } as RequestInit & { duplex: 'half' }),
        header: vi.fn(() => 'Bearer token')
      },
      json: vi.fn((body: unknown, status = 200) => Response.json(body, { status }))
    }

    mockedVerifyUploadToken.mockResolvedValue({
      id: 'user_1',
      uploadTokenHash: 'token_hash',
      deviceId: null,
      installationId: null
    })

    const response = (await POST[0](context as never, async () => undefined)) as Response

    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' }
    })
    // 8 chunks of 512 KiB is 4 MiB, twice the cap: reading must stop in the middle, not drain
    // the stream first.
    expect(pulls).toBeLessThan(8)
  })
})
