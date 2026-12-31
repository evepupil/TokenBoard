import { modelPricingProviderPattern } from './validation'

export const defaultModelPricingSourceUrl = 'https://models.dev/api.json'
export const maxModelPricingSourceBytes = 16 * 1024 * 1024
// An entry-count ceiling for the catalogue, chosen so this gate is the one that answers before the
// byte gate does. The arithmetic has to use the same denominator the byte gate sees: the 16 MiB
// limit is charged against the whole payload (provider metadata, JSON syntax, and the entries
// `normalizeModel` rejects), while this counter only sees accepted entries. Each density has to be
// divided within one reading, so both dated readings are kept rather than a single "today" figure:
//   - 2026-12-29: 7,524,100 bytes over 10,431 accepted entries = 721.3 B/entry -> 16 MiB carries
//     about 23,259 entries;
//   - 2026-12-30: 7,530,821 bytes over 10,436 accepted entries = 721.6 B/entry -> about 23,249.
// The readings agree to 0.04% on density (721.32 vs 721.62) and to about 10 entries on capacity
// (23,259.0 vs 23,249.4); re-derive from the command
// in docs/model-pricing.md ("Sync size guards" item 1) before quoting either as current.
// A ceiling of 20,000 therefore answers first for as long as
// the average stays at or below 16 MiB / 20,000 -- about 839 bytes per accepted entry (exactly
// 838.86; at a density of a flat 839 the byte gate would answer first, at roughly 19,997 entries),
// which is 16% above either density (16.3% over 721.3, 16.25% over 721.6).
//
// That is a conditional guarantee, not an absolute one, and the condition is stated so the next
// reader can check it: once the average density passes about 839 bytes per accepted entry (bigger price
// objects, more metadata per model), the byte gate answers first again and the refusal degrades to
// the size error this file throws -- `Model pricing source response exceeds <maxModelPricingSourceBytes>
// bytes`, i.e. a byte count with no entry count in it (see `readBoundedBody`). At that point the
// action is the same as raising the byte gate --
// re-derive both ceilings together, since either one moved without the other is what makes a
// constant unreachable.
//
// How this number got here, because the mistake is easy to repeat: 80,000 was unreachable (no
// density fits it under 16 MiB). It was replaced by 24,000, which was *also* unreachable -- that
// derivation used the median size of one model's own JSON (654 B) as if it were the payload cost
// per accepted entry, ignoring everything else in the document. 20,000 is the first value derived
// from bytes-per-accepted-entry.
//
// Secondary bound, satisfied by a wide margin: the Go collector paginates the public endpoint with
// `for page := 0; page < 100; page++` at `PageSize = 1_000`
// (`clients/go/internal/pricing/catalogue.go`), so a catalogue past 100,000 makes `FetchCatalogue`
// fail with "exceeded the pagination limit" -- but that failure does not block the upload path:
// its caller `LoadCatalogue` (catalogue.go:168) treats it like any other refresh failure, writing a
// backoff marker, falling back to the last cached catalogue or the bundled static pricing, and
// returning no error to its own caller (catalogue.go:236-260). What degrades is price accuracy, plus
// a stderr diagnostic, not ingestion.
// The diff walk `catalogueDiffMaxRows` in `repository.ts` still throws past 200,000 active rows.
//
// This is not a memory guard: the payload is read whole into a string and `JSON.parse`d, so memory
// is bounded by `maxModelPricingSourceBytes`. See "Sync size guards" in docs/model-pricing.md,
// which carries the same derivation and the crossover the day-aware allowance below depends on.
export const maxModelPricingEntries = 20_000
// Growth allowance over the last accepted baseline. The floor covers an ordinary day's churn
// many times over: the 2026-08-17 (6,198 accepted) to 2026-12-29 (10,431) endpoints reproduce as
// ~32 entries/day (4,233 over 134 days; an earlier revision of this comment said ~22, which does not
// follow from those endpoints), the single day-pair recorded in docs/model-pricing.md moved by 5, and
// the ~55-64/day band quoted for 2026-12 comes off deployment history with no per-day artifact kept.
// Treat all three as a lumpy window, not a rate. The floor keeps a healthy catalogue from ever being
// refused, and the per-day
// term is what keeps the gate from latching: see `allowedModelPricingEntries`.
export const modelPricingGrowthFloorEntries = 5_000
export const modelPricingGrowthEntriesPerDay = 200
// Downward mirror of `modelPricingGrowthFloorEntries`. Same magnitude, and derived from the same
// dated readings as the growth floor (the 2026-08-17..2026-12-29 endpoints give ~32 entries/day, and
// the December band quoted in docs is ~55-64/day off deployment history). Note the asymmetry in what
// is actually measured: those counts are *upward* additions, and equal downward churn is an inference
// from that order of magnitude, not a measured deprecation series -- re-derive both directions from
// the command in docs/model-pricing.md before moving this constant.
// The point stands either way: a real day's churn is far below 5,000 entries in either direction,
// so a shrink past that much of the catalogue is a structural change, not ordinary turnover. It
// cannot go lower without letting "a day's churn many times over" become the collapse the guard
// exists to stop, and cannot go higher without risking that a genuinely smaller catalogue -- one
// approaching the floor itself -- becomes impossible to publish at all, since the floor is the
// only term that binds once the baseline is within one allowance of it (see
// `minimumModelPricingEntries` for how the two terms combine).
export const modelPricingShrinkFloorEntries = 5_000
export const maxModelPricingValueDepth = 32
export const maxModelPricingValueNodes = 2_048

const millisecondsPerDay = 86_400_000

type JsonRecord = Record<string, unknown>

type ProviderDefinition = {
  id: string
  officialDocsUrl: string
}

export type NormalizedModelPricing = {
  provider: string
  modelId: string
  displayName: string
  inputCostPerMillion: number
  outputCostPerMillion: number
  cacheReadCostPerMillion: number | null
  cacheWriteCostPerMillion: number | null
  contextWindow: number
  maxInputTokens: number | null
  maxOutputTokens: number | null
  releaseDate: string | null
  sourceUpdatedAt: string | null
  officialDocsUrl: string
  pricingJson: string
  isDeprecated: boolean
}

export type ModelPricingSourceSnapshot = {
  sourceUrl: string
  fetchedAt: string
  latestSourceUpdatedAt: string | null
  models: NormalizedModelPricing[]
}

export type PricingFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

// What this deployment last accepted, read from `model_pricing_sync_state`. `modelCount` is
// written only on the success and unchanged paths — `claimModelPricingSync`'s `DO UPDATE SET`
// leaves it alone — so it is the size of the last catalogue that passed this guard, except for
// the `0` that `claimModelPricingSync`'s INSERT seeds on a deployment that has never succeeded.
// A zero count means "nothing accepted yet", not a baseline of zero entries.
export type ModelPricingBaseline = {
  modelCount: number
  lastSuccessAt: string | null
}

export async function fetchModelPricingSource(
  input: {
    sourceUrl?: string
    now?: Date
    fetcher?: PricingFetcher
    previous?: ModelPricingBaseline
    force?: boolean
  } = {}
): Promise<ModelPricingSourceSnapshot> {
  const sourceUrl = validateSourceUrl(input.sourceUrl ?? defaultModelPricingSourceUrl)
  const fetchedAt = (input.now ?? new Date()).toISOString()
  const fetcher = input.fetcher ?? globalThis.fetch.bind(globalThis)
  let response: Response
  try {
    response = await fetcher(sourceUrl, {
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000)
    })
  } catch (error) {
    if (isAbortError(error)) throw new Error('Model pricing source request timed out')
    throw error
  }
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`Model pricing source returned an unexpected redirect HTTP ${response.status}`)
  }
  if (!response.ok) {
    throw new Error(`Model pricing source returned HTTP ${response.status}`)
  }

  let body: string
  try {
    body = await readBoundedBody(response)
  } catch (error) {
    if (isAbortError(error)) throw new Error('Model pricing source request timed out')
    throw error
  }
  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch (error) {
    throw new Error(`Model pricing source returned invalid JSON: ${errorMessage(error)}`)
  }

  return normalizeModelsDevPayload(payload, { sourceUrl, fetchedAt, previous: input.previous, force: input.force })
}

// How many priced entries a sync may accept given the last accepted catalogue.
//
// The allowance is time-aware on purpose. A fixed allowance would reproduce the very bug this
// gate is meant to stop: a refusal leaves `model_count` untouched, so the next sync compares
// against the same stale baseline and refuses again, forever. Growing the allowance by
// `modelPricingGrowthEntriesPerDay` per day of outage — against the dated readings in
// docs/model-pricing.md (~32 entries/day from the 2026-08-17..2026-12-29 endpoints, ~55-64/day quoted
// for December 2026 off deployment history) — means
// the gap closes on its own, so recovery does not depend on someone noticing in time.
//
// That property is conditional, and the condition is the clamp below: once the baseline reaches
// `maxModelPricingEntries - modelPricingGrowthFloorEntries` (today 15,000), the day-aware widening
// is flattened by the absolute ceiling and the gate becomes a flat wall again, which can refuse
// forever. Growing past this ceiling does not make refusals disappear -- it hands the refusal to
// the byte gate at whatever capacity the current density gives (23,259 on the 2026-12-29 reading,
// 23,249 on 2026-12-30), so the same outage reappears as the opaque byte-count error from
// `readBoundedBody` (`Model pricing source response exceeds <bytes>`) instead of a numbered refusal.
// That is why the ceiling needs a human
// to re-derive it (with the byte gate, the floor and the per-day term) rather than being treated
// as unreachable-in-practice: the failure shape moves, it is not removed.
export function allowedModelPricingEntries(previousModelCount: number, staleDays: number): number {
  // Defensive rather than reachable: `readModelPricingSyncState` rejects a non-integer
  // `model_count` before this is ever called, so a real state row cannot arrive as NaN. The check
  // is written as `!(x > 0)` instead of `x <= 0` because the function is exported and its own unit
  // tests pass arbitrary values — a NaN must land on the ceiling, not silently disable the guard.
  if (!(previousModelCount > 0)) return maxModelPricingEntries
  // A partial day still counts as a day, and a baseline timestamp in the future (clock skew)
  // must not shrink the allowance below the floor.
  const days = Number.isFinite(staleDays) ? Math.max(1, Math.ceil(staleDays)) : 1
  const headroom = Math.max(modelPricingGrowthFloorEntries, modelPricingGrowthEntriesPerDay * days)
  return Math.min(maxModelPricingEntries, previousModelCount + headroom)
}

// The mirror of `allowedModelPricingEntries`, for the opposite direction. The growth gate bounds
// how much a catalogue may gain over what this deployment last accepted; without a counterpart
// below, a structurally-truncated (not merely byte-truncated -- those die in `JSON.parse`) upstream
// response is accepted the moment it comes back small, and `markModelPricingSyncSuccess` then
// rewrites `model_count` down to that collapsed size. Recovery afterwards is bounded by the *same*
// day-aware allowance this function widens with, in reverse: climbing from a collapsed baseline
// back to a healthy size takes `days` such that `collapsed + max(5,000, 200 * days)` reaches it
// again, which on the shape this gate's own test refuses (a 500-entry collapsed payload -- that
// fixture's size, not a measured upstream catalogue -- against the 10,431 entries measured
// healthy on 2026-12-29) is roughly 50
// days. That is why the only thing standing between a truncation and a long outage is this guard
// refusing the truncation in the first place, so `model_count` keeps its true value.
//
// The floor is the LOWER of `modelPricingShrinkFloorEntries` (an absolute number of entries worth
// protecting, so a small legitimate catalogue is never refused for being small) and
// `previousModelCount - allowance` (the baseline minus the *same* allowance the growth gate spends
// on its way up). Lower means wider tolerance for this guard, and it is deliberate: `Math.min`
// keeps the refusal line at 5,000 entries for a healthy-size baseline (e.g. measured 10,436 minus
// 5,000 allowance = 5,436, but the constant caps it at 5,000), so a legitimate large deprecation is
// less likely to be refused; taking the max instead would raise the false-rejection line and buy
// nothing for the collapse class this gate exists to stop. Reusing
// `modelPricingGrowthFloorEntries` / `modelPricingGrowthEntriesPerDay`
// rather than inventing new constants is the point: an ordinary day's churn is tens of entries
// either direction, so the tolerance for shrinking is the same tolerance granted for growing.
// Clamped at zero: a baseline smaller than one allowance has no floor worth protecting, since
// `models.length >= 1` already cleared the empty-catalogue check above.
//
// `staleDays` follows the exact same fallback rule as the growth gate -- a partial day counts as a
// day, and an absent or future-dated timestamp gets the *smallest* allowance (widest tolerance),
// never the largest. The asymmetry matters for a corrupt or clock-skewed row: an unreliable age
// must never make this guard *stricter* than a healthy sync would be, or a bad timestamp alone
// could lock out legitimate recovery the same way a collapsed baseline does.
export function minimumModelPricingEntries(previousModelCount: number, staleDays: number): number {
  if (!(previousModelCount > 0)) return 0
  const days = Number.isFinite(staleDays) ? Math.max(1, Math.ceil(staleDays)) : 1
  const allowance = Math.max(modelPricingGrowthFloorEntries, modelPricingGrowthEntriesPerDay * days)
  return Math.max(0, Math.min(modelPricingShrinkFloorEntries, previousModelCount - allowance))
}

// Age of the accepted baseline in days, floored at one: an absent, unparsable or future-dated
// timestamp says nothing about how long the catalogue has been frozen, so it gets the smallest
// allowance instead of the widest.
function baselineStaleDays(fetchedAt: string, lastSuccessAt: string | null) {
  const baselineAt = lastSuccessAt === null ? Number.NaN : Date.parse(lastSuccessAt)
  if (!Number.isFinite(baselineAt)) return 1
  const staleDays = (Date.parse(fetchedAt) - baselineAt) / millisecondsPerDay
  if (!Number.isFinite(staleDays) || staleDays < 1) return 1
  return staleDays
}

export function normalizeModelsDevPayload(
  payload: unknown,
  input: { sourceUrl?: string; fetchedAt?: string; previous?: ModelPricingBaseline; force?: boolean } = {}
): ModelPricingSourceSnapshot {
  const sourceUrl = validateSourceUrl(input.sourceUrl ?? defaultModelPricingSourceUrl)
  const fetchedAt = input.fetchedAt ?? new Date().toISOString()
  assertIsoTimestamp(fetchedAt, 'fetchedAt')
  const root = asRecord(payload, 'root')
  const models: NormalizedModelPricing[] = []

  for (const [providerId, value] of Object.entries(root)) {
    const definition = normalizeProviderDefinition(providerId, value)
    const provider = asRecord(value, `provider ${providerId}`)
    const providerModels = asRecord(provider.models, `provider ${providerId}.models`)
    for (const [modelKey, value] of Object.entries(providerModels)) {
      const model = asRecord(value, `model ${definition.id}/${modelKey}`)
      const normalized = normalizeModel(definition, modelKey, model)
      if (!normalized) continue
      models.push(normalized)
    }
  }

  if (models.length === 0) {
    throw new Error('Model pricing source did not contain any models with numeric input and output prices')
  }
  // Omitting `previous` means no baseline is known, which selects the absolute ceiling and keeps
  // every existing caller and fixture on the behaviour it had before the growth gate existed.
  // A forced sync steps over the *relative* allowance only. The absolute ceiling still applies:
  // it encodes collector compatibility, not a guess about growth, so there is no flag that makes a
  // catalogue too large for the clients safely ignorable.
  const previous = input.previous
  const allowedEntries =
    input.force || !previous
      ? maxModelPricingEntries
      : allowedModelPricingEntries(previous.modelCount, baselineStaleDays(fetchedAt, previous.lastSuccessAt))
  if (models.length > allowedEntries) {
    // Name every number an operator needs to decide what this means: what came back, what was
    // accepted last, when that was, what this sync was allowed to take, which gate refused it, and
    // whether this request was already forced. A bare ceiling would read as "the catalogue is too
    // big" when the real question is whether the baseline is stale, and a forced refusal that
    // looked like an ordinary one would send the operator hunting for a lever they already pulled.
    // Machine-readable discriminators carry the branch, because prose cannot be asserted
    // unambiguously: the old wording "this is not a forced sync" itself contains the word
    // `forced`, so a test asking for that word passed on both branches and pinned nothing.
    //   gate=relative | gate=absolute  -- which ceiling actually bound this sync
    //   forced=yes    | forced=no      -- whether this run had already stepped over the allowance
    // `gate` classifies by the bound that refused, NOT by whether a baseline row exists. Two
    // reachable shapes have a baseline yet were refused by the absolute ceiling, and `force`
    // steps over neither: an allowance clamped to `maxModelPricingEntries` (a baseline at or
    // above 15,000 entries), and the bootstrap row `claimModelPricingSync` inserts with
    // `model_count = 0` before any success. Labelling those `gate=relative` sends the operator
    // to the growth floor or per-day term, knobs that cannot change the outcome.
    // A `modelCount` of zero is no baseline at all — `allowedModelPricingEntries` returns the
    // absolute ceiling for it — so it reads as "no accepted baseline" here too. With `previous`
    // omitted the allowance is the ceiling by construction (the ternary above), so the
    // `< maxModelPricingEntries` test cannot misclassify that branch even without the explicit
    // `previous !== undefined` guard; the guard keeps the predicate honest if that changes.
    // The human-readable part still names the returned count, the accepted baseline and its date,
    // and the allowance, so an operator can tell a stale baseline from a catalogue that is simply
    // too big -- and a forced refusal no longer looks like the scheduled one they just retried.
    const usableBaseline = previous !== undefined && previous.modelCount > 0
    const relativeGate = !input.force && usableBaseline && allowedEntries < maxModelPricingEntries
    const clampedGate = !input.force && usableBaseline && allowedEntries >= maxModelPricingEntries
    const baselineNote = usableBaseline
      ? `${previous.modelCount} entries accepted on ${previous.lastSuccessAt ?? 'an unknown date'}`
      : 'no accepted baseline to compare against'
    const detail = relativeGate
      ? `the relative growth allowance over ${baselineNote}`
      : clampedGate
        ? `the relative growth allowance over ${baselineNote} is clamped to the absolute ceiling of ${maxModelPricingEntries}; raising that ceiling is the lever, not the growth floor or per-day term`
        : `the absolute ceiling of ${maxModelPricingEntries} (${baselineNote})`
    throw new Error(
      `Model pricing source returned ${models.length} models; refusing the catalogue because it exceeds ` +
        `the limit of ${allowedEntries} entries for this sync ` +
        `(gate=${relativeGate ? 'relative' : 'absolute'}; ` +
        `forced=${input.force ? 'yes' : 'no'}; ${detail})`
    )
  }

  // The mirror guard, checked only when the ceiling did not already refuse this payload. Reachable
  // only with a usable baseline and `!input.force` -- `force` steps over this floor exactly as it
  // steps over the relative growth allowance, since both encode a guess about ordinary churn rather
  // than a compatibility limit (unlike the absolute ceiling, which neither the entry gate's
  // `force` nor this one steps over). `gate=shrink` therefore never coexists with `forced=yes`,
  // which is what keeps the three discriminator values mutually exclusive.
  const staleDays = previous ? baselineStaleDays(fetchedAt, previous.lastSuccessAt) : 1
  const shrinkFloor = input.force || !previous ? 0 : minimumModelPricingEntries(previous.modelCount, staleDays)
  if (
    models.length < shrinkFloor &&
    // Not a behavior guard -- `!previous` already zeroed `shrinkFloor` above and `models.length >= 1`
    // is guaranteed past the empty-catalogue check, so the numeric test can never be true without a
    // baseline. The narrowing is here so the message may read `previous.modelCount` without a
    // non-null assertion.
    previous
  ) {
    throw new Error(
      `Model pricing source returned ${models.length} models; refusing the catalogue because it is a sudden ` +
        `shrink from ${previous.modelCount} entries accepted on ${previous.lastSuccessAt ?? 'an unknown date'} ` +
        `(gate=shrink; forced=no; the floor for this sync is ${shrinkFloor} entries -- the lower, wider ` +
        `of the ` +
        `${modelPricingShrinkFloorEntries}-entry shrink floor and that baseline minus the same day-aware ` +
        `allowance the growth gate spends, so the baseline never moves to a collapsed size; a forced sync ` +
        `steps over this floor when a real deprecation genuinely needs it, but never the ` +
        `${maxModelPricingEntries}-entry absolute ceiling)`
    )
  }

  const latestSourceUpdatedAt = latestDate(models.map((model) => model.sourceUpdatedAt))
  return {
    sourceUrl,
    fetchedAt,
    latestSourceUpdatedAt,
    models: models.sort(
      (left, right) => left.provider.localeCompare(right.provider) || left.modelId.localeCompare(right.modelId)
    )
  }
}

function normalizeProviderDefinition(providerId: string, value: unknown): ProviderDefinition {
  if (!modelPricingProviderPattern.test(providerId)) {
    throw new Error(`Model pricing source returned an invalid provider id: ${providerId}`)
  }
  const provider = asRecord(value, `provider ${providerId}`)
  if (typeof provider.doc !== 'string' || provider.doc.trim().length === 0) {
    throw new Error(`Model pricing source is missing official docs URL for provider ${providerId}`)
  }
  return {
    id: providerId,
    officialDocsUrl: validateOfficialDocsUrl(providerId, provider.doc)
  }
}

function normalizeModel(
  definition: ProviderDefinition,
  modelKey: string,
  model: JsonRecord
): NormalizedModelPricing | null {
  // Mirrors the client's `isValidModelID` (clients/go/internal/pricing/catalogue.go:83-99), which
  // ports the TS pattern /^(?![.]{1,2}$).{1,512}$/u. Two exclusions in that pattern are invisible to
  // the checks this function already had:
  //   - "." and ".." pass a plain length check (1 and 2) and carry no unsafe character;
  //   - U+2028 / U+2029 are category Zl/Zp, so the control/format/surrogate class
  //     `[\p{Cc}\p{Cf}\p{Cs}]` (the client's own `controlCharacters`, catalogue.go:75, checked at
  //     :691) does not catch them either -- the client refuses them through a separate
  //     `modelIDLineTerminators` regex (catalogue.go:78) because `.` in `u` mode excludes line
  //     terminators.
  // Either way the consequence is the same shape: the key is accepted here, stored, served, and then
  // fails the client's validation on read, which does not just drop that row -- it makes the whole
  // page it lands on undecodable for every collector walking pagination.
  if (
    modelKey.length === 0 ||
    modelKey.length > 512 ||
    modelKey === '.' ||
    modelKey === '..' ||
    hasModelIdLineTerminators(modelKey) ||
    hasUnsafeModelTextCharacters(modelKey)
  ) {
    throw new Error(`Model pricing source returned an invalid model id: ${definition.id}/${JSON.stringify(modelKey)}`)
  }
  if (typeof model.id === 'string' && model.id !== modelKey) {
    throw new Error(`Model pricing source model id mismatch: ${definition.id}/${modelKey}`)
  }

  if (model.cost === undefined || model.cost === null) return null
  const cost = asRecord(model.cost, `model ${definition.id}/${modelKey}.cost`)
  const inputCost = readOptionalNonNegativeNumber(cost.input, `${definition.id}/${modelKey}.cost.input`)
  const outputCost = readOptionalNonNegativeNumber(cost.output, `${definition.id}/${modelKey}.cost.output`)
  if (inputCost === null || outputCost === null) return null
  const limit =
    model.limit === undefined || model.limit === null
      ? {}
      : asRecord(model.limit, `model ${definition.id}/${modelKey}.limit`)
  // D1 keeps this field non-null for compatibility; zero means the upstream
  // does not publish a context limit (it is never treated as billable usage).
  const contextWindow = readOptionalNonNegativeInteger(limit.context, `${definition.id}/${modelKey}.limit.context`) ?? 0
  const maxInputTokens = readOptionalNonNegativeInteger(limit.input, `${definition.id}/${modelKey}.limit.input`)
  const maxOutputTokens = readOptionalNonNegativeInteger(limit.output, `${definition.id}/${modelKey}.limit.output`)
  const displayName = readDisplayName(model.name, modelKey)
  const sourceUpdatedAt = readOptionalDate(model.last_updated, `${definition.id}/${modelKey}.last_updated`)
  const releaseDate = readOptionalDate(model.release_date, `${definition.id}/${modelKey}.release_date`)
  const pricing = normalizePricingObject(cost, `${definition.id}/${modelKey}.cost`)
  const officialDocsUrl = definition.officialDocsUrl

  return {
    provider: definition.id,
    modelId: modelKey,
    displayName,
    inputCostPerMillion: inputCost,
    outputCostPerMillion: outputCost,
    cacheReadCostPerMillion: readOptionalNonNegativeNumber(
      cost.cache_read,
      `${definition.id}/${modelKey}.cost.cache_read`
    ),
    cacheWriteCostPerMillion: readOptionalNonNegativeNumber(
      cost.cache_write,
      `${definition.id}/${modelKey}.cost.cache_write`
    ),
    contextWindow,
    maxInputTokens,
    maxOutputTokens,
    releaseDate,
    sourceUpdatedAt,
    officialDocsUrl,
    pricingJson: JSON.stringify(pricing),
    isDeprecated: model.status === 'deprecated'
  }
}

function hasUnsafeModelTextCharacters(value: string) {
  // Reject control, format, and surrogate code points. This covers zero-width
  // characters and bidirectional overrides that can hide or reorder an ID.
  return /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
}

// The client's `modelIDLineTerminators` (catalogue.go:78) as its own predicate, for the same
// reason: U+2028 and U+2029 are Zl/Zp, outside `[\p{Cc}\p{Cf}\p{Cs}]`, and the client refuses them
// separately. `\n` and `\r` are already caught by the control class; naming the set in full keeps
// this the literal counterpart of the client's regex.
function hasModelIdLineTerminators(value: string) {
  return /[\n\r\u2028\u2029]/.test(value)
}

function normalizePricingObject(value: JsonRecord, path: string): JsonRecord {
  const result: JsonRecord = {}
  const budget = { nodes: 0 }
  for (const [key, entry] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) {
      throw new Error(`Model pricing source returned an invalid price field: ${path}.${key}`)
    }
    result[key] = normalizePricingValue(entry, `${path}.${key}`, budget, 1)
  }
  const serialized = JSON.stringify(result)
  if (serialized.length > 8192) {
    throw new Error(`Model pricing source price object is too large: ${path}`)
  }
  return result
}

function normalizePricingValue(value: unknown, path: string, budget: { nodes: number }, depth: number): unknown {
  if (depth > maxModelPricingValueDepth) {
    throw new Error(`Model pricing source price object is too deeply nested: ${path}`)
  }
  budget.nodes += 1
  if (budget.nodes > maxModelPricingValueNodes) {
    throw new Error(`Model pricing source price object has too many values: ${path}`)
  }
  if (typeof value === 'number') return readNonNegativeNumber(value, path)
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return value
  if (Array.isArray(value))
    return value.map((entry, index) => normalizePricingValue(entry, `${path}[${index}]`, budget, depth + 1))
  if (isRecord(value)) {
    const result: JsonRecord = {}
    for (const [key, entry] of Object.entries(value)) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) {
        throw new Error(`Model pricing source returned an invalid nested price field: ${path}.${key}`)
      }
      result[key] = normalizePricingValue(entry, `${path}.${key}`, budget, depth + 1)
    }
    return result
  }
  throw new Error(`Model pricing source returned an unsupported price value: ${path}`)
}

function validateSourceUrl(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('Model pricing source URL must be a valid URL')
  }
  if (
    hasExplicitDefaultHttpsPort(value) ||
    url.protocol !== 'https:' ||
    url.hostname !== 'models.dev' ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/api.json' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Model pricing source URL must be https://models.dev/api.json')
  }
  return url.toString()
}

function hasExplicitDefaultHttpsPort(value: string) {
  return /^https:\/\/(?:[^/?#@]+@)?models\.dev:0*443(?:[/?#]|$)/i.test(value)
}

function validateOfficialDocsUrl(providerId: string, value: unknown) {
  if (typeof value !== 'string' || value.length > 2048) {
    throw new Error(`Model pricing source returned an invalid official docs URL for ${providerId}`)
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`Model pricing source returned an invalid official docs URL for ${providerId}`)
  }
  const hostname = url.hostname.toLowerCase()
  const unbracketedHostname = hostname.replace(/^\[|\]$/g, '')
  const hostnameForValidation = unbracketedHostname.replace(/\.+$/, '')
  const parsedIpv6 = parseIpv6(hostnameForValidation)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    hostnameForValidation === 'localhost' ||
    hostnameForValidation.includes('%') ||
    hostnameForValidation === '::' ||
    hostnameForValidation === '::1' ||
    /^127(?:\.|$)/.test(hostnameForValidation) ||
    isPrivateIpv4(hostnameForValidation) ||
    isUnsafeIpv6(parsedIpv6) ||
    hostnameForValidation.endsWith('.local')
  ) {
    throw new Error(`Model pricing source returned an unsafe official docs URL for ${providerId}`)
  }
  return url.toString()
}

function isPrivateIpv4(hostname: string) {
  const parts = hostname.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [first, second] = parts
  return (
    first === 0 ||
    first === 127 ||
    first === 10 ||
    (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 169 && second === 254) ||
    (first === 100 && second >= 64 && second <= 127)
  )
}

function parseIpv6(value: string): number[] | null {
  if (!value.includes(':') || value.includes('%')) return null
  let address = value.toLowerCase()
  if (address.includes('.')) {
    const separator = address.lastIndexOf(':')
    if (separator < 0) return null
    const ipv4 = address.slice(separator + 1)
    const parts = ipv4.split('.').map((part) => Number(part))
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null
    const high = ((parts[0] ?? 0) << 8) | (parts[1] ?? 0)
    const low = ((parts[2] ?? 0) << 8) | (parts[3] ?? 0)
    address = `${address.slice(0, separator + 1)}${high.toString(16)}:${low.toString(16)}`
  }

  const sections = address.split('::')
  if (sections.length > 2) return null
  const left = sections[0] ? sections[0].split(':') : []
  const right = sections.length === 2 && sections[1] ? sections[1].split(':') : []
  const parseSection = (section: string) => {
    if (!/^[0-9a-f]{1,4}$/.test(section)) return null
    return Number.parseInt(section, 16)
  }
  const leftValues = left.map(parseSection)
  const rightValues = right.map(parseSection)
  if (leftValues.some((part) => part === null) || rightValues.some((part) => part === null)) return null
  const missing = 8 - left.length - right.length
  if (sections.length === 2 && missing <= 0) return null
  const values = [
    ...(leftValues as number[]),
    ...(sections.length === 2 ? Array.from({ length: missing }, () => 0) : []),
    ...(rightValues as number[])
  ]
  return values.length === 8 ? values : null
}

function isUnsafeIpv6(segments: number[] | null) {
  if (!segments) return false
  const first = segments[0] ?? 0
  const isUnspecified = segments.every((segment) => segment === 0)
  const isLoopback = segments.slice(0, 7).every((segment) => segment === 0) && segments[7] === 1
  const isUniqueLocal = (first & 0xfe00) === 0xfc00
  const isLinkLocal = (first & 0xffc0) === 0xfe80
  const isNat64LocalUse = isNat64LocalUsePrefix(segments)
  const embeddedIpv4 = ipv4FromUnsafeIpv6(segments)
  return (
    isUnspecified ||
    isLoopback ||
    isUniqueLocal ||
    isLinkLocal ||
    isNat64LocalUse ||
    (embeddedIpv4 !== null && isPrivateIpv4(embeddedIpv4))
  )
}

function ipv4FromUnsafeIpv6(segments: number[]) {
  if (isIpv4MappedOrCompatible(segments)) return ipv4FromIpv6(segments)
  if (segments[0] === 0x2002) {
    const second = segments[1] ?? 0
    const third = segments[2] ?? 0
    return `${second >> 8}.${second & 0xff}.${third >> 8}.${third & 0xff}`
  }
  if (isNat64WellKnownPrefix(segments) || isNat64LocalUsePrefix(segments)) return ipv4FromIpv6(segments)
  return null
}

function isNat64WellKnownPrefix(segments: number[]) {
  return segments[0] === 0x0064 && segments[1] === 0xff9b && segments.slice(2, 6).every((segment) => segment === 0)
}

function isNat64LocalUsePrefix(segments: number[]) {
  return segments[0] === 0x0064 && segments[1] === 0xff9b && segments[2] === 0x0001
}

function isIpv4MappedOrCompatible(segments: number[]) {
  const prefixLength = segments[5] === 0xffff ? 5 : 6
  return segments.slice(0, prefixLength).every((segment) => segment === 0)
}

function ipv4FromIpv6(segments: number[]) {
  const high = segments[6] ?? 0
  const low = segments[7] ?? 0
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
}

function asRecord(value: unknown, path: string): JsonRecord {
  if (!isRecord(value)) throw new Error(`Model pricing source is missing object: ${path}`)
  return value
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readDisplayName(value: unknown, fallback: string) {
  if (value === undefined) return fallback
  if (typeof value !== 'string') {
    throw new Error(`Model pricing source returned an invalid model name: ${fallback}`)
  }
  const normalized = value.trim()
  if (normalized.length === 0 || normalized.length > 200 || hasUnsafeModelTextCharacters(normalized)) {
    throw new Error(`Model pricing source returned an invalid model name: ${fallback}`)
  }
  return normalized
}

function readNonNegativeNumber(value: unknown, path: string) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Model pricing source returned an invalid number: ${path}`)
  }
  return value
}

function readOptionalNonNegativeNumber(value: unknown, path: string) {
  if (value === undefined || value === null) return null
  return readNonNegativeNumber(value, path)
}

function readOptionalNonNegativeInteger(value: unknown, path: string) {
  if (value === undefined || value === null) return null
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`Model pricing source returned an invalid integer: ${path}`)
  }
  return value as number
}

function readOptionalDate(value: unknown, path: string) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !isValidSourceDate(value) || Number.isNaN(sourceDateSortValue(value))) {
    throw new Error(`Model pricing source returned an invalid date: ${path}`)
  }
  return value
}

function assertIsoTimestamp(value: string, path: string) {
  if (!isValidCalendarDate(value) || Number.isNaN(Date.parse(value))) throw new Error(`Invalid ${path} timestamp`)
}

function isValidCalendarDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false

  const date = new Date(0)
  date.setUTCHours(0, 0, 0, 0)
  date.setUTCFullYear(year, month - 1, day)
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function isValidSourceDate(value: string) {
  if (/^\d{4}-\d{2}$/.test(value)) {
    const [year, month] = value.split('-').map(Number)
    return year >= 1 && month >= 1 && month <= 12
  }
  return isValidCalendarDate(value)
}

function latestDate(values: Array<string | null>) {
  const valid = values.filter((value): value is string => Boolean(value))
  if (valid.length === 0) return null
  return [...valid].sort((left, right) => sourceDateSortValue(right) - sourceDateSortValue(left))[0] ?? null
}

function sourceDateSortValue(value: string) {
  if (/^\d{4}-\d{2}$/.test(value)) return Date.parse(`${value}-01T00:00:00.000Z`)
  return Date.parse(value)
}

async function readBoundedBody(response: Response) {
  if (!response.body) {
    const contentLength = response.headers.get('content-length')
    if (contentLength !== null) {
      const declaredLength = Number(contentLength)
      if (Number.isFinite(declaredLength) && declaredLength > maxModelPricingSourceBytes) {
        throw new Error(`Model pricing source response exceeds ${maxModelPricingSourceBytes} bytes`)
      }
    }
    const text = await response.text()
    if (new TextEncoder().encode(text).byteLength > maxModelPricingSourceBytes) {
      throw new Error(`Model pricing source response exceeds ${maxModelPricingSourceBytes} bytes`)
    }
    return text
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxModelPricingSourceBytes) {
        const sizeError = new Error(`Model pricing source response exceeds ${maxModelPricingSourceBytes} bytes`)
        try {
          await reader.cancel('response too large')
        } catch (error) {
          ;(sizeError as Error & { cause?: unknown }).cause = error
        }
        throw sizeError
      }
      chunks.push(next.value)
    }
  } finally {
    reader.releaseLock()
  }

  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(output)
  } catch (error) {
    throw new Error(`Model pricing source returned invalid UTF-8: ${errorMessage(error)}`, { cause: error })
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function isAbortError(error: unknown) {
  if (!error || typeof error !== 'object') return false
  const name = 'name' in error ? error.name : undefined
  return name === 'AbortError' || name === 'TimeoutError'
}
