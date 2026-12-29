import { randomId } from '../../lib/crypto'
import type { Bindings } from '../../lib/db'
import { ApiError } from '../../lib/errors'
import {
  claimModelPricingSync,
  isModelPricingSyncLocked,
  listModelPricing,
  markModelPricingSyncFailure,
  markModelPricingSyncSuccess,
  markModelPricingSyncUnchanged,
  readModelPricingSyncState,
  replaceModelPricing,
  type ModelPricingSyncState
} from './repository'
import {
  defaultModelPricingPageSize,
  maxModelPricingPageSize,
  normalizeModelPricingLimit,
  parseModelPricingLimit
} from './validation'
import { defaultModelPricingSourceUrl, fetchModelPricingSource, type PricingFetcher } from './source'

export const defaultModelPricingSyncIntervalHours = 24
export const maxModelPricingSyncIntervalHours = 168

export type ModelPricingEnv = Pick<
  Bindings,
  | 'DB'
  | 'TOKENBOARD_MODEL_PRICING_SYNC_ENABLED'
  | 'TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS'
  | 'TOKENBOARD_MODEL_PRICING_SOURCE_URL'
  | 'TOKENBOARD_MODEL_PRICING_SYNC_TOKEN'
>

export type ModelPricingSyncResult = {
  status: 'success' | 'skipped'
  reason?: 'disabled' | 'not-due' | 'locked'
  modelCount?: number
  sourceUpdatedAt?: string | null
  completedAt?: string
  // Whether the catalogue *content* changed (a row was published or a removal deactivated).
  // A forced sync with an identical catalogue still publishes — it advances the generation,
  // invalidating cursors and ETags — but reports changed: false, because no row was written.
  changed?: boolean
  // Catalogue keys a previously positively-priced source row now reports as 0/0: a legitimate
  // free launch and an upstream regression are indistinguishable here, so the publish applies
  // the source and this list names what flipped for the operator to verify.
  zeroFlips: string[]
  // How much of the previously served catalogue this sync deactivated, and how large that
  // catalogue was. A truncated or partially-shaped upstream payload reads as "every model the
  // source no longer lists", which is the same mechanism as the zero-price regression but an
  // order of magnitude larger — it takes the whole catalogue down for a day and invalidates
  // every collector cursor and ETag with it.
  removalCount?: number
  storedModelCount?: number
}

export async function runModelPricingSync(input: {
  env: Pick<
    ModelPricingEnv,
    'DB' | 'TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS' | 'TOKENBOARD_MODEL_PRICING_SOURCE_URL'
  >
  now?: Date
  force?: boolean
  fetcher?: PricingFetcher
}): Promise<ModelPricingSyncResult> {
  const now = input.now ?? new Date()
  const syncStartedAt = Date.now()
  const logicalNow = () => new Date(now.getTime() + Math.max(0, Date.now() - syncStartedAt))
  const sourceUrl = input.env.TOKENBOARD_MODEL_PRICING_SOURCE_URL?.trim() || defaultModelPricingSourceUrl
  const lockToken = randomId('pricing-sync')
  const claimed = await claimModelPricingSync({
    db: input.env.DB,
    sourceUrl,
    now,
    intervalHours: modelPricingSyncIntervalHours(input.env),
    force: input.force,
    lockToken
  })
  if (!claimed) {
    const locked = await isModelPricingSyncLocked(input.env.DB, now)
    return { status: 'skipped', reason: locked ? 'locked' : 'not-due', zeroFlips: [] }
  }

  let syncGeneration: string | null = null
  try {
    // Read the accepted baseline after the claim: the claim is the statement that creates the row
    // on a deployment that has never synced, so a read placed before it always sees nothing. One
    // extra D1 read per sync, at most once a day, in exchange for a size gate that compares against
    // what this deployment actually published rather than against a constant someone has to
    // remember to raise.
    //
    // An unreadable row is logged and then treated as "no baseline", which selects the absolute
    // ceiling and lets this sync publish. It must not fail the sync: `model_count` is only ever
    // rewritten by a success, so refusing to run on a corrupt row would fail forever. This is not a
    // silent fallback: the log carries the underlying reader's message verbatim, which names the
    // offending column for a bad stored value (`... has an invalid modelCount`) and degrades to a
    // plain `... state is malformed` when the row fails its shape check before any column is read;
    // either way the next success repairs the row.
    let syncState: ModelPricingSyncState | null
    try {
      syncState = await readModelPricingSyncState(input.env.DB)
    } catch (error) {
      console.error(
        `Model pricing sync state is unusable and was skipped for this run, so the absolute entry ` +
          `ceiling applies and a successful sync will rewrite it: ${errorMessage(error)}`
      )
      syncState = null
    }
    const snapshot = await fetchModelPricingSource({
      sourceUrl,
      now,
      fetcher: input.fetcher,
      force: input.force,
      previous: syncState ? { modelCount: syncState.modelCount, lastSuccessAt: syncState.lastSuccessAt } : undefined
    })
    syncGeneration = randomId('pricing-generation')
    const diff = await replaceModelPricing({
      db: input.env.DB,
      models: snapshot.models,
      sourceUrl: snapshot.sourceUrl,
      fetchedAt: snapshot.fetchedAt,
      syncGeneration,
      lockToken,
      now: logicalNow()
    })
    const completedAt = logicalNow()
    if (diff.changes.length === 0 && diff.removals.length === 0 && !input.force) {
      // Nothing to publish: bumping the generation would invalidate every active cursor and
      // ETag for a catalogue that did not change. Release the lock and advance the success
      // timestamp without touching the catalogue rows or the generation.
      await markModelPricingSyncUnchanged({
        db: input.env.DB,
        lockToken,
        sourceUrl: snapshot.sourceUrl,
        now: completedAt,
        leaseNow: completedAt,
        sourceUpdatedAt: snapshot.latestSourceUpdatedAt,
        modelCount: snapshot.models.length
      })
      return {
        status: 'success',
        modelCount: snapshot.models.length,
        sourceUpdatedAt: snapshot.latestSourceUpdatedAt,
        completedAt: completedAt.toISOString(),
        changed: false,
        zeroFlips: []
      }
    }
    await markModelPricingSyncSuccess({
      db: input.env.DB,
      lockToken,
      sourceUrl: snapshot.sourceUrl,
      now: completedAt,
      leaseNow: completedAt,
      sourceUpdatedAt: snapshot.latestSourceUpdatedAt,
      modelCount: snapshot.models.length,
      syncGeneration,
      changeCount: diff.changes.length,
      removals: diff.removals
    })
    return {
      status: 'success',
      modelCount: snapshot.models.length,
      sourceUpdatedAt: snapshot.latestSourceUpdatedAt,
      completedAt: completedAt.toISOString(),
      changed: diff.changes.length > 0 || diff.removals.length > 0,
      zeroFlips: diff.zeroFlips,
      removalCount: diff.removals.length,
      storedModelCount: diff.storedCount
    }
  } catch (error) {
    const message = errorMessage(error)
    try {
      await markModelPricingSyncFailure({
        db: input.env.DB,
        lockToken,
        sourceUrl,
        now: logicalNow(),
        error: message,
        syncGeneration
      })
    } catch (stateError) {
      throw new Error(`${message}; additionally failed to persist pricing sync failure: ${errorMessage(stateError)}`)
    }
    throw new Error(`Model pricing sync failed: ${message}`)
  }
}

export async function getModelPricing(input: {
  db: D1Database
  provider?: string
  includeInactive?: boolean
  limit?: number
  cursor?: string
}) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const state = await readModelPricingSyncState(input.db)
    const models = await listModelPricing(input.db, {
      provider: input.provider,
      activeOnly: !input.includeInactive,
      // The inactive catalogue is a historical view and is not scoped to the
      // currently active generation. Do not bind its pagination cursor to a
      // generation that can change while the caller walks the history.
      activeGeneration: input.includeInactive ? null : state?.activeGeneration,
      limit: input.limit,
      cursor: input.cursor
    })
    const currentState = await readModelPricingSyncState(input.db)
    if (samePricingState(state, currentState)) return { state, ...models }
    if (attempt < 2) await waitForPricingReadRetry(attempt)
  }
  throw new ApiError(
    'SERVICE_UNAVAILABLE',
    'Model pricing catalogue is temporarily unavailable; retry the request',
    503
  )
}

async function waitForPricingReadRetry(attempt: number) {
  const delayMs = 50 * 2 ** attempt
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
}

function samePricingState(left: ModelPricingSyncState | null, right: ModelPricingSyncState | null) {
  return left?.activeGeneration === right?.activeGeneration && left?.modelCount === right?.modelCount
}

export function modelPricingSyncEnabled(env: Pick<ModelPricingEnv, 'TOKENBOARD_MODEL_PRICING_SYNC_ENABLED'>) {
  const value = env.TOKENBOARD_MODEL_PRICING_SYNC_ENABLED
  if (value === undefined) return false
  const normalized = value.trim().toLowerCase()
  if (!['true', 'false', '1', '0'].includes(normalized)) {
    throw new Error('TOKENBOARD_MODEL_PRICING_SYNC_ENABLED must be true, false, 1, or 0')
  }
  return normalized === 'true' || normalized === '1'
}

export function modelPricingSyncIntervalHours(
  env: Pick<ModelPricingEnv, 'TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS'>
) {
  const value = env.TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS
  if (value === undefined) return defaultModelPricingSyncIntervalHours
  if (!/^\d+$/.test(value.trim())) throw invalidIntervalError()
  const parsed = Number(value.trim())
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxModelPricingSyncIntervalHours) {
    throw invalidIntervalError()
  }
  return parsed
}

export function pricingSyncTokenConfigured(env: Pick<ModelPricingEnv, 'TOKENBOARD_MODEL_PRICING_SYNC_TOKEN'>) {
  return Boolean(env.TOKENBOARD_MODEL_PRICING_SYNC_TOKEN?.trim())
}

export async function verifyPricingSyncToken(
  env: Pick<ModelPricingEnv, 'TOKENBOARD_MODEL_PRICING_SYNC_TOKEN'>,
  authorization: string | null | undefined
) {
  const expected = env.TOKENBOARD_MODEL_PRICING_SYNC_TOKEN?.trim()
  const provided = parsePricingSyncToken(authorization)
  if (!expected || !provided) return false
  const [expectedHash, providedHash] = await Promise.all([sha256(expected), sha256(provided)])
  if (expectedHash.length !== providedHash.length) return false
  let difference = 0
  for (let index = 0; index < expectedHash.length; index += 1) {
    difference |= expectedHash.charCodeAt(index) ^ providedHash.charCodeAt(index)
  }
  return difference === 0
}

export function parsePricingSyncToken(value: string | null | undefined) {
  const match = /^Bearer\s+(\S+)$/.exec(value ?? '')
  return match?.[1] ?? null
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function invalidIntervalError() {
  return new Error(
    `TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS must be an integer from 1 to ${maxModelPricingSyncIntervalHours}`
  )
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export type { ModelPricingSyncState }
export {
  defaultModelPricingPageSize,
  maxModelPricingPageSize,
  normalizeModelPricingLimit,
  parseModelPricingLimit,
  readModelPricingSyncState
}
