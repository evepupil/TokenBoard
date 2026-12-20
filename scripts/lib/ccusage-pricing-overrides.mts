// Standalone copy of the dynamic ccusage pricing-override chain. Only
// scripts/clients-go-gen-pricing-goldens.mts imports this module.
//
// Copied 2026-12-12 (issue #59, stage 2) from the v0.5.1 tree of
// evepupil/TokenBoard (merge 5036bbbe):
//   packages/collector/src/model-pricing.ts — the override builder, its
//     helpers, and the response/catalogue validators;
//   packages/collector/src/providers/codex-context-pricing.ts — the
//     per-id row selection and its grouping helpers.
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
//
// 2026-12-19, the per-id row selection was rewritten and the official-vendor
// anchor was deleted. The copy's agree-or-drop rule left a model id that
// several providers price differently with no override key of its own, so a
// longer catalogue key that merely contained it answered the lookup instead:
// deepseek-v4.1-flash billed a reseller's -uncensored variant rate, and
// mimo-v2.6-flash 3.6x its official rate. selectCanonicalDynamicPricingModels
// now always gives a priced id one key, chosen by the trust ranking models.dev
// generation uses upstream (nix/tools/models-dev-gen/compact.ts, v20.1.3). An
// id with no key can no longer exist, which is what made the anchor and
// foldToBaseModelId load-bearing; both went with it. See
// docs/model-pricing.md "Catalogue row selection".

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

export type ModelsDevCatalogRules = {
  owners: readonly string[]
  platforms: readonly string[]
  authoredModelIds: readonly string[]
}

type NormalizedCatalogRules = {
  owners: Set<string>
  platforms: Set<string>
  authoredModelIds: Set<string>
}

const providerTrustOwner = 3
const providerTrustPlatform = 2
const providerTrustReseller = 1

// Mirrors normalizeModelId: case and the '.'/'@' separators spell the same
// catalogue id, '/' stays meaningful.
export function normalizeCatalogModelId(modelId: string): string {
  return modelId.toLowerCase().replace(/[.@]/g, '-')
}

function normalizeCatalogRules(rules: ModelsDevCatalogRules): NormalizedCatalogRules {
  return {
    owners: new Set(rules.owners.map((provider) => provider.trim().toLowerCase())),
    platforms: new Set(rules.platforms.map((provider) => provider.trim().toLowerCase())),
    authoredModelIds: new Set(rules.authoredModelIds.map((modelId) => normalizeCatalogModelId(modelId)))
  }
}

// Mirrors modelsDevProviderTrust: a provider that authors models in the
// models.dev lab catalog outranks the platform providers, and everything else
// is a reseller.
function modelsDevProviderTrust(provider: string | undefined, rules: NormalizedCatalogRules): number {
  const key = (provider ?? '').trim().toLowerCase()
  if (rules.owners.has(key)) return providerTrustOwner
  if (rules.platforms.has(key)) return providerTrustPlatform
  return providerTrustReseller
}

// Mirrors the exact-only verdict models.dev generation stamps on its embedded
// entries: a tier variant of an authored model, or an id without a version
// digit, is only priced when a session names it exactly.
function isExactOnlyModelId(modelId: string, rules: NormalizedCatalogRules): boolean {
  const trimmed = modelId.trim()
  if (!/\d/.test(trimmed)) return true
  return isTierVariantOfAuthoredModel(trimmed, rules)
}

function isTierVariantOfAuthoredModel(modelId: string, rules: NormalizedCatalogRules): boolean {
  if (modelId.includes('/')) return false
  const normalized = normalizeCatalogModelId(modelId)
  for (const authored of rules.authoredModelIds) {
    if (normalized.startsWith(`${authored}-`)) return true
  }
  return false
}

export function createCcusagePricingOverrides(
  models: readonly CollectorPricingModel[],
  fallbackConfig: JsonRecord | undefined,
  rules: ModelsDevCatalogRules
): { overrides: Record<string, CcusagePricingOverride>; exactOnlyModelIds: string[] } {
  const normalizedRules = normalizeCatalogRules(rules)
  const selected = selectCanonicalDynamicPricingModels(models, normalizedRules)
  const dynamicOverrides: Record<string, CcusagePricingOverride> = {}
  for (const model of selected) {
    const override = toCcusagePricingOverride(model)
    if (override) dynamicOverrides[model.modelId] = override
  }
  applyCaseVariantAliases(models, dynamicOverrides)
  const exactOnlyModelIds = Object.keys(dynamicOverrides)
    .filter((modelId) => isExactOnlyModelId(modelId, normalizedRules))
    .sort()
  return {
    overrides: mergePricingOverrides(
      fallbackConfig ? readPricingOverrides(fallbackConfig) : {},
      dynamicOverrides,
      {},
      nonRepresentableContextPricingModelIds(selected, dynamicOverrides)
    ),
    exactOnlyModelIds
  }
}

// ccusage matches an override key case-sensitively: a session model `GLM-5.3-Flash` is not priced
// by a `glm-5.3-flash` key. The catalogue publishes both spellings for the same id, and the
// selection emits only the representative's, so the other spelling stays unpriced on machines whose
// logs use it. Emit the same override under every spelling the catalogue publishes for that id.
//
// The spellings are grouped by the catalogue id (case and the '.'/'@' separators folded), so a
// separator variant of the same id gets its own key too.
//
// Aliases are only added for ids that already have an emitted override, so this cannot resurrect an
// id no priced row carried, and it never invents a spelling the catalogue does not publish.
function applyCaseVariantAliases(
  models: readonly CollectorPricingModel[],
  overrides: Record<string, CcusagePricingOverride>
): void {
  const spellings = new Map<string, Set<string>>()
  for (const model of models) {
    const key = normalizeCatalogModelId(model.modelId.trim())
    const set = spellings.get(key) ?? new Set<string>()
    set.add(model.modelId)
    spellings.set(key, set)
  }
  for (const [key, override] of Object.entries(overrides)) {
    const set = spellings.get(normalizeCatalogModelId(key.trim()))
    if (!set) continue
    for (const spelling of set) {
      if (!Object.hasOwn(overrides, spelling)) overrides[spelling] = override
    }
  }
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

// The verdict reads the row the override's price comes from, not every row that
// shares its spelling: a losing provider variant's 272k tier must not strip the
// bundled layer's long-context keys for a winner that publishes a representable
// 200k tier.
function nonRepresentableContextPricingModelIds(
  selected: readonly CollectorPricingModel[],
  overrides: Record<string, unknown>
) {
  const selectedTiers = new Map<string, ReturnType<typeof readContextTiers>>()
  for (const model of selected) {
    selectedTiers.set(normalizeCatalogModelId(model.modelId.trim()), readContextTiers(model.pricing))
  }
  const result = new Set<string>()
  for (const modelId of Object.keys(overrides)) {
    const tiers = selectedTiers.get(normalizeCatalogModelId(modelId.trim()))
    if (!tiers) continue
    if (tiers.length > 0 && (tiers[0]?.threshold !== 200_000 || hasChangingLaterContextTier(tiers))) {
      result.add(modelId)
    }
  }
  return result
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

// ---- the canonical catalogue selection ----

type CollectorPricingModelLike = {
  modelId: string
  provider?: string
  inputCostPerMillion: number
  outputCostPerMillion: number
  cacheReadCostPerMillion: number | null
  cacheWriteCostPerMillion: number | null
  contextWindow?: number
  pricing: Readonly<Record<string, unknown>>
}

/**
 * Ports the models.dev row compaction upstream generation applies to its embedded snapshot
 * (ccusage nix/tools/models-dev-gen/gen.ts + compact.ts, v20.1.3): every model id the
 * catalogue can price gets exactly one row, chosen from the provider rows that publish it.
 *
 * A model id carried by rows whose prices disagree is still priced: the trust ranking prefers
 * the provider that authored the model over a platform over a reseller, then the row that
 * carries more pricing metadata, then the alphabetically first provider. The agree-or-drop rule
 * this replaces left such an id without a key of its own, so a longer provider-scoped or
 * fine-tune variant key from the same catalogue answered the lookup instead.
 */
export function selectCanonicalDynamicPricingModels<T extends CollectorPricingModelLike>(
  models: readonly T[],
  rules: NormalizedCatalogRules
): T[] {
  const groups = new Map<string, T[]>()
  for (const model of models) {
    const key = normalizeCatalogModelId(model.modelId.trim())
    const entries = groups.get(key) ?? []
    entries.push(model)
    groups.set(key, entries)
  }
  const selected: T[] = []
  for (const entries of groups.values()) {
    const winner = pickCanonicalDynamicPricingRow(entries, rules)
    if (winner) selected.push(winner)
  }
  return selected
}

/** Rows without a real price are skipped: a $0 row is a subscription placeholder, not a price. */
function pickCanonicalDynamicPricingRow<T extends CollectorPricingModelLike>(
  entries: readonly T[],
  rules: NormalizedCatalogRules
): T | null {
  let best: T | null = null
  for (const entry of entries) {
    if (!priceRowIsPositive(entry)) continue
    if (best === null || dynamicPricingRowOutranks(entry, best, rules)) best = entry
  }
  if (best !== null) return best
  // Every row says $0, so the catalogue calls this id free. Upstream leaves such
  // an id out of its models.dev overlay; here the override key is also what keeps
  // a priced variant key from answering for it, so emit the free row instead of
  // dropping the id.
  for (const entry of entries) {
    if (best === null || dynamicPricingRowOutranks(entry, best, rules)) best = entry
  }
  return best
}

/**
 * Mirrors compareModelsDevPricingCandidates: trust, then a long-context tier, then explicit cache
 * rates, then a context limit, then the alphabetically first provider and model id.
 */
function dynamicPricingRowOutranks<T extends CollectorPricingModelLike>(
  left: T,
  right: T,
  rules: NormalizedCatalogRules
): boolean {
  const leftTrust = modelsDevProviderTrust(left.provider, rules)
  const rightTrust = modelsDevProviderTrust(right.provider, rules)
  if (leftTrust !== rightTrust) return leftTrust > rightTrust
  const leftTier = hasLongContextTier(left)
  const rightTier = hasLongContextTier(right)
  if (leftTier !== rightTier) return leftTier
  const leftCacheRead = left.cacheReadCostPerMillion !== null
  const rightCacheRead = right.cacheReadCostPerMillion !== null
  if (leftCacheRead !== rightCacheRead) return leftCacheRead
  const leftCacheWrite = left.cacheWriteCostPerMillion !== null
  const rightCacheWrite = right.cacheWriteCostPerMillion !== null
  if (leftCacheWrite !== rightCacheWrite) return leftCacheWrite
  const leftLimit = (left.contextWindow ?? 0) > 0
  const rightLimit = (right.contextWindow ?? 0) > 0
  if (leftLimit !== rightLimit) return leftLimit
  const leftProvider = (left.provider ?? '').trim().toLowerCase()
  const rightProvider = (right.provider ?? '').trim().toLowerCase()
  if (leftProvider !== rightProvider) return leftProvider < rightProvider
  return left.modelId < right.modelId
}

function hasLongContextTier(entry: CollectorPricingModelLike): boolean {
  return readContextTiers(entry.pricing).length > 0
}

function priceRowIsPositive(entry: CollectorPricingModelLike): boolean {
  return entry.inputCostPerMillion > 0 || entry.outputCostPerMillion > 0
}
