import { beforeEach, describe, expect, test, vi } from 'vitest'
import { requireUserWithProfile } from '../../features/auth/middleware'
import { getUsageDetails } from '../../features/usage/queries'
import { GET } from './details.csv'

vi.mock('../../features/auth/middleware', () => ({
  requireUserWithProfile: vi.fn()
}))

vi.mock('../../features/usage/queries', () => ({
  getUsageDetails: vi.fn()
}))

const mockedRequireUserWithProfile = vi.mocked(requireUserWithProfile)
const mockedGetUsageDetails = vi.mocked(getUsageDetails)

// The response is per-user usage detail, and `.csv` is on Cloudflare's default
// cache-by-extension list, so a response carrying no Cache-Control could be stored and
// served to a different user whose default filters produce the same URL.
describe('usage details CSV route', () => {
  beforeEach(() => {
    mockedRequireUserWithProfile.mockReset()
    mockedGetUsageDetails.mockReset()
  })

  test('marks the download private and uncacheable', async () => {
    const request = new Request('https://tokenboard.example/dashboard/details.csv?source=all')
    const context = {
      env: { DB: {} },
      req: { raw: request, url: request.url, query: () => undefined },
      body: (body: string, status = 200, headers: Record<string, string> = {}) =>
        new Response(body, { status, headers })
    }
    mockedRequireUserWithProfile.mockResolvedValue({
      user: { id: 'user_1', email: 'user@example.com' },
      // The route takes the export window's timezone from the auth boundary's profile row.
      profile: { timezone: 'Asia/Shanghai', displayName: 'Eve' }
    } as never)
    mockedGetUsageDetails.mockResolvedValue({ modelRows: [], dailyRows: [], totals: {} } as never)

    const response = (await GET[0](context as never, async () => undefined)) as Response

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('content-disposition')).toContain('attachment')
  })
})
