import { createRoute } from 'honox/factory'
import { verifyUploadToken } from '../../../../features/auth/middleware'
import { toIngestErrorDetails } from '../../../../features/ingest/error-details'
import { maxIngestBodyBytes, snapshotCheckRequestSchema } from '../../../../features/ingest/schema'
import { checkExistingSnapshots } from '../../../../features/ingest/service'
import { ApiError } from '../../../../lib/errors'
import { jsonError, readJsonBodyWithLimit } from '../../../../lib/http'
import { clientIpRateLimitSubject, enforceRequestRateLimit, writeRateLimitPolicies } from '../../../../lib/rate-limit'

export const POST = createRoute(async (c) => {
  try {
    await enforceRequestRateLimit(c.env, {
      policy: writeRateLimitPolicies.ingestCheckIp,
      subject: clientIpRateLimitSubject(c.req.raw.headers)
    })
    const user = await verifyUploadToken(c.env, c.req.header('authorization') ?? null)
    await enforceRequestRateLimit(c.env, {
      policy: writeRateLimitPolicies.ingestCheck,
      subject: { kind: 'upload-token', value: user.uploadTokenHash }
    })
    const parsed = snapshotCheckRequestSchema.safeParse(await readJsonBodyWithLimit(c.req.raw, maxIngestBodyBytes))
    if (!parsed.success) {
      throw new ApiError('BAD_REQUEST', 'Invalid request', 400, undefined, toIngestErrorDetails(parsed.error))
    }
    const result = await checkExistingSnapshots(c.env.DB, user, parsed.data.keys)
    return c.json(result)
  } catch (error) {
    return jsonError(c, error)
  }
})
