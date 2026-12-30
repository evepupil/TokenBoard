import { describe, expect, test, vi } from 'vitest'
import {
  defaultModelPricingSyncIntervalHours,
  getModelPricing,
  modelPricingSyncEnabled,
  modelPricingSyncIntervalHours,
  parsePricingSyncToken,
  runModelPricingSync,
  verifyPricingSyncToken
} from './service'
import { normalizeModelPricingLimit, parseModelPricingLimit } from './validation'

describe('model pricing service', () => {
  test('uses a single successful source snapshot and records the sync state', async () => {
    const db = createDb({ claimChanges: 1 })
    const fetcher = vi.fn(async () => new Response(JSON.stringify(sourceFixture()), { status: 200 }))

    const result = await runModelPricingSync({
      env: {
        DB: db,
        TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: '24',
        TOKENBOARD_MODEL_PRICING_SOURCE_URL: undefined
      },
      now: new Date('2026-08-07T00:00:00.000Z'),
      fetcher
    })

    expect(result).toMatchObject({ status: 'success', modelCount: 3 })
    expect(fetcher).toHaveBeenCalledOnce()
    // Publish batch + the separate post-publish staging cleanup batch.
    expect(db.batch).toHaveBeenCalledTimes(3)
    expect(db.sql.join('\n')).toContain('UPDATE model_pricing_sync_state')
    expect(db.sql.join('\n')).toContain("status = 'success'")
  })

  test('does not fetch when another worker owns the sync lock', async () => {
    const db = createDb({ claimChanges: 0, lockedUntil: '2026-08-07T00:05:00.000Z' })
    const fetcher = vi.fn()

    await expect(
      runModelPricingSync({
        env: { DB: db, TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: undefined },
        now: new Date('2026-08-07T00:00:00.000Z'),
        fetcher
      })
    ).resolves.toEqual({ status: 'skipped', reason: 'locked', zeroFlips: [] })
    expect(fetcher).not.toHaveBeenCalled()
    expect(db.batch).not.toHaveBeenCalled()
  })

  test('reports not-due when a failed claim has no active lock', async () => {
    const db = createDb({ claimChanges: 0 })

    await expect(
      runModelPricingSync({
        env: { DB: db, TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: undefined },
        now: new Date('2026-08-07T00:00:00.000Z'),
        fetcher: vi.fn()
      })
    ).resolves.toEqual({ status: 'skipped', reason: 'not-due', zeroFlips: [] })
  })

  test('preserves the old rows when the source fails and records the failure', async () => {
    const db = createDb({ claimChanges: 1 })

    await expect(
      runModelPricingSync({
        env: { DB: db, TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: undefined },
        now: new Date('2026-08-07T00:00:00.000Z'),
        fetcher: async () => new Response('bad upstream', { status: 503 })
      })
    ).rejects.toThrow('Model pricing sync failed: Model pricing source returned HTTP 503')
    expect(db.batch).not.toHaveBeenCalled()
    expect(db.sql.join('\n')).toContain("status = 'failed'")
  })

  // The entry guard is only as good as the baseline it is handed: without the stored
  // `model_count` the sync falls back to the absolute ceiling and the guard never binds.
  //
  // PAIRED with `ages the baseline from the last success...` below -- keep both. What THIS case
  // pins on its own is whether the baseline reaches the guard at all: drop `previous` from the
  // sync and this case is the one that goes red (verified by mutation). What it cannot tell is
  // *which column* the outage is aged from -- under this fixture every non-success timestamp is
  // recent, so anchoring on any of them still yields an allowance of 6,000 and the refusal looks
  // the same. The sibling case is the one that pins the column. Each of the two therefore kills a
  // different mutation; neither is redundant, and neither alone is sufficient.
  test('feeds the stored baseline into the entry guard', async () => {
    const db = createDb({ claimChanges: 1, syncState: syncStateRow(1_000) })
    const fetcher = vi.fn(async () => new Response(JSON.stringify(catalogueFixture(7_000)), { status: 200 }))

    const message = await runModelPricingSync({
      env: { DB: db, TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: undefined },
      now: new Date('2026-12-29T00:00:00.000Z'),
      fetcher
    }).then(
      () => {
        throw new Error('expected the sync to refuse the catalogue, but it succeeded')
      },
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )

    // The refusal quotes the returned count, the accepted baseline and the allowance, so the
    // state row really reached the guard rather than the absolute ceiling being applied.
    expect(message).toContain('Model pricing sync failed')
    expect(message).toContain('refusing')
    expect(message).toContain('7000')
    expect(message).toContain('1000')
    expect(message).toContain('6000')
    // The baseline has to be read after the claim: the claim is the statement that creates
    // the row on a deployment that has never synced.
    const claimIndex = db.sql.findIndex((query) => query.includes('INSERT INTO model_pricing_sync_state'))
    const readIndex = db.sql.findIndex(
      (query) => query.includes('FROM model_pricing_sync_state') && query.includes('model_count as modelCount')
    )
    expect(claimIndex).toBeGreaterThanOrEqual(0)
    expect(readIndex).toBeGreaterThan(claimIndex)
    expect(fetcher).toHaveBeenCalledOnce()
  })

  // Which timestamp the outage is aged from is load-bearing: `updated_at` moves on every failed
  // claim, so ageing from it pins the allowance to the floor forever -- the self-latching shape
  // this release exists to remove. `lastSuccessAt` here is 40 days back (allowance 9,000) while
  // the attempt/update stamps are 1 day back (6,000), so only the correct anchor accepts 7,000.
  //
  // PAIRED with `feeds the stored baseline into the entry guard` above -- keep both. This case
  // passes even when no baseline is threaded at all (no baseline means the absolute ceiling, which
  // accepts 7,000 just as happily), so it does not pin the threading -- the sibling case does. What
  // this one pins, and nothing else does, is which column the age comes from: re-anchor the outage
  // on `updated_at` or `last_started_at` and this case is the only one that goes red.
  test('ages the baseline from the last success, not the last attempt', async () => {
    const db = createDb({
      claimChanges: 1,
      syncState: syncStateRow(1_000, { lastSuccessAt: '2026-11-19T00:00:00.000Z' })
    })

    const result = await runModelPricingSync({
      env: { DB: db, TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: undefined },
      now: new Date('2026-12-29T00:00:00.000Z'),
      fetcher: async () => new Response(JSON.stringify(catalogueFixture(7_000)), { status: 200 })
    })

    expect(result).toMatchObject({ status: 'success', modelCount: 7_000 })
  })

  // A malformed state row must not wedge the sync. `model_count` is only ever rewritten by a
  // success, so failing the sync on an unreadable row would fail forever; the read falls back to
  // the absolute ceiling, publishes, and the next success repairs the row.
  test('a malformed sync-state row logs and falls back to the absolute ceiling', async () => {
    const logged: string[] = []
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '))
    })
    try {
      const db = createDb({ claimChanges: 1, syncState: syncStateRow(0, { modelCount: 'not-a-number' }) })

      const result = await runModelPricingSync({
        env: { DB: db, TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: undefined },
        now: new Date('2026-12-29T00:00:00.000Z'),
        fetcher: async () => new Response(JSON.stringify(catalogueFixture(7_000)), { status: 200 })
      })

      // 7,000 exceeds the relative allowance the same row would give (6,000), so accepting it
      // proves the absolute ceiling was used rather than a corrupt baseline.
      expect(result).toMatchObject({ status: 'success', modelCount: 7_000 })
      expect(logged.join('\n')).toContain('modelCount')
    } finally {
      errorSpy.mockRestore()
    }
  })

  // The manual `POST /api/v1/model-pricing/sync` path is an operator's only lever when the
  // heuristic allowance is simply wrong, so `force` has to reach the gate.
  test('a forced sync passes the escape hatch through to the entry guard', async () => {
    const db = createDb({ claimChanges: 1, syncState: syncStateRow(1_000) })

    const result = await runModelPricingSync({
      env: { DB: db, TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: undefined },
      now: new Date('2026-12-29T00:00:00.000Z'),
      force: true,
      fetcher: async () => new Response(JSON.stringify(catalogueFixture(7_000)), { status: 200 })
    })

    // Same row, same payload as the refusing case above; only `force` differs. Without it the
    // refusal carries `gate=relative; forced=no`, so reaching a success here proves the relative
    // gate was skipped; a refusal under force would instead read
    // `gate=absolute; forced=yes` and name the baseline it stepped over
    // (`<n> entries accepted on <last_success_at>`).
    expect(result).toMatchObject({ status: 'success', modelCount: 7_000 })
    expect(db.batch).toHaveBeenCalled()
  })

  // The downward gate only helps if a refusal actually leaves the baseline where it was, exactly
  // the property the growth gate depends on for its own recovery (see `feeds the stored baseline
  // into the entry guard`). If the shrink refusal somehow still rewrote `model_count`, the next
  // day's sync would compare against the collapsed size and the gate would have made recovery
  // slower rather than preventing the collapse. `markModelPricingSyncFailure` is the only writer on
  // this path and its statement never mentions `model_count` -- this pins that it stays that way.
  //
  // The stub's `syncState` is fixed for the whole test (it does not model persistence), so the
  // second call below sees the same 9,909-entry baseline the first call started with -- which is
  // precisely the state this test is asserting the refusal leaves behind.
  test('a refused shrink leaves model_count untouched and the next day recovers', async () => {
    const db = createDb({ claimChanges: 1, syncState: syncStateRow(9_909) })

    const message = await runModelPricingSync({
      env: { DB: db, TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: undefined },
      now: new Date('2026-12-29T00:00:00.000Z'),
      fetcher: async () => new Response(JSON.stringify(catalogueFixture(500)), { status: 200 })
    }).then(
      () => {
        throw new Error('expected the sync to refuse the collapsed catalogue, but it succeeded')
      },
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )
    expect(message).toContain('Model pricing sync failed')
    expect(message).toContain('gate=shrink')

    const modelCountWrites = db.sql.filter(
      (query) => query.includes('UPDATE model_pricing_sync_state') && query.includes('model_count =')
    )
    expect(modelCountWrites).toHaveLength(0)
    expect(db.sql.join('\n')).toContain("status = 'failed'")

    const recovered = await runModelPricingSync({
      env: { DB: db, TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: undefined },
      now: new Date('2026-12-30T00:00:00.000Z'),
      fetcher: async () => new Response(JSON.stringify(catalogueFixture(10_431)), { status: 200 })
    })
    expect(recovered).toMatchObject({ status: 'success', modelCount: 10_431 })
  })

  test('validates deployment settings instead of silently accepting invalid values', () => {
    expect(modelPricingSyncEnabled({ TOKENBOARD_MODEL_PRICING_SYNC_ENABLED: undefined })).toBe(false)
    expect(modelPricingSyncEnabled({ TOKENBOARD_MODEL_PRICING_SYNC_ENABLED: 'true' })).toBe(true)
    expect(modelPricingSyncIntervalHours({ TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: undefined })).toBe(
      defaultModelPricingSyncIntervalHours
    )
    expect(() => modelPricingSyncIntervalHours({ TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: '0' })).toThrow()
    expect(() => modelPricingSyncIntervalHours({ TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS: '169' })).toThrow()
  })

  // `'10001'` here dates from the previous 10,000-page-era limit and only asserted the substring
  // `'from 1 to'`: raised to any larger bound, `'10001'` still throws and the truncated message
  // still matches, so the case could not tell a real regression from a healthy one. `'1001'` is one
  // past the actual page cap (`maxModelPricingPageSize`, validation.ts) and the full message names
  // it, so moving that constant in either direction turns this red.
  test('validates model pricing page sizes', () => {
    expect(parseModelPricingLimit(undefined)).toBeUndefined()
    expect(parseModelPricingLimit('25')).toBe(25)
    expect(() => parseModelPricingLimit('0')).toThrow('from 1 to')
    expect(() => parseModelPricingLimit('1001')).toThrow('from 1 to 1000')
    expect(() => parseModelPricingLimit('1.5')).toThrow('from 1 to')
    expect(normalizeModelPricingLimit(25)).toBe(25)
    expect(() => normalizeModelPricingLimit(0)).toThrow('from 1 to')
    expect(() => normalizeModelPricingLimit(1.5)).toThrow('from 1 to')
    expect(() => normalizeModelPricingLimit(Number.NaN)).toThrow('from 1 to')
  })

  test('checks the manual sync token without exposing the secret', async () => {
    const env = { TOKENBOARD_MODEL_PRICING_SYNC_TOKEN: 'secret-token' }
    await expect(verifyPricingSyncToken(env, 'Bearer secret-token')).resolves.toBe(true)
    await expect(verifyPricingSyncToken(env, 'Bearer wrong-token')).resolves.toBe(false)
    await expect(
      verifyPricingSyncToken({ TOKENBOARD_MODEL_PRICING_SYNC_TOKEN: undefined }, 'Bearer secret-token')
    ).resolves.toBe(false)
  })

  test('parses bearer token whitespace into a canonical rate-limit value', () => {
    expect(parsePricingSyncToken('Bearer secret-token')).toBe('secret-token')
    expect(parsePricingSyncToken('Bearer   secret-token')).toBe('secret-token')
    expect(parsePricingSyncToken('Bearer secret-token   ')).toBeNull()
  })

  test('retries a catalogue read when the active generation changes mid-request', async () => {
    const states = [
      storedState('generation-one', '2026-08-07T00:00:00.000Z'),
      storedState('generation-two', '2026-08-07T00:01:00.000Z'),
      storedState('generation-two', '2026-08-07T00:01:00.000Z'),
      storedState('generation-two', '2026-08-07T00:01:00.000Z')
    ]
    const queries: string[] = []
    let catalogueReads = 0
    const db = {
      prepare(query: string) {
        queries.push(query)
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                return query.includes('FROM model_pricing_sync_state') ? (states.shift() ?? null) : null
              },
              async all() {
                catalogueReads += 1
                const generation = catalogueReads === 1 ? 'generation-one' : 'generation-two'
                return {
                  results: [
                    {
                      provider: 'openai',
                      modelId: generation,
                      displayName: generation,
                      inputCostPerMillion: 1,
                      outputCostPerMillion: 2,
                      cacheReadCostPerMillion: null,
                      cacheWriteCostPerMillion: null,
                      contextWindow: 128_000,
                      maxInputTokens: null,
                      maxOutputTokens: null,
                      releaseDate: null,
                      sourceUpdatedAt: '2026-08-07',
                      officialDocsUrl: 'https://example.com/docs',
                      sourceUrl: 'https://models.dev/api.json',
                      pricingJson: '{}',
                      isDeprecated: 0,
                      isActive: 1,
                      fetchedAt: '2026-08-07T00:00:00.000Z'
                    }
                  ]
                }
              }
            }
          }
        }
      }
    } as unknown as D1Database

    const result = await getModelPricing({ db })

    expect(result.state?.activeGeneration).toBe('generation-two')
    expect(result.models.map((model) => model.modelId)).toEqual(['generation-two'])
    expect(catalogueReads).toBe(2)
    expect(queries.filter((query) => query.includes('is_active = 1'))).toHaveLength(2)
  })

  test('does not retry a catalogue read when only the sync lease timestamp changes', async () => {
    const states = [
      storedState('generation-one', '2026-08-07T00:00:00.000Z'),
      storedState('generation-one', '2026-08-07T00:00:01.000Z')
    ]
    const db = {
      prepare(query: string) {
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                return query.includes('FROM model_pricing_sync_state') ? (states.shift() ?? null) : null
              },
              async all() {
                return { results: [] }
              }
            }
          }
        }
      }
    } as unknown as D1Database

    await expect(getModelPricing({ db })).resolves.toMatchObject({
      state: { activeGeneration: 'generation-one' }
    })
  })

  test('does not retry when a sync starts without changing the active catalogue', async () => {
    const states = [
      storedState('generation-one', '2026-08-07T00:00:00.000Z'),
      storedState('generation-one', '2026-08-07T00:01:00.000Z', 'running')
    ]
    let stateReads = 0
    const db = {
      prepare(query: string) {
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                if (!query.includes('FROM model_pricing_sync_state')) return null
                stateReads += 1
                return states.shift() ?? null
              },
              async all() {
                return { results: [] }
              }
            }
          }
        }
      }
    } as unknown as D1Database

    await expect(getModelPricing({ db })).resolves.toMatchObject({
      state: { activeGeneration: 'generation-one' }
    })
    expect(stateReads).toBe(2)
  })

  test('returns a retryable service error when the catalogue never stabilizes', async () => {
    const states = [
      storedState('generation-one', '2026-08-07T00:00:00.000Z'),
      storedState('generation-two', '2026-08-07T00:00:01.000Z'),
      storedState('generation-two', '2026-08-07T00:00:02.000Z'),
      storedState('generation-three', '2026-08-07T00:00:03.000Z'),
      storedState('generation-three', '2026-08-07T00:00:04.000Z'),
      storedState('generation-four', '2026-08-07T00:00:05.000Z')
    ]
    const db = {
      prepare(query: string) {
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                return query.includes('FROM model_pricing_sync_state') ? (states.shift() ?? null) : null
              },
              async all() {
                return { results: [] }
              }
            }
          }
        }
      }
    } as unknown as D1Database

    await expect(getModelPricing({ db })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      status: 503
    })
  })
})

function storedState(
  activeGeneration: string,
  updatedAt: string,
  status: 'running' | 'success' | 'failed' = 'success'
) {
  return {
    status,
    sourceUrl: 'https://models.dev/api.json',
    lastStartedAt: updatedAt,
    lastSuccessAt: updatedAt,
    lastFailureAt: null,
    lastSourceUpdatedAt: updatedAt,
    modelCount: 1,
    activeGeneration,
    lastError: null,
    updatedAt
  }
}

function createDb(options: { claimChanges: number; lockedUntil?: string; syncState?: Record<string, unknown> }) {
  const sql: string[] = []
  const batch = vi.fn(async (statements: unknown[]) => statements.map(() => ({ success: true, meta: { changes: 1 } })))
  const db = {
    sql,
    prepare(query: string) {
      return {
        bind(..._values: unknown[]) {
          sql.push(query)
          return {
            async run() {
              return {
                success: true,
                meta: { changes: query.includes('INSERT INTO model_pricing_sync_state') ? options.claimChanges : 1 }
              }
            },
            async first() {
              if (query.includes('locked_until')) return { lockedUntil: options.lockedUntil ?? null }
              if (options.syncState && query.includes('model_count as modelCount')) return options.syncState
              return null
            },
            async all() {
              return { results: [] }
            }
          }
        }
      }
    },
    batch
  }
  return db as unknown as D1Database & { sql: string[]; batch: ReturnType<typeof vi.fn> }
}

// The state row as `readModelPricingSyncState` expects it: snake_case columns aliased to camelCase.
// `last_success_at` is deliberately the earliest of the three timestamps. `last_started_at` and
// `updated_at` intentionally share one recent instant: the guard must not read either, and making
// both recent means an anchor mutation lands on the same 6,000-entry allowance whichever of them it
// picks, so a wrong column is caught rather than hidden behind a second degree of freedom. No case
// here asserts on those two columns' values.
function syncStateRow(modelCount: number, overrides: Record<string, unknown> = {}) {
  return {
    status: 'success',
    sourceUrl: 'https://models.dev/api.json',
    lastStartedAt: '2026-12-29T00:00:00.000Z',
    lastSuccessAt: '2026-12-28T00:00:00.000Z',
    lastFailureAt: '2026-12-28T12:00:00.000Z',
    lastSourceUpdatedAt: '2026-12-28',
    modelCount,
    activeGeneration: 'generation-one',
    lastError: null,
    updatedAt: '2026-12-29T00:00:00.000Z',
    ...overrides
  }
}

// A large priced catalogue kept under a single provider, so the fixture costs one record.
function catalogueFixture(count: number) {
  const models: Record<string, unknown> = {}
  for (let index = 0; index < count; index += 1) {
    models[`model-${index}`] = { id: `model-${index}`, cost: { input: 1, output: 2 } }
  }
  return {
    openai: {
      doc: 'https://developers.openai.com/api/docs/pricing',
      models
    }
  }
}

function sourceFixture() {
  return {
    openai: {
      doc: 'https://developers.openai.com/api/docs/pricing',
      models: { 'gpt-5.6-sol': pricedModel('gpt-5.6-sol', 'gpt-sol', 1_050_000, 5, 30) }
    },
    anthropic: {
      doc: 'https://docs.anthropic.com/en/docs/about-claude/pricing',
      models: { 'claude-sonnet-5': pricedModel('claude-sonnet-5', 'claude-sonnet', 1_000_000, 2, 10) }
    },
    xai: {
      doc: 'https://docs.x.ai/docs/models',
      models: { 'grok-4.5': pricedModel('grok-4.5', 'grok', 500_000, 2, 6) }
    }
  }
}

function pricedModel(id: string, family: string, context: number, input: number, output: number) {
  return {
    id,
    name: id,
    family,
    last_updated: '2026-08-01',
    limit: { context, output: 128_000 },
    cost: { input, output, cache_read: 0.1 }
  }
}
