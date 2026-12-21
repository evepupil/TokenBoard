import { createRoute } from 'honox/factory'
import { verifyUploadToken } from '../../../features/auth/middleware'
import { parseClientMetadata } from '../../../features/ingest/client-metadata'
import { toIngestErrorDetails } from '../../../features/ingest/error-details'
import { ingestRequestSchema, maxIngestBodyBytes } from '../../../features/ingest/schema'
import { ingestSnapshots } from '../../../features/ingest/service'
import { ApiError } from '../../../lib/errors'
import { jsonError, readJsonBodyWithLimit } from '../../../lib/http'
import { clientIpRateLimitSubject, enforceRequestRateLimit, writeRateLimitPolicies } from '../../../lib/rate-limit'

// The body ceiling lives with the batch-size schema so /ingest and /ingest/check enforce the
// same bound; it is re-exported here for the route tests.
export { maxIngestBodyBytes }

export const POST = createRoute(async (c) => {
  try {
    await enforceRequestRateLimit(c.env, {
      policy: writeRateLimitPolicies.ingestIp,
      subject: clientIpRateLimitSubject(c.req.raw.headers)
    })
    const user = await verifyUploadToken(c.env, c.req.header('authorization') ?? null)
    await enforceRequestRateLimit(c.env, {
      policy: writeRateLimitPolicies.ingest,
      subject: { kind: 'upload-token', value: user.uploadTokenHash }
    })
    const parsed = ingestRequestSchema.safeParse(await readJsonBodyWithLimit(c.req.raw, maxIngestBodyBytes))
    if (!parsed.success) {
      // The details let the collector isolate the rejected rows and deliver the rest; without
      // them a single bad row fails the whole batch until uploads pause for a day.
      throw new ApiError('BAD_REQUEST', 'Invalid request', 400, undefined, toIngestErrorDetails(parsed.error))
    }
    // The client's own account of what it runs on rides along with every upload; an absent
    // or malformed header is advisory metadata, never a reason to reject the batch.
    const clientMetadata = parseClientMetadata(c.req.raw.headers)
    const result = await ingestSnapshots(c.env.DB, user, parsed.data.snapshots, undefined, clientMetadata)
    return c.json(result)
  } catch (error) {
    return jsonError(c, error)
  }
})
