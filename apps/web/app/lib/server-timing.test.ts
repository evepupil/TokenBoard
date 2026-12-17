import { Hono } from 'hono'
import { describe, expect, test, vi } from 'vitest'
import { measureServerTiming } from './server-timing'

describe('server timing', () => {
  test('appends stage durations without changing the response', async () => {
    const app = new Hono()
    app.get('/', async (c) => {
      c.header('Cache-Control', 'no-store')
      const value = await measureServerTiming(c, 'auth', async () => 'ready')
      await measureServerTiming(c, 'leaderboard', async () => value)
      return c.text(value)
    })
    const response = await app.request('/')
    expect(await response.text()).toBe('ready')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('Server-Timing')).toMatch(/^auth;dur=\d+\.\d, leaderboard;dur=\d+\.\d$/)
  })

  test('records failed work and propagates the original error', async () => {
    const app = new Hono()
    const failure = new Error('failed')
    let received: unknown
    app.get('/', async (c) => {
      try {
        await measureServerTiming(c, 'usage', async () => {
          throw failure
        })
      } catch (error) {
        received = error
      }
      return c.text('failed', 503)
    })
    const response = await app.request('/')
    expect(received).toBe(failure)
    expect(response.status).toBe(503)
    expect(response.headers.get('Server-Timing')).toMatch(/^usage;dur=\d+\.\d$/)
  })

  test('uses monotonic elapsed time and only fixed stage labels', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(10).mockReturnValueOnce(22.34)
    try {
      const app = new Hono()
      app.get('/', async (c) => {
        await measureServerTiming(c, 'timezone', async () => undefined)
        return c.text('ok')
      })
      const response = await app.request('/')
      expect(response.headers.get('Server-Timing')).toBe('timezone;dur=12.3')
    } finally {
      clock.mockRestore()
    }
  })
})
