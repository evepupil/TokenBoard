// Standalone copy of the dynamic ccusage pricing-override chain. Only
// scripts/clients-go-gen-pricing-goldens.mts imports this module.
//
// Copied 2026-12-12 (issue #59, stage 2) from the v0.5.1 tree of
// evepupil/TokenBoard (merge 5036bbbe):
//   packages/collector/src/model-pricing.ts — the override builder, its
//     helpers, and the response/catalogue validators;
//   packages/collector/src/providers/codex-context-pricing.ts — the
//     ambiguous-id collapse (selectUnambiguousDynamicPricingModels and its
//     grouping helpers) and officialVendorProviderIds.
//
// This module deliberately imports nothing from packages/collector: that
// package is deprecated and is deleted with v0.7.0, while the golden must
// outlive it long enough to be frozen. The accepted trade-off (declared in
// issue #59): the generator no longer tracks the collector's live
// implementation. Everything reachable from the generator entry is guarded
// by the golden diff — CI regenerates
// clients/go/internal/pricing/goldens/ccusage-overrides.json from this module
// and compares bytes — with two honest limits: the fixture does not
// exercise every branch (unusual-input arms inside the helpers stay
// unpinned), and the call the generator makes always carries the fallback
// config, so the no-fallback arm of createCcusagePricingOverrides keeps its
// signature for verbatim fidelity without a consumer in this module. Changing parsing
// semantics here is a deliberate act that re-mints the golden. Do not import
// from packages/collector.
//
// Deviations from the copy, all declared:
//   - the codex Context-pricing rule builder and every helper only it used
//     (buildCodexContextPricingRules, the built-in rule table, the dynamic
//     rate/tier readers) were pruned: the override path never executes them;
//   - unused helpers were pruned (assertUniqueModels, requiredTimestamp,
//     isAbortError, errorMessage, defaultStateDir);
//   - priceRowIsPositive existed in both source modules; the wider-typed
//     codex copy is kept and the narrow model-pricing copy dropped, and every
//     call site satisfies the wider signature. hasChangingLaterContextTier
//     exists once (model-pricing spelling; the codex copy went with the rule
//     builder).
// No copied line was rewritten.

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

function hasChangingLaterContextTier(tiers: readonly ContextPricingTier[]) {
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

// ---- from packages/collector/src/providers/codex-context-pricing.ts ----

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
