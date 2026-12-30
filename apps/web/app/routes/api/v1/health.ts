import { createRoute } from 'honox/factory'
import { probeWorkerSchema } from '../../../db/worker-schema'
import { modelPricingSyncEnabled, readModelPricingSyncState } from '../../../features/model-pricing/service'
import { jsonError } from '../../../lib/http'
import { clientIpRateLimitSubject, enforceRequestRateLimit, readRateLimitPolicies } from '../../../lib/rate-limit'
import { edgeRateLimitersConfigured } from '../../../lib/rate-limit'
import { serverVersion } from '../../../lib/version'

type ModelPricingDiagnostics = {
  enabled: boolean
  status: 'running' | 'success' | 'failed' | 'unknown'
  lastSuccessAt: string | null
  modelCount: number | null
  hoursSinceSuccess: number | null
}

export const GET = createRoute(async (c) => {
  try {
    // The schema probe reads the database on every request and the endpoint is anonymous, so
    // the ceiling keeps health checks from becoming an unbounded read path. The ceiling stays
    // on the edge binding (`edgeOnly`): the D1 fallback would write to the very database this
    // endpoint reports on, so a database that is down would turn the diagnostic into a 500
    // instead of the "cannot tell" answer it exists to give.
    await enforceRequestRateLimit(c.env, {
      policy: readRateLimitPolicies.healthRead,
      subject: clientIpRateLimitSubject(c.req.raw.headers),
      edgeOnly: true
    })
    // A health probe that an intermediary can cache reports a stale verdict: the endpoint
    // would keep answering "ok" after the deployment behind it stopped being healthy.
    c.header('Cache-Control', 'no-store')
    // The version rides along so a probe can also answer "which deployment is behind this
    // URL" — the question that took a static-asset hash comparison to settle once.
    // `rateLimitEdge` answers whether this deployment has the edge rate-limit bindings: without
    // them the Worker silently keeps the D1 counter, and a bindings-less config deployed by
    // hand would otherwise look identical from the outside.
    // `schema` answers the other deployment question: does this database actually carry the
    // columns this build expects? The upstream pipeline publishes code without running the
    // wrangler migrations, so a merge can go live against a database that is a migration
    // behind; a pending step here names what is missing before any usage route 500s.
    const schema = c.env.DB
      ? await probeWorkerSchema(c.env.DB).catch(() => ({ ready: null as boolean | null, pending: [] }))
      : { ready: null as boolean | null, pending: [] }
    // `modelPricing` answers "is the price catalogue still being refreshed". The December 2026
    // outage proved nobody could ask: the sync failed on every attempt for roughly nine days and
    // the only signals were a console.error on the cron path and a `status` column nothing read,
    // so every model published in that window priced as an unpriced lower bound on the boards.
    // Alert on `enabled && (hoursSinceSuccess === null || hoursSinceSuccess > 48)`. Both branches
    // have to be there, because `null` is not one condition but three, and each is a real outage
    // shape the threshold alone would miss:
    //   - no readable row at all (missing DB binding, or the state read threw);
    //   - a row that has never succeeded, so `last_success_at` is NULL;
    //   - a `last_success_at` in the future, i.e. a clock we cannot trust, which as a negative
    //     age would compare false against every positive threshold forever.
    // `enabled` separately keeps a deployment that runs no sync on purpose from paging. This is a
    // pollable surface, not a page — nothing in this repository pushes on a failed sync (the
    // catalogue-collapse and zero-flip notices are console.error only, and the webhook channel is
    // the daily report), so it only helps once something asks. A refusal and an upstream outage
    // look identical here — both are `status: "failed"` over an old `lastSuccessAt`; the difference
    // is in `model_pricing_sync_state.last_error` or the Worker log, never in this response,
    // because the endpoint is anonymous and that text carries the upstream URL and a response
    // excerpt. The extra read costs one D1 row per request and stays inside the same ceiling as
    // the schema probe above.
    const modelPricing = await readModelPricingDiagnostics(c.env)
    return c.json({
      ok: true,
      name: 'TokenBoard',
      version: serverVersion,
      rateLimitEdge: edgeRateLimitersConfigured(c.env),
      schema,
      modelPricing
    })
  } catch (error) {
    return jsonError(c, error)
  }
})

// Fail-soft by construction, the same way the schema probe is: this endpoint exists to be able to
// say "cannot tell", so a diagnostic read that throws has to answer `unknown` rather than turn
// the health check into a 500 — with the database down, that is precisely when the answer is
// needed. `enabled` is reported even then, because a deployment that switched the sync off on
// purpose is not a broken one, and a monitor that cannot tell the two apart pages for nothing.
async function readModelPricingDiagnostics(env: {
  DB?: D1Database
  TOKENBOARD_MODEL_PRICING_SYNC_ENABLED?: string
}): Promise<ModelPricingDiagnostics> {
  // Malformed flag values throw on purpose: an unparseable setting means the sync state is
  // unknown to the Worker too, and quietly reading it as disabled would hide a live outage.
  const enabled = modelPricingSyncEnabled(env)
  const state = env.DB ? await readModelPricingSyncState(env.DB).catch(() => null) : null
  if (!state) {
    return { enabled, status: 'unknown', lastSuccessAt: null, modelCount: null, hoursSinceSuccess: null }
  }
  return {
    enabled,
    status: state.status,
    lastSuccessAt: state.lastSuccessAt,
    modelCount: state.modelCount,
    hoursSinceSuccess: hoursSinceSuccess(state.lastSuccessAt)
  }
}

// Two decimals is plenty for an age measured in hours, and it keeps the field stable enough for a
// monitor to compare against a threshold without rounding at its own end. A timestamp in the future
// reports `null` rather than a negative age: `negative > 48` is false forever, so clock skew would
// silence the alert through the very field meant to catch a stale catalogue. Clamping to zero would
// be worse — it reads a broken clock as "synced a moment ago". `null` lands in the criterion's
// unusable-age branch, which fires.
function hoursSinceSuccess(lastSuccessAt: string | null) {
  if (lastSuccessAt === null) return null
  const at = Date.parse(lastSuccessAt)
  if (Number.isNaN(at) || at > Date.now()) return null
  return Math.round(((Date.now() - at) / 3_600_000) * 100) / 100
}
