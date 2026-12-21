import { createRoute } from 'honox/factory'
import { probeWorkerSchema } from '../../../db/worker-schema'
import { jsonError } from '../../../lib/http'
import { clientIpRateLimitSubject, enforceRequestRateLimit, readRateLimitPolicies } from '../../../lib/rate-limit'
import { edgeRateLimitersConfigured } from '../../../lib/rate-limit'
import { serverVersion } from '../../../lib/version'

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
    return c.json({
      ok: true,
      name: 'TokenBoard',
      version: serverVersion,
      rateLimitEdge: edgeRateLimitersConfigured(c.env),
      schema
    })
  } catch (error) {
    return jsonError(c, error)
  }
})
