import { describe, expect, test } from 'vitest'
import {
  allowedModelPricingEntries,
  fetchModelPricingSource,
  maxModelPricingEntries,
  maxModelPricingSourceBytes,
  maxModelPricingValueDepth,
  maxModelPricingValueNodes,
  minimumModelPricingEntries,
  normalizeModelsDevPayload
} from './source'

describe('model pricing source', () => {
  test('normalizes supported providers and preserves long-context tiers', () => {
    const result = normalizeModelsDevPayload(fixturePayload(), {
      fetchedAt: '2026-08-07T00:00:00.000Z'
    })

    expect(result.models.map((model) => `${model.provider}/${model.modelId}`)).toEqual([
      'anthropic/claude-sonnet-5',
      'openai/gpt-5.6-sol',
      'xai/grok-4.5'
    ])
    expect(result.models[1]).toMatchObject({
      inputCostPerMillion: 5,
      outputCostPerMillion: 30,
      cacheReadCostPerMillion: 0.5,
      contextWindow: 1_050_000,
      maxInputTokens: 922_000,
      sourceUpdatedAt: '2026-07-09'
    })
    expect(result.models[1]?.pricingJson).toContain('272000')
    expect(result.latestSourceUpdatedAt).toBe('2026-07-09')
  })

  test('normalizes all priced providers and source model ids without inventing context', () => {
    const payload = {
      deepseek: {
        doc: 'https://api-docs.deepseek.com/',
        models: {
          'deepseek/deepseek-chat': {
            id: 'deepseek/deepseek-chat',
            name: 'DeepSeek Chat',
            cost: { input: 0.14, output: 0.28 }
          }
        }
      },
      zhipuai: {
        doc: 'https://open.bigmodel.cn/dev/api',
        models: {
          'glm-4.5': {
            id: 'glm-4.5',
            name: 'GLM-4.5',
            limit: { context: 0 },
            cost: { input: 0.4, output: 0.4 }
          }
        }
      }
    }

    expect(normalizeModelsDevPayload(payload).models).toEqual([
      expect.objectContaining({ provider: 'deepseek', modelId: 'deepseek/deepseek-chat', contextWindow: 0 }),
      expect.objectContaining({ provider: 'zhipuai', modelId: 'glm-4.5', contextWindow: 0 })
    ])
  })

  test('skips models without numeric token prices', () => {
    const payload = fixturePayload()
    ;(payload.openai.models as Record<string, unknown>)['gpt-image-1'] = {
      id: 'gpt-image-1',
      family: 'gpt-image',
      limit: { context: 128000 }
    }
    ;(payload.openai.models as Record<string, unknown>)['gpt-6'] = {
      id: 'gpt-6',
      family: 'gpt',
      limit: { context: 128000 }
    }

    expect(normalizeModelsDevPayload(payload).models.some((model) => model.modelId === 'gpt-image-1')).toBe(false)
  })

  test('accepts provider snapshots with no currently priced entries', () => {
    const payload = fixturePayload()
    delete (payload.xai.models as Record<string, unknown>)['grok-4.5']

    expect(normalizeModelsDevPayload(payload).models.some((model) => model.provider === 'xai')).toBe(false)
  })

  // The defect this guards: the measured upstream catalogue (10,431 priced entries on
  // 2026-12-29) against the last accepted baseline (9,904 on 2026-12-19) was refused by the
  // flat 10,000-entry ceiling, so every sync failed for roughly nine days.
  test('accepts the measured catalogue against the last accepted baseline', () => {
    const payload = pricedCatalogue(10_431)

    const result = normalizeModelsDevPayload(payload, {
      fetchedAt: '2026-12-29T00:00:00.000Z',
      previous: { modelCount: 9_904, lastSuccessAt: '2026-12-19T23:30:00.000Z' }
    })

    expect(result.models).toHaveLength(10_431)
  })

  test('refuses a catalogue beyond the growth allowance and names both bounds', () => {
    const message = thrownMessage(() =>
      normalizeModelsDevPayload(pricedCatalogue(7_000), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 1_000, lastSuccessAt: '2026-12-28T00:00:00.000Z' }
      })
    )

    expect(message).toContain('refusing')
    // Returned count, accepted baseline, and the allowance this sync was given.
    expect(message).toContain('7000')
    expect(message).toContain('1000')
    expect(message).toContain('6000')
    // The refusal has to say which gate fired, not just quote a bare number.
    expect(message).toContain('2026-12-28T00:00:00.000Z')
    // Machine-readable discriminators, so a test can tell the branches apart instead of grepping
    // for a word that appears in both ("this is not a forced sync" contains "forced").
    expect(message).toContain('gate=relative')
    expect(message).toContain('forced=no')
    expect(message).not.toContain('forced=yes')
    // The shrink gate must never claim a refusal it did not make: the entry-count branches and the
    // shrink branch are mutually exclusive by construction (shrinkFloor <= 5,000 < allowedEntries),
    // so this reverse assertion is a guard against a future message edit or reordering that would
    // make an over-growth refusal read as a collapse -- the operator would then reach for the shrink
    // floor, a knob that cannot change this outcome.
    expect(message).not.toContain('gate=shrink')
    // The ceiling did not bind this sync (6,000 < 20,000), so the new by-effective-ceiling
    // criterion must still classify it as relative -- guarding that the fix did not rewrite this
    // branch along with the two lying ones.
    expect(message).not.toContain('clamped')
  })

  // The clamped shape: a usable baseline whose day-aware allowance is flattened against the
  // absolute ceiling (18,000 + 5,000 floor -> min(20,000, 23,000) = 20,000). What refuses this
  // sync is the ceiling, not the allowance, and `force` steps over neither -- labelling it
  // `gate=relative` would send the operator to the growth floor or per-day term, knobs that
  // cannot change this outcome.
  test('a refusal at a clamped allowance reports the absolute ceiling and says it was clamped', () => {
    const message = thrownMessage(() =>
      normalizeModelsDevPayload(pricedCatalogue(maxModelPricingEntries + 1), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 18_000, lastSuccessAt: '2026-12-28T00:00:00.000Z' }
      })
    )

    expect(message).toContain('refusing')
    expect(message).toContain('gate=absolute')
    expect(message).toContain('forced=no')
    expect(message).toContain('clamped')
    expect(message).not.toContain('gate=shrink')
  })

  // `claimModelPricingSync`'s INSERT bootstraps `model_count = 0` with `last_success_at = NULL`
  // on a deployment that has never succeeded (repository.ts), and service.ts hands that row to
  // the guard verbatim. A zero count is not a baseline -- `allowedModelPricingEntries` returns
  // the absolute ceiling for it -- so the refusal must not claim a relative allowance over
  // "0 entries accepted on an unknown date", which would contradict the fresh-baseline fallback
  // the docs promise.
  test('a bootstrap zero-count baseline is refused at the absolute ceiling with no baseline claim', () => {
    const message = thrownMessage(() =>
      normalizeModelsDevPayload(pricedCatalogue(maxModelPricingEntries + 1), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 0, lastSuccessAt: null }
      })
    )

    expect(message).toContain('refusing')
    expect(message).toContain('gate=absolute')
    expect(message).toContain('forced=no')
    expect(message).toContain('no accepted baseline')
    // A zero count is no baseline, so the shrink floor is 0 by construction -- this refusal cannot
    // be that branch, and must not claim it is.
    expect(message).not.toContain('gate=shrink')
  })

  test('refuses exactly one entry past the allowed boundary', () => {
    expect(() =>
      normalizeModelsDevPayload(pricedCatalogue(5_101), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 100, lastSuccessAt: '2026-12-28T00:00:00.000Z' }
      })
    ).toThrow('refusing')
  })

  test('accepts exactly at the allowed boundary', () => {
    const result = normalizeModelsDevPayload(pricedCatalogue(5_100), {
      fetchedAt: '2026-12-29T00:00:00.000Z',
      previous: { modelCount: 100, lastSuccessAt: '2026-12-28T00:00:00.000Z' }
    })

    expect(result.models).toHaveLength(5_100)
  })

  // The guard must not latch. A refusal leaves `model_count` where it was, so a fixed allowance
  // would refuse the same catalogue forever; the day-aware headroom outgrows the real drift.
  test('the growth allowance widens with the outage so a refused sync can recover', () => {
    const payload = pricedCatalogue(6_500)

    expect(() =>
      normalizeModelsDevPayload(payload, {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 1_000, lastSuccessAt: '2026-12-28T00:00:00.000Z' }
      })
    ).toThrow('refusing')

    expect(
      normalizeModelsDevPayload(payload, {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 1_000, lastSuccessAt: '2026-11-29T00:00:00.000Z' }
      }).models
    ).toHaveLength(6_500)
  })

  // The day-aware term has to be the one doing the work: below the crossover the floor binds, so
  // 25 and 26 days of outage differ by exactly one day's allowance (200 entries). This pins the
  // per-day rate at the payload level, where a fractional-day or floor-instead-of-ceil change in
  // `baselineStaleDays` would otherwise be invisible.
  test('the per-day term takes over from the floor at 26 days of outage', () => {
    const payload = pricedCatalogue(6_100)

    expect(() =>
      normalizeModelsDevPayload(payload, {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 1_000, lastSuccessAt: '2026-12-04T00:00:00.000Z' }
      })
    ).toThrow('refusing')

    expect(
      normalizeModelsDevPayload(payload, {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 1_000, lastSuccessAt: '2026-12-03T00:00:00.000Z' }
      }).models
    ).toHaveLength(6_100)
  })

  // A baseline that is missing or lies in the future (clock skew) says nothing about the outage
  // length, so it must earn the smallest allowance, not the widest.
  test('an unparsable or future baseline date is treated as a one-day outage', () => {
    const payload = pricedCatalogue(7_000)

    expect(() =>
      normalizeModelsDevPayload(payload, {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 1_000, lastSuccessAt: null }
      })
    ).toThrow('refusing')

    expect(() =>
      normalizeModelsDevPayload(payload, {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 1_000, lastSuccessAt: '2027-02-01T00:00:00.000Z' }
      })
    ).toThrow('refusing')
  })

  // The 26-day case above only brackets the rate between roughly 197 and 203. This is the exact
  // equation the constant has to satisfy: 40 days of outage buys precisely 40 x 200 = 8,000 extra
  // entries, not a rounded approximation of it. Changing `modelPricingGrowthEntriesPerDay` turns
  // this red.
  test('the day-aware allowance is exactly 200 entries per day of outage', () => {
    expect(allowedModelPricingEntries(10_431, 40)).toBe(18_431)
    expect(allowedModelPricingEntries(1_000, 40)).toBe(9_000)
  })

  // `force` is the operator's escape hatch out of exactly the shape of failure this release fixes:
  // a legitimate catalogue above the heuristic allowance, with nothing to do but ship a constant.
  // It skips the relative gate only — never the absolute ceiling, which protects collector
  // compatibility rather than encoding a guess about growth.
  test('a forced sync skips the relative gate but not the absolute ceiling', () => {
    expect(
      normalizeModelsDevPayload(pricedCatalogue(7_000), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 1_000, lastSuccessAt: '2026-12-28T00:00:00.000Z' },
        force: true
      }).models
    ).toHaveLength(7_000)

    const message = thrownMessage(() =>
      normalizeModelsDevPayload(pricedCatalogue(maxModelPricingEntries + 1), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 1_000, lastSuccessAt: '2026-12-28T00:00:00.000Z' },
        force: true
      })
    )

    expect(message).toContain('refusing')
    expect(message).toContain(String(maxModelPricingEntries))
    // The operator has to be able to tell which layer answered and that forcing already happened.
    // These two markers are the only reliable signal: with `force` honoured the allowance is the
    // ceiling, so the numbers alone look identical to a clamped scheduled sync.
    expect(message).toContain('gate=absolute')
    expect(message).toContain('forced=yes')
    expect(message).not.toContain('forced=no')
    expect(message).not.toContain('this is not a forced sync')
    // The `not.toContain('forced=no')` above already excludes the shrink message transitively (it
    // always carries that spelling); this names the discriminator directly so a future edit that
    // renames the forced bit cannot silently let a forced collapse refusal read as this branch.
    expect(message).not.toContain('gate=shrink')
  })

  // The third refusal branch -- no baseline at all -- is the one a first sync on a fresh database
  // takes, and until now nothing at payload level reached its text.
  test('a refusal with no baseline names the absolute ceiling and says so', () => {
    const message = thrownMessage(() =>
      normalizeModelsDevPayload(pricedCatalogue(maxModelPricingEntries + 1), {
        fetchedAt: '2026-12-29T00:00:00.000Z'
      })
    )

    expect(message).toContain('refusing')
    expect(message).toContain(String(maxModelPricingEntries))
    expect(message).toContain('no accepted baseline')
    expect(message).toContain('gate=absolute')
    expect(message).toContain('forced=no')
    // An omitted `previous` zeroes the shrink floor too, so this branch is unreachable here.
    expect(message).not.toContain('gate=shrink')
  })

  // The defect this guards: the entry gate only bounds catalogue *growth*. A structurally
  // truncated upstream response that still passes JSON parse (a reshaped payload, not a truncated
  // byte stream -- migrations 0025/0038 are the precedent for real reshapes) shrinks the catalogue
  // instead of overflowing it, so nothing above refuses it. The sync succeeds and rewrites
  // `model_count` down to the collapsed size; the next day's healthy catalogue then has to outgrow
  // that smaller baseline through the same day-aware allowance, which at this gate's own constant
  // (`modelPricingGrowthEntriesPerDay = 200`, `source.ts:59`) needs 48 days to climb back past this
  // case's 9,909 baseline -- at 47 days the ceiling is 500 + 9,400 = 9,900 -- and 50 days to climb
  // back past the 10,431 entries measured healthy on 2026-12-29 (49 days: 500 + 9,800 = 10,300,
  // still short; 50 days: 10,500, clears). The 200 is the allowance constant, not an observation:
  // measured churn is far smaller -- ~32 entries/day over the long series, and the ~55-64/day
  // December band comes off deployment history rather than per-day artifacts. See
  // `docs/model-pricing.md`, "Sync size guards". This is the shape the guard below exists to prevent.
  test('refuses a sudden collapse and names the shrink gate', () => {
    const message = thrownMessage(() =>
      normalizeModelsDevPayload(pricedCatalogue(500), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 9_909, lastSuccessAt: '2026-12-28T00:00:00.000Z' }
      })
    )

    expect(message).toContain('refusing')
    expect(message).toContain('500')
    expect(message).toContain('9909')
    expect(message).toContain('2026-12-28T00:00:00.000Z')
    // The third discriminator, parallel to the entry gate's `gate=relative|absolute`: this refusal
    // came from the shrink floor, not from either ceiling, and `force` steps over it (see below),
    // so a run that reaches this branch is by construction unforced.
    expect(message).toContain('gate=shrink')
    expect(message).toContain('forced=no')
    // Must not read as either entry-gate branch: a collapse and an overflow send the operator to
    // different knobs (the shrink floor / allowance versus the ceiling / growth floor), and this
    // refusal is neither.
    expect(message).not.toContain('gate=relative')
    expect(message).not.toContain('gate=absolute')
  })

  test('a forced sync steps over the shrink gate', () => {
    expect(
      normalizeModelsDevPayload(pricedCatalogue(500), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 9_909, lastSuccessAt: '2026-12-28T00:00:00.000Z' },
        force: true
      }).models
    ).toHaveLength(500)
  })

  // The floor is `min(modelPricingShrinkFloorEntries, baseline - allowance)`, not a flat number:
  // ordinary deprecations (~32 entries/day from the 2026-08-17..2026-12-29 endpoints, ~55-64/day
  // quoted for 2026-12 off deployment history with no per-day artifact in the repo, and the same
  // order downward only by inference) must stay well clear of it, or the guard would refuse a
  // healthy catalogue the way the old flat 10,000-entry ceiling refused a growing one.
  test('accepts a shrink inside the allowance', () => {
    expect(
      normalizeModelsDevPayload(pricedCatalogue(8_000), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 9_909, lastSuccessAt: '2026-12-28T00:00:00.000Z' }
      }).models
    ).toHaveLength(8_000)
  })

  // No baseline means nothing to compare a shrink against: the first sync on a fresh database,
  // the bootstrap `model_count = 0` row `claimModelPricingSync` seeds, and an omitted `previous`
  // all have to pass a small-but-valid catalogue, or the guard would block recovery the same way
  // it blocks collapse -- which is the failure this release exists to remove.
  test('a shrink with no usable baseline is not refused', () => {
    expect(
      normalizeModelsDevPayload(pricedCatalogue(500), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 0, lastSuccessAt: null }
      }).models
    ).toHaveLength(500)

    expect(
      normalizeModelsDevPayload(pricedCatalogue(500), { fetchedAt: '2026-12-29T00:00:00.000Z' }).models
    ).toHaveLength(500)
  })

  // The allowance is shared with the growth gate and widens the same way, so a long outage is not
  // itself a reason to refuse a legitimately-slim catalogue: after enough days `baseline - allowance`
  // drops below the 5,000 constant and becomes the lower -- the wider -- term, until it reaches zero
  // and the guard cannot bind at all.
  test('the shrink floor widens its tolerance with the outage the same way the growth allowance does', () => {
    // 1 day stale: allowance = max(5,000 floor, 200 x 1) = 5,000; floor = min(5,000, 9,909 - 5,000)
    // = 4,909, so 4,908 is refused and 4,909 is accepted.
    expect(() =>
      normalizeModelsDevPayload(pricedCatalogue(4_908), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 9_909, lastSuccessAt: '2026-12-28T00:00:00.000Z' }
      })
    ).toThrow('gate=shrink')

    expect(
      normalizeModelsDevPayload(pricedCatalogue(4_909), {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        previous: { modelCount: 9_909, lastSuccessAt: '2026-12-28T00:00:00.000Z' }
      }).models
    ).toHaveLength(4_909)
  })

  test('minimumModelPricingEntries floors at the shrink constant and drops with the allowance', () => {
    expect(minimumModelPricingEntries(0, 1)).toBe(0)
    expect(minimumModelPricingEntries(9_909, 1)).toBe(4_909)
    // A baseline smaller than one allowance's floor has no floor to protect: losing all of it is
    // not a collapse worth refusing, since `models.length >= 1` already passed the empty check.
    expect(minimumModelPricingEntries(100, 1)).toBe(0)
    // 40 days of outage buys exactly 40 x 200 = 8,000 of tolerance -- past the 25-day crossover
    // where the per-day term, not the 5,000 growth floor, sizes the allowance. Which of the two
    // terms is the lower -- and therefore the one `Math.min` picks -- depends on how large the
    // baseline is relative to that allowance. For a floor, lower means the guard binds later, so the
    // lower term is the wider one:
    //   baseline - allowance <= 0        -> the allowance clears the whole catalogue; floor is 0.
    //   0 < baseline - allowance < 5,000 -> the allowance term is the lower (wider) one.
    //   baseline - allowance >= 5,000    -> the 5,000 constant is the lower (wider) one, and the
    //                                       day-aware widening stops mattering.
    // Deliberately `min`, not `max`: taking the higher term would raise the refusal line for a
    // healthy-size baseline (measured 10,436 -> 5,436 instead of 5,000), making a legitimate large
    // deprecation harder to publish, while adding no protection against the collapse class.
    expect(minimumModelPricingEntries(8_000, 40)).toBe(0)
    expect(minimumModelPricingEntries(11_000, 40)).toBe(3_000)
    expect(minimumModelPricingEntries(20_000, 40)).toBe(5_000)
    // NaN and future-dated stale days get the smallest allowance (widest tolerance) -- the same
    // fallback rule `allowedModelPricingEntries` applies, mirrored so a corrupt timestamp cannot
    // silently make this guard *stricter* than the scheduled path intended.
    expect(minimumModelPricingEntries(9_909, Number.NaN)).toBe(4_909)
    expect(minimumModelPricingEntries(9_909, -5)).toBe(4_909)
  })

  test('a fresh baseline falls back to the absolute ceiling', () => {
    expect(allowedModelPricingEntries(0, 1)).toBe(maxModelPricingEntries)
    expect(allowedModelPricingEntries(0, 30)).toBe(maxModelPricingEntries)
  })

  test('allowedModelPricingEntries grows with the outage and clamps at the ceiling', () => {
    expect(allowedModelPricingEntries(0, 1)).toBe(20_000)
    // 9,904 + max(5,000 floor, 200/day x 10 days) = 14,904.
    expect(allowedModelPricingEntries(9_904, 10)).toBe(14_904)
    expect(allowedModelPricingEntries(10_431, 1)).toBe(15_431)
    expect(allowedModelPricingEntries(10_431, 730)).toBe(20_000)
    expect(allowedModelPricingEntries(10_431, 0)).toBe(15_431)
    expect(allowedModelPricingEntries(10_431, Number.NaN)).toBe(15_431)
    expect(allowedModelPricingEntries(10_431, -5)).toBe(15_431)
  })

  test('rejects impossible calendar dates in source metadata', () => {
    const payload = fixturePayload()
    ;(payload.openai.models as Record<string, { last_updated: string }>)['gpt-5.6-sol'].last_updated = '2026-02-30'

    expect(() => normalizeModelsDevPayload(payload)).toThrow('invalid date')
  })

  test('preserves valid month-level source dates', () => {
    const payload = fixturePayload()
    ;(payload.openai.models as Record<string, { last_updated: string }>)['gpt-5.6-sol'].last_updated = '2026-01'
    const model = normalizeModelsDevPayload(payload).models.find((entry) => entry.modelId === 'gpt-5.6-sol')
    expect(model?.sourceUpdatedAt).toBe('2026-01')
  })

  test('orders month-level source dates chronologically', () => {
    const payload = fixturePayload()
    ;(payload.openai.models as Record<string, { last_updated: string }>)['gpt-5.6-sol'].last_updated = '2026-01'
    ;(payload.anthropic.models as Record<string, { last_updated: string }>)['claude-sonnet-5'].last_updated =
      '2025-12-31'
    expect(normalizeModelsDevPayload(payload).latestSourceUpdatedAt).toBe('2026-07-08')
  })

  test('rejects invisible and bidirectional model id controls', () => {
    for (const suffix of ['\u200b', '\u202e', '\u2066']) {
      const payload = fixturePayload()
      const modelId = `gpt-5.6-sol${suffix}`
      const models = payload.openai.models as Record<string, unknown>
      models[modelId] = models['gpt-5.6-sol']
      delete models['gpt-5.6-sol']

      expect(() => normalizeModelsDevPayload(payload)).toThrow('invalid model id')
    }
  })

  // The client's `isValidModelID` (clients/go/internal/pricing/catalogue.go) rejects "." and ".."
  // outright -- the TS pattern it ports is /^(?![.]{1,2}$).{1,512}$/u. The server has to reject them
  // too: neither trips the length check (1 and 2) nor the control/format/surrogate check, so an
  // upstream entry keyed that way would be accepted here, stored, and fail the client's own
  // validation on read -- which makes the whole page it landed on undecodable, not just that one
  // row, since a rejected page breaks `FetchCatalogue` for every caller walking pagination.
  test('rejects dot and dot-dot model ids the client cannot read back', () => {
    for (const modelId of ['.', '..']) {
      const payload = fixturePayload()
      const models = payload.openai.models as Record<string, unknown>
      models[modelId] = { cost: { input: 1, output: 2 } }
      delete models['gpt-5.6-sol']

      expect(() => normalizeModelsDevPayload(payload)).toThrow('invalid model id')
    }
  })

  // The other half of the client's model-id rule. clients/go/internal/pricing/catalogue.go checks
  // line terminators separately from its control/format/surrogate class (`modelIDLineTerminators`,
  // catalogue.go:78 -- `[\n\r\u2028\u2029]`) precisely because U+2028/U+2029 are category Zl/Zp: JS
  // `\p{Cc}\p{Cf}\p{Cs}` does not match them (measured), and the TS pattern that rule ports
  // (`/^(?![.]{1,2}$).{1,512}$/u`) refuses them because `.` in `u` mode excludes line terminators.
  // Without this exclusion the server is still looser than the client on exactly the trigger shape
  // the dot case above has: such a key is accepted here, stored, served, and then makes the whole
  // page the client is reading undecodable, which keeps the collector degraded on backoff.
  test('rejects line-terminator model ids the client refuses separately', () => {
    for (const suffix of ['\u2028', '\u2029']) {
      const payload = fixturePayload()
      const modelId = `gpt-5.6-sol${suffix}`
      const models = payload.openai.models as Record<string, unknown>
      models[modelId] = { cost: { input: 1, output: 2 } }
      delete models['gpt-5.6-sol']

      expect(() => normalizeModelsDevPayload(payload)).toThrow('invalid model id')
    }
  })

  test('rejects invisible and bidirectional display name controls', () => {
    for (const displayName of ['Model\u200bName', 'Model\u202eName', 'Model\u2066Name']) {
      const payload = fixturePayload()
      ;(payload.openai.models as Record<string, { name: string }>)['gpt-5.6-sol'].name = displayName

      expect(() => normalizeModelsDevPayload(payload)).toThrow('invalid model name')
    }
  })

  test('trims source display name whitespace but rejects embedded control characters', () => {
    const payload = fixturePayload()
    ;(payload.openai.models as Record<string, { name: string }>)['gpt-5.6-sol'].name = '  GPT-5.6 Sol\t '
    expect(
      normalizeModelsDevPayload(payload).models.find((model) => model.modelId === 'gpt-5.6-sol')?.displayName
    ).toBe('GPT-5.6 Sol')

    ;(payload.openai.models as Record<string, { name: string }>)['gpt-5.6-sol'].name = 'GPT-5.6\tSol'
    expect(() => normalizeModelsDevPayload(payload)).toThrow('invalid model name')
  })

  test('bounds nested pricing depth and node count before serializing', () => {
    const deepPayload = fixturePayload()
    let nested: Record<string, unknown> = { value: 1 }
    for (let index = 0; index < maxModelPricingValueDepth + 1; index += 1) {
      nested = { level: nested }
    }
    ;(deepPayload.openai.models as Record<string, Record<string, unknown>>)['gpt-5.6-sol'].cost = {
      input: 1,
      output: 2,
      tiers: nested
    }
    expect(() => normalizeModelsDevPayload(deepPayload)).toThrow('too deeply nested')

    const widePayload = fixturePayload()
    const wide: Record<string, number> = {}
    for (let index = 0; index < maxModelPricingValueNodes + 1; index += 1) {
      wide[`tier_${index}`] = index
    }
    ;(widePayload.openai.models as Record<string, Record<string, unknown>>)['gpt-5.6-sol'].cost = {
      input: 1,
      output: 2,
      tiers: wide
    }
    expect(() => normalizeModelsDevPayload(widePayload)).toThrow('too many values')
  })

  test('rejects malformed source structure and unapproved source URLs', () => {
    expect(() => normalizeModelsDevPayload({})).toThrow('any models')
    for (const sourceUrl of [
      'https://example.com/api.json',
      'https://user:pass@models.dev/api.json',
      'https://models.dev:8443/api.json',
      'https://models.dev:443/api.json',
      'https://models.dev:0443/api.json'
    ]) {
      expect(() => normalizeModelsDevPayload(fixturePayload(), { sourceUrl })).toThrow('https://models.dev/api.json')
    }
  })

  test('rejects non-routable and shared IPv4 official documentation targets', () => {
    for (const officialDocsUrl of [
      'https://0.0.0.1/docs',
      'https://0.255.255.255/docs',
      'https://100.64.0.1/docs',
      'https://100.127.255.254/docs'
    ]) {
      const payload = fixturePayload()
      payload.openai.doc = officialDocsUrl
      expect(() => normalizeModelsDevPayload(payload)).toThrow('unsafe official docs URL')
    }
  })

  test('rejects bracketed IPv6 loopback and unspecified documentation targets', () => {
    for (const officialDocsUrl of [
      'https://[::1]/docs',
      'https://[::]/docs',
      'https://[::ffff:10.0.0.1]/docs',
      'https://[::ffff:c0a8:101]/docs',
      'https://[::ffff:127.0.0.1]/docs',
      'https://[::192.168.1.1]/docs'
    ]) {
      const payload = fixturePayload()
      payload.openai.doc = officialDocsUrl
      expect(() => normalizeModelsDevPayload(payload)).toThrow('unsafe official docs URL')
    }
  })

  test('rejects 6to4 documentation targets that encode private IPv4 addresses', () => {
    for (const officialDocsUrl of ['https://[2002:7f00:1::]/docs', 'https://[2002:c0a8:101::]/docs']) {
      const payload = fixturePayload()
      payload.openai.doc = officialDocsUrl
      expect(() => normalizeModelsDevPayload(payload)).toThrow('unsafe official docs URL')
    }
  })

  test('rejects NAT64 documentation targets that encode private IPv4 addresses', () => {
    for (const officialDocsUrl of [
      'https://[64:ff9b::10.0.0.1]/docs',
      'https://[64:ff9b::192.168.1.1]/docs',
      'https://[64:ff9b:1::100.64.0.1]/docs',
      'https://[64:ff9b:1:c000:0201::]/docs'
    ]) {
      const payload = fixturePayload()
      payload.openai.doc = officialDocsUrl
      expect(() => normalizeModelsDevPayload(payload)).toThrow('unsafe official docs URL')
    }
  })

  test('rejects alternate private IPv4 spellings and zoned IPv6 targets', () => {
    for (const officialDocsUrl of [
      'https://10.0.0.1./docs',
      'https://10.0.0.1../docs',
      'https://10.0.0.1.../docs',
      'https://2130706433/docs',
      'https://0177.0.0.1/docs'
    ]) {
      const payload = fixturePayload()
      payload.openai.doc = officialDocsUrl
      expect(() => normalizeModelsDevPayload(payload)).toThrow('unsafe official docs URL')
    }

    const payload = fixturePayload()
    payload.openai.doc = 'https://[fe80::1%25en0]/docs'
    expect(() => normalizeModelsDevPayload(payload)).toThrow('invalid official docs URL')
  })

  test('bounds the response body before parsing JSON', async () => {
    const response = new Response('x'.repeat(maxModelPricingSourceBytes + 1), { status: 200 })
    await expect(fetchModelPricingSource({ fetcher: async () => response })).rejects.toThrow('exceeds')
  })

  test('rejects an oversized declared body before buffering a response without a stream', async () => {
    const response = new Response(null, {
      status: 200,
      headers: { 'content-length': String(maxModelPricingSourceBytes + 1) }
    })
    await expect(fetchModelPricingSource({ fetcher: async () => response })).rejects.toThrow('exceeds')
  })

  test('keeps the size-limit diagnostic when cancelling an oversized response fails', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(maxModelPricingSourceBytes + 1)))
      },
      cancel() {
        throw new Error('cancel failed')
      }
    })
    await expect(
      fetchModelPricingSource({
        fetcher: async () => new Response(body, { status: 200 })
      })
    ).rejects.toThrow('Model pricing source response exceeds')
  })

  test('rejects redirects instead of following an unvalidated pricing source', async () => {
    let requestInit: RequestInit | undefined
    await expect(
      fetchModelPricingSource({
        fetcher: async (_input, init) => {
          requestInit = init
          return new Response('', { status: 302, headers: { location: 'https://attacker.example/' } })
        }
      })
    ).rejects.toThrow('unexpected redirect HTTP 302')
    expect(requestInit?.redirect).toBe('manual')
  })

  test('reports upstream HTTP failures explicitly', async () => {
    await expect(
      fetchModelPricingSource({
        fetcher: async () => new Response('upstream failed', { status: 503 })
      })
    ).rejects.toThrow('HTTP 503')
  })

  test('rejects invalid UTF-8 instead of replacing bytes before JSON parsing', async () => {
    const invalidUtf8 = new Uint8Array([0x7b, 0x22, 0x6f, 0x70, 0x65, 0x6e, 0x61, 0x69, 0x22, 0x3a, 0xff, 0x7d])
    await expect(
      fetchModelPricingSource({
        fetcher: async () => new Response(invalidUtf8, { status: 200 })
      })
    ).rejects.toThrow('invalid UTF-8')
  })

  test('normalizes AbortError and TimeoutError as explicit source timeouts', async () => {
    for (const name of ['AbortError', 'TimeoutError']) {
      await expect(
        fetchModelPricingSource({
          fetcher: async () => {
            throw Object.assign(new Error(name), { name })
          }
        })
      ).rejects.toThrow('Model pricing source request timed out')
    }
  })

  test('normalizes AbortError and TimeoutError while reading the response body', async () => {
    for (const name of ['AbortError', 'TimeoutError']) {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(Object.assign(new Error(name), { name }))
        }
      })
      await expect(
        fetchModelPricingSource({
          fetcher: async () => new Response(body, { status: 200 })
        })
      ).rejects.toThrow('Model pricing source request timed out')
    }
  })
})

// A catalogue of `count` priced entries kept under one provider, so a size-boundary test costs
// one provider record rather than one per entry.
function pricedCatalogue(count: number) {
  const models: Record<string, unknown> = {}
  for (let index = 0; index < count; index += 1) {
    models[`model-${index}`] = { cost: { input: 1, output: 2 } }
  }
  return {
    openai: {
      doc: 'https://developers.openai.com/api/docs/pricing',
      models
    }
  }
}

function thrownMessage(run: () => unknown) {
  try {
    run()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected the catalogue to be refused, but it was accepted')
}

function fixturePayload() {
  return {
    openai: {
      doc: 'https://developers.openai.com/api/docs/pricing',
      models: {
        'gpt-5.6-sol': {
          id: 'gpt-5.6-sol',
          name: 'GPT-5.6 Sol',
          family: 'gpt-sol',
          last_updated: '2026-07-09',
          limit: { context: 1_050_000, input: 922_000, output: 128_000 },
          cost: {
            input: 5,
            output: 30,
            cache_read: 0.5,
            tiers: [{ input: 10, output: 45, tier: { type: 'context', size: 272000 } }]
          }
        }
      }
    },
    anthropic: {
      doc: 'https://docs.anthropic.com/en/docs/about-claude/pricing',
      models: {
        'claude-sonnet-5': {
          id: 'claude-sonnet-5',
          name: 'Claude Sonnet 5',
          family: 'claude-sonnet',
          last_updated: '2026-06-30',
          limit: { context: 1_000_000, output: 128_000 },
          cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 }
        }
      }
    },
    xai: {
      doc: 'https://docs.x.ai/docs/models',
      models: {
        'grok-4.5': {
          id: 'grok-4.5',
          name: 'Grok 4.5',
          family: 'grok',
          last_updated: '2026-07-08',
          limit: { context: 500_000, output: 500_000 },
          cost: { input: 2, output: 6, cache_read: 0.3 }
        }
      }
    }
  }
}
