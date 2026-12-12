// Standalone copy of the dynamic ccusage pricing-override chain. Only
// scripts/clients-go-gen-pricing-goldens.mts imports this module.
//
// Copied 2026-12-12 (issue #59, stage 2) from:
//   packages/collector/src/model-pricing.ts            (sections A1-A4)
//   packages/collector/src/providers/codex-context-pricing.ts (sections B1-B5)
//
// This module deliberately imports nothing from packages/collector: that
// package is deprecated and is deleted with v0.7.0, while the golden must
// outlive it long enough to be frozen. The accepted trade-off (declared in
// issue #59): the generator no longer tracks the collector's live
// implementation. This copy is guarded only by the golden diff — CI
// regenerates clients/go/internal/pricing/goldens/ccusage-overrides.json from
// it and compares bytes. Changing parsing semantics here is a deliberate act
// that re-mints that golden. Do not import from packages/collector.
//
// One mechanical deviation from a verbatim copy: priceRowIsPositive and
// hasChangingLaterContextTier existed in both source modules with identical
// bodies (the model-pricing versions take the narrower type). The copies here
// keep the wider-typed codex-context-pricing versions and omit the narrower
// duplicates; dead fs/session helpers were dropped.

// ---- from packages/collector/src/model-pricing.ts ----

const modelIdPattern = /^(?![.]{1,2}$).{1,512}$/u
const providerIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/
const controlCharacters = /[\p{Cc}\p{Cf}\p{Cs}]/u

export type CollectorPricingModel = {
  provider: string
  modelId: string
  inputCostPerMillion: number
  outputCostPerMillion: number
  cacheReadCostPerMillion: number | null
  cacheWriteCostPerMillion: number | null
  contextWindow: number
  maxInputTokens: number | null
  pricing: Record<string, unknown>
}

export type CcusagePricingOverride = {
  inputCostPerToken: number
  outputCostPerToken: number
  cacheReadInputTokenCost?: number
  cacheCreationInputTokenCost?: number
  maxInputTokens?: number
  fastMultiplier?: number
  inputCostPerTokenAbove200kTokens?: number
  outputCostPerTokenAbove200kTokens?: number
  cacheReadInputTokenCostAbove200kTokens?: number
  cacheCreationInputTokenCostAbove200kTokens?: number
}

type JsonRecord = Record<string, unknown>

export function createCcusagePricingOverrides(
  models: readonly CollectorPricingModel[],
  fallbackConfig?: JsonRecord
): Record<string, CcusagePricingOverride> {
  const dynamicOverrides: Record<string, CcusagePricingOverride> = {}
  for (const model of selectUnambiguousDynamicPricingModels(models)) {
    const override = toCcusagePricingOverride(model)
    if (override) dynamicOverrides[model.modelId] = override
  }
  for (const [modelId, override] of officialAnchorOverrides(models, dynamicOverrides)) {
    dynamicOverrides[modelId] = override
  }
  applyCaseVariantAliases(models, dynamicOverrides)
  return mergePricingOverrides(
    fallbackConfig ? readPricingOverrides(fallbackConfig) : {},
    dynamicOverrides,
    {},
    nonRepresentableContextPricingModelIds(models, dynamicOverrides)
  )
}

// ccusage matches an override key to the model name it sees in a session by folding provider
// prefixes and variant suffixes, so a key like `xiaomi/mimo-v2.6-flash-uncensored` can price a
// plain `mimo-v2.6-flash` day. When the base id is unresolved (its reseller rows disagree) that
// folding key is the only one left and it wins — one machine billed 3.6x the official rate for
// mimo-v2.6-flash this way. An exact key beats a folding one, so the official vendor row is
// emitted as the base id's own key and restores the right rate.
//
// Only an official row is used. Falling back to a reseller row would re-introduce exactly the
// ambiguity the unresolved id was dropped for, and turning that into an explicit anchor would
// launder an arbitrary reseller price into an authoritative one.
function officialAnchorOverrides(
  models: readonly CollectorPricingModel[],
  emitted: Readonly<Record<string, CcusagePricingOverride>>
): Array<[string, CcusagePricingOverride]> {
  const byBase = new Map<string, CollectorPricingModel[]>()
  for (const model of models) {
    const base = foldToBaseModelId(model.modelId)
    if (base === model.modelId.trim().toLowerCase()) continue
    const entries = byBase.get(base) ?? []
    entries.push(model)
    byBase.set(base, entries)
  }
  if (byBase.size === 0) return []

  const haveExact = new Set(Object.keys(emitted).map((key) => key.trim().toLowerCase()))
  const byId = new Map<string, CollectorPricingModel[]>()
  for (const model of models) {
    const id = model.modelId.trim().toLowerCase()
    if (!byBase.has(id) || haveExact.has(id)) continue
    const entries = byId.get(id) ?? []
    entries.push(model)
    byId.set(id, entries)
  }

  const anchors: Array<[string, CcusagePricingOverride]> = []
  for (const [, rows] of byId) {
    const official = pickAnchorOfficialRow(rows)
    if (!official) continue
    const override = toCcusagePricingOverride(official)
    if (override) anchors.push([rows[0]!.modelId, override])
  }
  return anchors
}

// Several official vendors can price one id differently — an international and
// a domestic endpoint of the same vendor is the common case. Picking the first
// match would make the anchor depend on the order rows arrive in, and that order
// comes from the server's `ORDER BY provider, model_id`; a change there would
// silently move what every collector bills. Sort first so the choice is a
// property of this function, not of how the catalogue happened to be serialized.
function pickAnchorOfficialRow(rows: readonly CollectorPricingModel[]): CollectorPricingModel | null {
  const officials = rows
    .filter((row) => officialVendorProviderIds.has(row.provider.trim().toLowerCase()) && priceRowIsPositive(row))
    .sort((left, right) => compareProviderThenId(left, right))
  return officials[0] ?? null
}

function compareProviderThenId(left: CollectorPricingModel, right: CollectorPricingModel) {
  const leftProvider = left.provider.trim().toLowerCase()
  const rightProvider = right.provider.trim().toLowerCase()
  if (leftProvider !== rightProvider) return leftProvider < rightProvider ? -1 : 1
  return left.modelId < right.modelId ? -1 : left.modelId > right.modelId ? 1 : 0
}

// ccusage matches an override key case-sensitively: a session model `GLM-5.3-Flash` is not priced
// by a `glm-5.3-flash` key. The catalogue publishes both spellings for the same id, and the
// collapse emits only the representative's, so the other spelling stays unpriced on machines whose
// logs use it. Emit the same override under every spelling the catalogue publishes for that id.
//
// Aliases are only added for ids that already have an emitted override, so this cannot resurrect a
// group the collapse dropped for disagreeing rows, and it never invents a spelling the catalogue
// does not publish.
function applyCaseVariantAliases(
  models: readonly CollectorPricingModel[],
  overrides: Record<string, CcusagePricingOverride>
): void {
  const spellings = new Map<string, Set<string>>()
  for (const model of models) {
    const key = model.modelId.trim().toLowerCase()
    const set = spellings.get(key) ?? new Set<string>()
    set.add(model.modelId)
    spellings.set(key, set)
  }
  for (const [key, override] of Object.entries(overrides)) {
    const set = spellings.get(key.trim().toLowerCase())
    if (!set) continue
    for (const spelling of set) {
      if (!Object.hasOwn(overrides, spelling)) overrides[spelling] = override
    }
  }
}

// The bases ccusage may fold a key onto: drop `:tag` segments, drop the provider prefix, then
// drop fine-tune variant suffixes. Kept deliberately narrow — only the folding cases observed
// on real data — because over-folding would anchor ids ccusage never conflates.
//
// Both suffixes are tried and each is stripped once, matching the Go port: a catalogue id
// ending `-abliterated-uncensored` folds to the same base on both sides. (A single non-global
// replace would leave the Go side anchoring a base the TS side never sees.)
const variantSuffixes = ['-uncensored', '-abliterated'] as const

export function foldToBaseModelId(modelId: string): string {
  const withoutTags = modelId
    .trim()
    .toLowerCase()
    .replace(/:[^:/]*/g, '')
  const segments = withoutTags.split('/')
  let base = segments[segments.length - 1] ?? withoutTags
  for (const suffix of variantSuffixes) {
    if (base.endsWith(suffix)) base = base.slice(0, -suffix.length)
  }
  return base
}

export function toCcusagePricingOverride(model: CollectorPricingModel): CcusagePricingOverride | null {
  if (!isFiniteNonNegative(model.inputCostPerMillion) || !isFiniteNonNegative(model.outputCostPerMillion)) return null
  const override: CcusagePricingOverride = {
    inputCostPerToken: model.inputCostPerMillion / 1_000_000,
    outputCostPerToken: model.outputCostPerMillion / 1_000_000
  }
  if (model.cacheReadCostPerMillion !== null) {
    override.cacheReadInputTokenCost = model.cacheReadCostPerMillion / 1_000_000
  }
  if (model.cacheWriteCostPerMillion !== null) {
    override.cacheCreationInputTokenCost = model.cacheWriteCostPerMillion / 1_000_000
  }
  if (model.contextWindow > 0) override.maxInputTokens = model.contextWindow

  const contextTiers = readContextTiers(model.pricing)
  const contextTier = contextTiers[0]
  if (contextTier?.threshold === 200_000 && !hasChangingLaterContextTier(contextTiers)) {
    override.inputCostPerTokenAbove200kTokens = contextTier.input / 1_000_000
    override.outputCostPerTokenAbove200kTokens = contextTier.output / 1_000_000
    if (contextTier.cacheRead !== null) {
      override.cacheReadInputTokenCostAbove200kTokens = contextTier.cacheRead / 1_000_000
    }
    if (contextTier.cacheWrite !== null) {
      override.cacheCreationInputTokenCostAbove200kTokens = contextTier.cacheWrite / 1_000_000
    }
  }

  const multiplier = readMultiplier(model.pricing)
  if (multiplier !== null) override.fastMultiplier = multiplier
  return override
}

export function validateModelPricingResponse(payload: unknown): {
  models: CollectorPricingModel[]
  nextCursor: string | null
} {
  const root = asRecord(payload, 'pricing response')
  if (!Array.isArray(root.models)) throw new Error('Model pricing response is missing models')
  const models = root.models.map((value, index) => normalizeCatalogueModel(value, `models[${index}]`))
  const nextCursor = root.nextCursor ?? null
  if (nextCursor !== null && (typeof nextCursor !== 'string' || nextCursor.length === 0)) {
    throw new Error('Model pricing response returned an invalid nextCursor')
  }
  return { models, nextCursor }
}

function mergePricingOverrides(
  bundled: Record<string, unknown>,
  dynamic: Record<string, unknown>,
  explicit: Record<string, unknown>,
  nonRepresentableContextPricingModelIds: ReadonlySet<string> = new Set()
) {
  const result: Record<string, CcusagePricingOverride> = {}
  for (const [layerIndex, layer] of [bundled, dynamic, explicit].entries()) {
    for (const [modelId, value] of Object.entries(layer)) {
      const previous = result[modelId]
      if (isRecord(value)) {
        const base = { ...(previous ?? {}) }
        if (layerIndex === 1 && nonRepresentableContextPricingModelIds.has(modelId)) {
          for (const key of longContextOverrideKeys) delete base[key]
        }
        result[modelId] = {
          ...base,
          ...value
        } as CcusagePricingOverride
      } else {
        // Keep invalid user-provided values visible to ccusage validation rather
        // than silently dropping them during the precedence merge.
        result[modelId] = value as CcusagePricingOverride
      }
    }
  }
  return result
}

const longContextOverrideKeys = [
  'cacheCreationInputTokenCostAbove200kTokens',
  'cacheReadInputTokenCostAbove200kTokens',
  'inputCostPerTokenAbove200kTokens',
  'outputCostPerTokenAbove200kTokens'
] as const

function nonRepresentableContextPricingModelIds(
  models: readonly CollectorPricingModel[],
  overrides: Record<string, unknown>
) {
  return new Set(
    models
      .filter((model) => Object.prototype.hasOwnProperty.call(overrides, model.modelId))
      .filter((model) => {
        const tiers = readContextTiers(model.pricing)
        return tiers.length > 0 && (tiers[0]?.threshold !== 200_000 || hasChangingLaterContextTier(tiers))
      })
      .map((model) => model.modelId)
  )
}

function readPricingOverrides(config: JsonRecord) {
  const defaults = isRecord(config.defaults) ? config.defaults : null
  const value = defaults && isRecord(defaults.pricingOverrides) ? defaults.pricingOverrides : {}
  return value as Record<string, CcusagePricingOverride>
}

function normalizeCatalogueModel(value: unknown, path: string): CollectorPricingModel {
  const row = asRecord(value, path)
  const provider = requiredString(row.provider, `${path}.provider`)
  if (!providerIdPattern.test(provider)) throw new Error(`Invalid model pricing provider: ${provider}`)
  const modelId = requiredString(row.modelId, `${path}.modelId`)
  if (!modelIdPattern.test(modelId) || controlCharacters.test(modelId)) {
    throw new Error(`Invalid model pricing model id: ${JSON.stringify(modelId)}`)
  }
  const inputCostPerMillion = requiredNonNegativeNumber(row.inputCostPerMillion, `${path}.inputCostPerMillion`)
  const outputCostPerMillion = requiredNonNegativeNumber(row.outputCostPerMillion, `${path}.outputCostPerMillion`)
  const cacheReadCostPerMillion = nullableNonNegativeNumber(
    row.cacheReadCostPerMillion,
    `${path}.cacheReadCostPerMillion`
  )
  const cacheWriteCostPerMillion = nullableNonNegativeNumber(
    row.cacheWriteCostPerMillion,
    `${path}.cacheWriteCostPerMillion`
  )
  const contextWindow = requiredNonNegativeInteger(row.contextWindow, `${path}.contextWindow`)
  const maxInputTokens = nullableNonNegativeInteger(row.maxInputTokens, `${path}.maxInputTokens`)
  let pricing: unknown = row.pricing
  if (pricing === undefined && typeof row.pricingJson === 'string') {
    try {
      pricing = JSON.parse(row.pricingJson) as unknown
    } catch {
      throw new Error(`Invalid model pricing pricingJson for ${provider}/${modelId}`)
    }
  }
  if (!isRecord(pricing)) throw new Error(`Missing model pricing object for ${provider}/${modelId}`)
  validateContextPricing(pricing, `${provider}/${modelId}`)
  return {
    provider,
    modelId,
    inputCostPerMillion,
    outputCostPerMillion,
    cacheReadCostPerMillion,
    cacheWriteCostPerMillion,
    contextWindow,
    maxInputTokens,
    pricing
  }
}

function assertUniqueModels(models: readonly CollectorPricingModel[]) {
  const seen = new Set<string>()
  for (const model of models) {
    const key = `${model.provider}\u0000${model.modelId}`
    if (seen.has(key)) throw new Error(`Duplicate model pricing row: ${key}`)
    seen.add(key)
  }
}

type ContextPricingTier = {
  threshold: number
  input: number
  output: number
  cacheRead: number | null
  cacheWrite: number | null
}

function readContextTiers(pricing: Record<string, unknown>): ContextPricingTier[] {
  const candidates: Array<Record<string, unknown>> = []
  if (Array.isArray(pricing.tiers)) {
    for (const value of pricing.tiers) if (isRecord(value)) candidates.push(value)
  }
  const parsedExplicit = candidates
    .map((value) => {
      const tier = isRecord(value.tier) ? value.tier : null
      const type = tier?.type
      const threshold = tier?.size
      if (type !== 'context' || !isSafePositiveInteger(threshold)) return null
      const input = finiteNonNegative(value.input)
      const output = finiteNonNegative(value.output)
      if (input === null || output === null) return null
      return {
        threshold,
        input,
        output,
        cacheRead: nullableFiniteNonNegative(value.cache_read),
        cacheWrite: nullableFiniteNonNegative(value.cache_write)
      }
    })
    .filter((value): value is NonNullable<typeof value> => value !== null)
    .sort((left, right) => left.threshold - right.threshold)
  if (parsedExplicit.length > 0) return parsedExplicit
  if (!isRecord(pricing.context_over_200k)) return []
  const fallback = parseContextTier({ ...pricing.context_over_200k, tier: { type: 'context', size: 200_000 } })
  return fallback ? [fallback] : []
}

function parseContextTier(value: Record<string, unknown>) {
  const tier = isRecord(value.tier) ? value.tier : null
  const type = tier?.type
  const threshold = tier?.size
  if (type !== 'context' || !isSafePositiveInteger(threshold)) return null
  const input = finiteNonNegative(value.input)
  const output = finiteNonNegative(value.output)
  if (input === null || output === null) return null
  return {
    threshold,
    input,
    output,
    cacheRead: nullableFiniteNonNegative(value.cache_read),
    cacheWrite: nullableFiniteNonNegative(value.cache_write)
  }
}

function validateContextPricing(pricing: Record<string, unknown>, modelLabel: string) {
  if (pricing.tiers !== undefined) {
    if (!Array.isArray(pricing.tiers)) throw new Error(`Invalid context pricing tiers for ${modelLabel}`)
    for (const [index, value] of pricing.tiers.entries()) {
      if (!isRecord(value)) throw new Error(`Invalid context pricing tier ${modelLabel}[${index}]`)
      const tier = value.tier
      if (tier === undefined) continue
      if (!isRecord(tier)) throw new Error(`Invalid context pricing tier ${modelLabel}[${index}]`)
      if (tier.type !== 'context') continue
      if (!isSafePositiveInteger(tier.size)) {
        throw new Error(`Invalid context pricing threshold for ${modelLabel}[${index}]`)
      }
      for (const key of ['input', 'output']) {
        if (!isFiniteNonNegative(value[key])) {
          throw new Error(`Invalid context pricing ${key} for ${modelLabel}[${index}]`)
        }
      }
      for (const key of ['cache_read', 'cache_write']) {
        if (value[key] !== undefined && value[key] !== null && !isFiniteNonNegative(value[key])) {
          throw new Error(`Invalid context pricing ${key} for ${modelLabel}[${index}]`)
        }
      }
    }
  }
  if (pricing.context_over_200k !== undefined) {
    if (!isRecord(pricing.context_over_200k)) throw new Error(`Invalid context_over_200k pricing for ${modelLabel}`)
    for (const key of ['input', 'output']) {
      if (!isFiniteNonNegative(pricing.context_over_200k[key])) {
        throw new Error(`Invalid context_over_200k ${key} pricing for ${modelLabel}`)
      }
    }
    for (const key of ['cache_read', 'cache_write']) {
      const value = pricing.context_over_200k[key]
      if (value !== undefined && value !== null && !isFiniteNonNegative(value)) {
        throw new Error(`Invalid context_over_200k ${key} pricing for ${modelLabel}`)
      }
    }
  }
  for (const key of ['fastMultiplier', 'fast_multiplier', 'priorityMultiplier', 'priority_multiplier']) {
    const value = pricing[key]
    if (value !== undefined && value !== null && !finitePositive(value)) {
      throw new Error(`Invalid ${key} pricing for ${modelLabel}`)
    }
  }
}

function readMultiplier(pricing: Record<string, unknown>) {
  for (const key of ['fastMultiplier', 'fast_multiplier']) {
    const value = finitePositive(pricing[key])
    if (value !== null) return value
  }
  return null
}

function asRecord(value: unknown, path: string): JsonRecord {
  if (!isRecord(value)) throw new Error(`Model pricing ${path} must be an object`)
  return value
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function requiredString(value: unknown, path: string) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Model pricing ${path} must be a string`)
  return value
}

function requiredTimestamp(value: unknown, path: string) {
  const result = requiredString(value, path)
  if (!Number.isFinite(Date.parse(result))) throw new Error(`Model pricing ${path} must be an ISO timestamp`)
  return result
}

function requiredNonNegativeNumber(value: unknown, path: string) {
  const result = finiteNonNegative(value)
  if (result === null) throw new Error(`Model pricing ${path} must be a finite non-negative number`)
  return result
}

function nullableNonNegativeNumber(value: unknown, path: string) {
  if (value === null || value === undefined) return null
  return requiredNonNegativeNumber(value, path)
}

function nullableNonNegativeInteger(value: unknown, path: string) {
  if (value === null || value === undefined) return null
  if (!isSafeNonNegativeInteger(value)) throw new Error(`Model pricing ${path} must be a non-negative integer`)
  return value
}

function requiredNonNegativeInteger(value: unknown, path: string) {
  if (!isSafeNonNegativeInteger(value)) throw new Error(`Model pricing ${path} must be a non-negative integer`)
  return value
}

function finiteNonNegative(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function nullableFiniteNonNegative(value: unknown) {
  if (value === null || value === undefined) return null
  return finiteNonNegative(value)
}

function finitePositive(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isSafePositiveInteger(value: unknown): value is number {
  return isSafeNonNegativeInteger(value) && value > 0
}

function isFiniteNonNegative(value: unknown): value is number {
  return finiteNonNegative(value) !== null
}

function isAbortError(error: unknown) {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

// ---- from packages/collector/src/providers/codex-context-pricing.ts ----

const defaultLongContextThreshold = 200_000

type PricingRates = {
  input: number
  output: number
  cacheRead: number
  cacheCreation: number
}

export type CodexContextPricingRule = {
  modelIds: readonly string[]
  threshold: number
  standard: PricingRates
  longContext: PricingRates
  fastMultiplier?: number
  priorityMultiplier?: number
}

export const codexContextPricingRules: readonly CodexContextPricingRule[] = [
  {
    modelIds: ['gpt-5.6-sol', 'gpt-5.6'],
    threshold: 272_000,
    standard: {
      input: 4 / 1_000_000,
      output: 20 / 1_000_000,
      cacheRead: 0.4 / 1_000_000,
      cacheCreation: 5 / 1_000_000
    },
    longContext: {
      input: 8 / 1_000_000,
      output: 30 / 1_000_000,
      cacheRead: 0.8 / 1_000_000,
      cacheCreation: 10 / 1_000_000
    },
    fastMultiplier: 2
  },
  {
    modelIds: ['gpt-5.6-terra'],
    threshold: 272_000,
    standard: {
      input: 2 / 1_000_000,
      output: 12 / 1_000_000,
      cacheRead: 0.2 / 1_000_000,
      cacheCreation: 2.5 / 1_000_000
    },
    longContext: {
      input: 4 / 1_000_000,
      output: 18 / 1_000_000,
      cacheRead: 0.4 / 1_000_000,
      cacheCreation: 5 / 1_000_000
    },
    fastMultiplier: 2
  },
  {
    modelIds: ['gpt-5.6-luna'],
    threshold: 272_000,
    standard: {
      input: 0.2 / 1_000_000,
      output: 1.2 / 1_000_000,
      cacheRead: 0.02 / 1_000_000,
      cacheCreation: 0.25 / 1_000_000
    },
    longContext: {
      input: 0.4 / 1_000_000,
      output: 1.8 / 1_000_000,
      cacheRead: 0.04 / 1_000_000,
      cacheCreation: 0.5 / 1_000_000
    },
    fastMultiplier: 2
  },
  {
    modelIds: ['gpt-5.5'],
    threshold: 272_000,
    standard: {
      input: 5 / 1_000_000,
      output: 30 / 1_000_000,
      cacheRead: 0.5 / 1_000_000,
      cacheCreation: 0
    },
    longContext: {
      input: 10 / 1_000_000,
      output: 45 / 1_000_000,
      cacheRead: 1 / 1_000_000,
      cacheCreation: 0
    },
    fastMultiplier: 2.5
  },
  {
    modelIds: ['gpt-5.5-pro'],
    threshold: 272_000,
    standard: {
      input: 30 / 1_000_000,
      output: 180 / 1_000_000,
      cacheRead: 0,
      cacheCreation: 0
    },
    longContext: {
      input: 60 / 1_000_000,
      output: 270 / 1_000_000,
      cacheRead: 0,
      cacheCreation: 0
    }
  },
  {
    modelIds: ['gpt-5.4'],
    threshold: 272_000,
    standard: {
      input: 2.5 / 1_000_000,
      output: 15 / 1_000_000,
      cacheRead: 0.25 / 1_000_000,
      cacheCreation: 0
    },
    longContext: {
      input: 5 / 1_000_000,
      output: 22.5 / 1_000_000,
      cacheRead: 0.5 / 1_000_000,
      cacheCreation: 0
    },
    fastMultiplier: 2
  },
  {
    modelIds: ['gpt-5.4-pro'],
    threshold: 272_000,
    standard: {
      input: 30 / 1_000_000,
      output: 180 / 1_000_000,
      cacheRead: 0,
      cacheCreation: 0
    },
    longContext: {
      input: 60 / 1_000_000,
      output: 270 / 1_000_000,
      cacheRead: 0,
      cacheCreation: 0
    }
  },
  {
    modelIds: ['grok-4.5'],
    threshold: defaultLongContextThreshold,
    standard: {
      input: 2 / 1_000_000,
      output: 6 / 1_000_000,
      cacheRead: 0.3 / 1_000_000,
      cacheCreation: 0
    },
    longContext: {
      input: 4 / 1_000_000,
      output: 12 / 1_000_000,
      cacheRead: 0.6 / 1_000_000,
      cacheCreation: 0
    }
  }
]

export type DynamicCodexPricingModel = {
  provider?: string
  modelId: string
  inputCostPerMillion: number
  outputCostPerMillion: number
  cacheReadCostPerMillion: number | null
  cacheWriteCostPerMillion: number | null
  pricing: Readonly<Record<string, unknown>>
}

export function buildCodexContextPricingRules(
  models: readonly DynamicCodexPricingModel[],
  baseRules: readonly CodexContextPricingRule[] = codexContextPricingRules,
  stderr?: (line: string) => void,
  excludedModelIds: ReadonlySet<string> = new Set()
) {
  const knownBaseIds = new Set(
    baseRules.flatMap((rule) => rule.modelIds.map((modelId) => modelId.trim().toLowerCase()))
  )
  const excluded = new Set<string>()
  for (const modelId of excludedModelIds) {
    const normalized = modelId.trim().toLowerCase()
    excluded.add(normalized)
    excluded.add(normalizeModelIdWithBases(normalized, knownBaseIds))
  }
  const rules: CodexContextPricingRule[] = baseRules
    .map((rule) => ({
      ...rule,
      modelIds: rule.modelIds.filter((modelId) => {
        const normalized = modelId.trim().toLowerCase()
        return !excluded.has(normalized) && !excluded.has(normalizeModelIdWithBases(normalized, knownBaseIds))
      }),
      standard: { ...rule.standard },
      longContext: { ...rule.longContext }
    }))
    .filter((rule) => rule.modelIds.length > 0)
  const ruleById = new Map<string, CodexContextPricingRule>()
  const baseModelBases = new Set(rules.flatMap((rule) => rule.modelIds.map((model) => model.trim().toLowerCase())))
  for (const rule of rules) {
    for (const modelId of rule.modelIds) {
      ruleById.set(normalizeModelIdWithBases(modelId, baseModelBases), rule)
    }
  }

  // Skips are collected and reported once per reason class below: the
  // catalogue gains and loses these models daily, and a line per model ran to
  // hundreds per scan and buried real warnings in the sync log.
  const multiTierSkipped: string[] = []
  const cacheSkipped: { modelId: string; missing: string[] }[] = []
  for (const model of selectUnambiguousDynamicPricingModels(models)) {
    const normalizedModelId = normalizeModelIdWithBases(model.modelId, baseModelBases)
    if (excluded.has(model.modelId.trim().toLowerCase()) || excluded.has(normalizedModelId)) continue
    const tier = readDynamicContextTier(model.pricing)
    const existing = ruleById.get(normalizedModelId)
    if (!tier) {
      // A single threshold rule cannot safely represent changing prices across
      // multiple published context tiers. Remove only this model from a shared
      // static rule instead of silently repricing it with stale rates.
      if (hasChangingDynamicContextTiers(model.pricing)) {
        removeContextPricingRuleForModel(rules, ruleById, normalizedModelId, baseModelBases)
        multiTierSkipped.push(model.modelId)
      }
      continue
    }
    const standard = dynamicRates(model, existing?.standard)
    const longContext = dynamicLongContextRates(model, tier, existing?.longContext)
    if (!standard || !longContext) {
      const missingCachePrices = [
        standard?.cacheRead === undefined || longContext?.cacheRead === undefined ? 'cache-read' : null,
        standard?.cacheCreation === undefined || longContext?.cacheCreation === undefined ? 'cache-write' : null
      ].filter((value): value is string => value !== null)
      cacheSkipped.push({ modelId: model.modelId, missing: missingCachePrices })
      continue
    }
    if (existing) removeContextPricingRuleForModel(rules, ruleById, normalizedModelId, baseModelBases)
    const dynamicRule: CodexContextPricingRule = {
      modelIds: [...new Set([model.modelId, normalizedModelId])],
      threshold: tier.threshold,
      standard,
      longContext,
      fastMultiplier: readDynamicMultiplier(model.pricing) ?? existing?.fastMultiplier,
      priorityMultiplier: readDynamicPriorityMultiplier(model.pricing) ?? existing?.priorityMultiplier
    }
    rules.push(dynamicRule)
    ruleById.set(normalizedModelId, dynamicRule)
  }
  if (multiTierSkipped.length > 0) {
    stderr?.(
      skipSummaryLine(
        'with multiple changing context tiers (cannot be represented by the request-level rule)',
        multiTierSkipped
      )
    )
  }
  // One line per distinct missing-price set, so `cache-read` alone stays
  // distinguishable from `cache-read, cache-write`.
  const byMissing = new Map<string, string[]>()
  for (const skip of cacheSkipped) {
    const key = skip.missing.join(', ')
    const ids = byMissing.get(key)
    if (ids) ids.push(skip.modelId)
    else byMissing.set(key, [skip.modelId])
  }
  for (const [key, modelIds] of byMissing) {
    stderr?.(skipSummaryLine(`with incomplete cache pricing (${key})`, modelIds))
  }
  return rules
}

// skipSummaryLine is the one-line form of a dynamic-context-rule skip:
// "TokenBoard model pricing: skipping dynamic Codex context rule for N models
// <reason>: <model ids>". A model id is catalogue data, but the line lands in
// the sync log, so oneLineForLog keeps a crafted id from injecting line breaks.
function skipSummaryLine(reason: string, modelIds: readonly string[]): string {
  const plural = modelIds.length === 1 ? 'model' : 'models'
  return `TokenBoard model pricing: skipping dynamic Codex context rule for ${modelIds.length} ${plural} ${reason}: ${modelIds.map(oneLineForLog).join(', ')}`
}

function oneLineForLog(value: string): string {
  return value.replace(/[\r\n]/g, ' ')
}

function removeContextPricingRuleForModel(
  rules: CodexContextPricingRule[],
  ruleById: Map<string, CodexContextPricingRule>,
  normalizedModelId: string,
  knownModelBases: ReadonlySet<string>
) {
  const existing = ruleById.get(normalizedModelId)
  if (!existing) return

  for (const [key, value] of ruleById) {
    if (value === existing) ruleById.delete(key)
  }

  const remainingModelIds = existing.modelIds.filter(
    (modelId) => normalizeModelIdWithBases(modelId, knownModelBases) !== normalizedModelId
  )
  const index = rules.indexOf(existing)
  if (remainingModelIds.length === 0) {
    if (index >= 0) rules.splice(index, 1)
    return
  }

  const replacement = { ...existing, modelIds: remainingModelIds }
  if (index >= 0) rules[index] = replacement
  for (const modelId of remainingModelIds) {
    ruleById.set(normalizeModelIdWithBases(modelId, knownModelBases), replacement)
  }
}

/**
 * The catalogue is provider-scoped while Codex records only carry a model id.
 * Rows for the same id whose prices disagree cannot be told apart, so the id
 * stays with the static fallback (or unresolved). When every priced row
 * agrees exactly, though, no information is lost by collapsing the group to
 * one representative: prefer the official vendor row (a known provider id)
 * and fall back to input order. All-zero rows only collapse with other
 * all-zero rows — a free-tier promo must not leak into a priced group, and
 * a priced row must not be dragged to zero by a promo row. The representative
 * is picked from the same group the agreement check compares, so an official
 * vendor's $0 placeholder row can never represent a group that has real prices.
 */
export function selectUnambiguousDynamicPricingModels<T extends CollectorPricingModelLike>(models: readonly T[]) {
  const byModelId = new Map<string, T[]>()
  for (const model of models) {
    const key = model.modelId.trim().toLowerCase()
    const entries = byModelId.get(key) ?? []
    entries.push(model)
    byModelId.set(key, entries)
  }
  const collapsed = new Map<string, T>()
  for (const [key, entries] of byModelId) {
    if (entries.length === 1) {
      collapsed.set(key, entries[0])
      continue
    }
    if (!dynamicPriceRowsAgree(entries)) continue
    collapsed.set(key, pickCollapsedRepresentative(dynamicPriceAgreementGroup(entries)))
  }
  return models.filter((model) => collapsed.get(model.modelId.trim().toLowerCase()) === model)
}

type CollectorPricingModelLike = {
  modelId: string
  provider?: string
  inputCostPerMillion: number
  outputCostPerMillion: number
  cacheReadCostPerMillion: number | null
  cacheWriteCostPerMillion: number | null
  pricing: Readonly<Record<string, unknown>>
}

/** Rows agree when their priced signature is identical; all-zero rows compare only with all-zero rows. */
function dynamicPriceRowsAgree(entries: readonly CollectorPricingModelLike[]) {
  const group = dynamicPriceAgreementGroup(entries)
  const signature = priceRowSignature(group[0])
  return group.every((entry) => priceRowSignature(entry) === signature)
}

/**
 * The rows the agreement check and the representative choice both see. When any row carries a
 * real price, zero rows drop out of the group entirely — including an official vendor's $0
 * placeholder row, which would otherwise win the representative pick and silently price the
 * model as free. Only when the whole group is zero-priced do zero rows compare with each other.
 */
function dynamicPriceAgreementGroup<T extends CollectorPricingModelLike>(entries: readonly T[]): readonly T[] {
  const priced = entries.filter((entry) => priceRowIsPositive(entry))
  return priced.length > 0 ? priced : entries
}

function priceRowIsPositive(entry: CollectorPricingModelLike) {
  return entry.inputCostPerMillion > 0 || entry.outputCostPerMillion > 0
}

function priceRowSignature(entry: CollectorPricingModelLike) {
  // `pricing` is compared with its keys sorted, matching the Go port's json.Marshal.
  // JSON.stringify preserves insertion order, so two rows carrying the same object in a
  // different key order would look different here and identical there — the two clients
  // would then disagree about whether an id is ambiguous. The catalogue is serialized by
  // one process today so the orders happen to match, but nothing in the contract says so.
  return JSON.stringify([
    entry.inputCostPerMillion,
    entry.outputCostPerMillion,
    entry.cacheReadCostPerMillion,
    entry.cacheWriteCostPerMillion,
    sortJsonKeys(entry.pricing ?? null)
  ])
}

/** Recursively rebuilds a JSON value with object keys in code-point order. */
function sortJsonKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortJsonKeys)
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  )
  return Object.fromEntries(entries.map(([key, entry]) => [key, sortJsonKeys(entry)]))
}

export const officialVendorProviderIds = new Set([
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'moonshotai',
  'zhipuai',
  'zai',
  'xiaomi',
  'alibaba',
  'xai',
  'minimax',
  'nvidia',
  'longcat'
])

// Rows that agree on price can still disagree on context window, and the
// representative carries its own into maxInputTokens. Picking the first match
// would make that value depend on the order rows arrive in — and that order is
// the catalogue's `ORDER BY`, not a property of this code. Prefer an official
// vendor, then the alphabetically first provider, so the choice is reproducible.
function pickCollapsedRepresentative<T extends CollectorPricingModelLike>(entries: readonly T[]): T {
  return [...entries].sort((left, right) => {
    const leftOfficial = officialVendorProviderIds.has((left.provider ?? '').trim().toLowerCase())
    const rightOfficial = officialVendorProviderIds.has((right.provider ?? '').trim().toLowerCase())
    if (leftOfficial !== rightOfficial) return leftOfficial ? -1 : 1
    const leftProvider = (left.provider ?? '').trim().toLowerCase()
    const rightProvider = (right.provider ?? '').trim().toLowerCase()
    if (leftProvider !== rightProvider) return leftProvider < rightProvider ? -1 : 1
    return left.modelId < right.modelId ? -1 : left.modelId > right.modelId ? 1 : 0
  })[0]!
}

function normalizeModelIdWithBases(value: string, knownModelBases: ReadonlySet<string>) {
  const normalized = value.trim().toLowerCase()
  const datedModel = /^(.+)-(\d{4})(\d{2})(\d{2})$/.exec(normalized)
  if (!datedModel) return normalized
  const year = Number(datedModel[2])
  const month = Number(datedModel[3])
  const day = Number(datedModel[4])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return normalized
  }
  const base = datedModel[1] ?? normalized
  return knownModelBases.has(base) ? base : normalized
}

function dynamicRates(model: DynamicCodexPricingModel, fallback?: PricingRates): PricingRates | null {
  const cacheRead =
    model.cacheReadCostPerMillion === null ? fallback?.cacheRead : model.cacheReadCostPerMillion / 1_000_000
  const cacheCreation =
    model.cacheWriteCostPerMillion === null ? fallback?.cacheCreation : model.cacheWriteCostPerMillion / 1_000_000
  if (cacheRead === undefined || cacheCreation === undefined) return null
  return {
    input: model.inputCostPerMillion / 1_000_000,
    output: model.outputCostPerMillion / 1_000_000,
    cacheRead,
    cacheCreation
  }
}

function dynamicLongContextRates(
  model: DynamicCodexPricingModel,
  tier: {
    input: number
    output: number
    cacheRead: number | null
    cacheWrite: number | null
  },
  fallback?: PricingRates
): PricingRates | null {
  const cacheRead =
    tier.cacheRead === null
      ? model.cacheReadCostPerMillion === null
        ? fallback?.cacheRead
        : model.cacheReadCostPerMillion / 1_000_000
      : tier.cacheRead / 1_000_000
  const cacheCreation =
    tier.cacheWrite === null
      ? model.cacheWriteCostPerMillion === null
        ? fallback?.cacheCreation
        : model.cacheWriteCostPerMillion / 1_000_000
      : tier.cacheWrite / 1_000_000
  if (cacheRead === undefined || cacheCreation === undefined) return null
  return {
    input: tier.input / 1_000_000,
    output: tier.output / 1_000_000,
    cacheRead,
    cacheCreation
  }
}

function readDynamicContextTier(pricing: Readonly<Record<string, unknown>>) {
  const parsedExplicit = readDynamicContextTiers(pricing)
  if (parsedExplicit[0] && !hasChangingLaterContextTier(parsedExplicit)) return parsedExplicit[0]
  if (parsedExplicit[0]) return null
  if (!isRecord(pricing.context_over_200k)) return null
  return parseDynamicContextTier({ ...pricing.context_over_200k, tier: { type: 'context', size: 200_000 } })
}

function hasChangingDynamicContextTiers(pricing: Readonly<Record<string, unknown>>) {
  const tiers = readDynamicContextTiers(pricing)
  return tiers.length > 0 && hasChangingLaterContextTier(tiers)
}

function readDynamicContextTiers(pricing: Readonly<Record<string, unknown>>) {
  const values: Array<Record<string, unknown>> = []
  if (Array.isArray(pricing.tiers)) {
    for (const value of pricing.tiers) {
      if (isRecord(value)) values.push(value)
    }
  }
  return values
    .map((value) => {
      const tier = isRecord(value.tier) ? value.tier : null
      const threshold = tier?.type === 'context' ? tier.size : null
      if (!isSafePositiveInteger(threshold)) return null
      const input = finiteNonNegative(value.input)
      const output = finiteNonNegative(value.output)
      if (input === null || output === null) return null
      return {
        threshold,
        input,
        output,
        cacheRead: nullableFiniteNonNegative(value.cache_read),
        cacheWrite: nullableFiniteNonNegative(value.cache_write)
      }
    })
    .filter((value): value is NonNullable<typeof value> => value !== null)
    .sort((left, right) => left.threshold - right.threshold)
}

function hasChangingLaterContextTier(
  tiers: ReadonlyArray<{
    input: number
    output: number
    cacheRead: number | null
    cacheWrite: number | null
  }>
) {
  const first = tiers[0]
  if (!first) return false
  return tiers
    .slice(1)
    .some(
      (tier) =>
        tier.input !== first.input ||
        tier.output !== first.output ||
        tier.cacheRead !== first.cacheRead ||
        tier.cacheWrite !== first.cacheWrite
    )
}

function parseDynamicContextTier(value: Record<string, unknown>) {
  const tier = isRecord(value.tier) ? value.tier : null
  const threshold = tier?.type === 'context' ? tier.size : null
  if (!isSafePositiveInteger(threshold)) return null
  const input = finiteNonNegative(value.input)
  const output = finiteNonNegative(value.output)
  if (input === null || output === null) return null
  return {
    threshold,
    input,
    output,
    cacheRead: nullableFiniteNonNegative(value.cache_read),
    cacheWrite: nullableFiniteNonNegative(value.cache_write)
  }
}

function readDynamicMultiplier(pricing: Readonly<Record<string, unknown>>) {
  for (const key of ['fastMultiplier', 'fast_multiplier']) {
    const value = finitePositive(pricing[key])
    if (value !== null) return value
  }
  return null
}

function readDynamicPriorityMultiplier(pricing: Readonly<Record<string, unknown>>) {
  for (const key of ['priorityMultiplier', 'priority_multiplier']) {
    const value = finitePositive(pricing[key])
    if (value !== null) return value
  }
  return null
}
