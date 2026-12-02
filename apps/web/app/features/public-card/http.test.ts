import { beforeEach, describe, expect, test, vi } from 'vitest'
import { getPublicUsageCard, getPublicUsageJson } from './service'
import { createPublicUsageResponse } from './http'

// The builders are replaced so these tests observe exactly what the response layer hands them
// — in particular whether a preloaded row is passed through, and never for a different slug.
vi.mock('./service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./service')>()
  return { ...actual, getPublicUsageCard: vi.fn(), getPublicUsageJson: vi.fn() }
})

const mockedGetPublicUsageJson = vi.mocked(getPublicUsageJson)
const mockedGetPublicUsageCard = vi.mocked(getPublicUsageCard)

const visibility = {
  userId: 'user_1',
  slug: 'eve',
  displayName: 'Eve',
  timezone: 'Asia/Tokyo',
  publicCardConfig: '{"title":"Eve usage"}',
  isPublic: 1,
  updatedAt: '2026-05-01T00:00:00.000Z',
  usageUpdatedAt: '2026-05-01T01:00:00.000Z',
  summaryUpdatedAt: '2026-05-01T02:00:00.000Z'
}

describe('public usage response visibility threading', () => {
  beforeEach(() => {
    mockedGetPublicUsageJson.mockReset().mockResolvedValue({ slug: 'eve' } as never)
    mockedGetPublicUsageCard.mockReset().mockResolvedValue('<svg />')
  })

  test('hands the matching visibility row to the JSON builder as its preloaded profile', async () => {
    const db = {} as D1Database

    const response = await createPublicUsageResponse({
      db,
      route: { slug: 'eve', format: 'json' },
      requestOrigin: 'https://tokenboard.example',
      visibility
    })

    expect(response.status).toBe(200)
    // The whole row passes through, so fields the builders read (zone, card config) cannot be
    // dropped by a hand-written mapping between the two shapes.
    expect(mockedGetPublicUsageJson).toHaveBeenCalledWith(db, 'eve', expect.any(Date), undefined, visibility)
  })

  test('drops a row that belongs to a different slug instead of rendering it', async () => {
    const db = {} as D1Database

    await createPublicUsageResponse({
      db,
      route: { slug: 'eve', format: 'json' },
      requestOrigin: 'https://tokenboard.example',
      visibility: { ...visibility, slug: 'mallory' }
    })

    // The builder falls back to its own lookup for the requested slug.
    expect(mockedGetPublicUsageJson).toHaveBeenCalledWith(db, 'eve', expect.any(Date), undefined, undefined)
  })

  test('hands the row to the SVG builder together with the canonical origin', async () => {
    const db = {} as D1Database

    const response = await createPublicUsageResponse({
      db,
      route: { slug: 'eve', format: 'svg' },
      configuredOrigin: 'https://tokenboard.example',
      requestOrigin: 'https://tokenboard.example',
      summaryStrict: true,
      visibility
    })

    expect(response.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8')
    expect(mockedGetPublicUsageCard).toHaveBeenCalledWith(
      db,
      'eve',
      expect.any(Date),
      'https://tokenboard.example',
      true,
      visibility
    )
  })
})
