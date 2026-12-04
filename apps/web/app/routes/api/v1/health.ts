import { createRoute } from 'honox/factory'
import { edgeRateLimitersConfigured } from '../../../lib/rate-limit'
import { serverVersion } from '../../../lib/version'

export const GET = createRoute((c) => {
  // A health probe that an intermediary can cache reports a stale verdict: the endpoint
  // would keep answering "ok" after the deployment behind it stopped being healthy.
  c.header('Cache-Control', 'no-store')
  // The version rides along so a probe can also answer "which deployment is behind this
  // URL" — the question that took a static-asset hash comparison to settle once.
  // `rateLimitEdge` answers whether this deployment has the edge rate-limit bindings: without
  // them the Worker silently keeps the D1 counter, and a bindings-less config deployed by
  // hand would otherwise look identical from the outside.
  return c.json({
    ok: true,
    name: 'TokenBoard',
    version: serverVersion,
    rateLimitEdge: edgeRateLimitersConfigured(c.env)
  })
})
