import { z } from 'zod'
import { isValidTimezone } from '../../lib/timezone'

// The pairing/reconnect bodies are a handful of short fields: the largest legal
// body is well under 1 KiB. 16 KiB leaves >10x headroom while keeping an
// anonymous client from buffering the platform body limit into the isolate
// before the schema rejects it — the same capped reader the ingest routes use,
// though their batch ceiling (500 snapshots) is necessarily larger.
export const maxDeviceRequestBodyBytes = 16 * 1024

export const devicePairRequestSchema = z.object({
  pairingCode: z.string().min(8),
  deviceName: z.string().trim().min(1).max(80).optional(),
  platform: z.string().trim().min(1).max(40).optional(),
  timezone: z.string().min(1).max(80).refine(isValidTimezone, 'Invalid timezone').optional()
})

export type DevicePairRequest = z.infer<typeof devicePairRequestSchema>
