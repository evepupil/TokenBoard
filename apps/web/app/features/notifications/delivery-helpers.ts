import { webhookDiagnostic, type WebhookEnv } from './config'
import { markSubscriptionSkipped } from './delivery-state'
import { claimWebhookSubscription, hasSuccessfulDailyDelivery, type DueWebhookSubscription } from './queries'
import { localDateInTimezone, localTimeInTimezone } from './time'

export type DeliveryKind = 'daily' | 'test'
export type DeliveryStatus = 'success' | 'failure' | 'skipped'

const lockLeaseMinutes = 10

export class LocalDeliveryStateError extends Error {
  constructor(error: unknown) {
    super(errorMessage(error))
    this.name = 'LocalDeliveryStateError'
  }
}

export async function claimDueSubscription(db: D1Database, subscription: DueWebhookSubscription, now: Date) {
  return claimWebhookSubscription({
    db,
    subscriptionId: subscription.id,
    nowIso: now.toISOString(),
    lockedUntilIso: addMinutes(now, lockLeaseMinutes).toISOString()
  })
}

export async function shouldSkipAlreadyDelivered(input: {
  env: WebhookEnv
  subscription: DueWebhookSubscription
  kind: DeliveryKind
  now: Date
  reportDate: string
  scheduleSlot: string | null
}) {
  if (input.kind !== 'daily') return false
  if (!input.scheduleSlot) throw new Error('Missing webhook schedule slot')
  const delivered = await hasSuccessfulDailyDelivery({
    db: input.env.DB,
    subscriptionId: input.subscription.id,
    reportDate: input.reportDate,
    scheduleSlot: input.scheduleSlot
  })
  if (!delivered) return false
  await markSkippedOrThrow(input, 'Already delivered')
  return true
}

export async function markSkippedOrThrow(
  input: {
    env: WebhookEnv
    subscription: DueWebhookSubscription
    now: Date
    reportDate: string
    scheduleSlot: string | null
  },
  reason: string
) {
  try {
    await markSubscriptionSkipped({
      db: input.env.DB,
      subscription: input.subscription,
      now: input.now,
      reportDate: input.reportDate,
      scheduleSlot: input.scheduleSlot,
      reason
    })
  } catch (error) {
    throw new LocalDeliveryStateError(error)
  }
}

export function reportDateForDelivery(kind: DeliveryKind, subscription: DueWebhookSubscription, now: Date) {
  if (kind === 'daily') {
    return (
      subscription.pendingReportDate ?? localDateInTimezone(new Date(subscription.nextRunAt), subscription.timezone)
    )
  }
  return localDateInTimezone(now, subscription.timezone)
}

export function scheduleSlotForDelivery(kind: DeliveryKind, subscription: DueWebhookSubscription, reportDate: string) {
  if (kind !== 'daily') return null
  // The history unique key is (user_id, report_date, schedule_slot); without
  // the zone prefix, two subscriptions at the same local time in different
  // timezones collide on the same local date, and the second delivery's row
  // (and share link) silently reuses the first via DO NOTHING. The prefix
  // keys slots by zone while `T` still separates date from time for every
  // label and slot parser.
  return (
    subscription.pendingScheduleSlot ??
    `${subscription.timezone}#${reportDate}T${localTimeInTimezone(new Date(subscription.nextRunAt), subscription.timezone)}`
  )
}

export function incrementCounts(counts: { sent: number; failed: number; skipped: number }, status: DeliveryStatus) {
  if (status === 'success') counts.sent += 1
  if (status === 'failure') counts.failed += 1
  if (status === 'skipped') counts.skipped += 1
}

// Log-path formatting: the webhook configuration error carries a generic user-facing message
// plus the operator detail, so the diagnostic is preferred here while `safeWebhookErrorMessage`
// (what lands in the user-visible delivery log) stays on the generic message.
export function errorMessage(error: unknown) {
  return (webhookDiagnostic(error) ?? rawErrorMessage(error)).slice(0, 500)
}

export function safeWebhookErrorMessage(error: unknown) {
  return redactWebhookSecrets(rawErrorMessage(error)).slice(0, 500)
}

function rawErrorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}

function redactWebhookSecrets(value: string) {
  return value
    .replace(/([?&](?:key|access_token|sign)=)[^&#\s"'<>]+/gi, '$1[redacted]')
    .replace(/(\/open-apis\/bot\/v2\/hook\/)[^/?#\s"'<>]+/gi, '$1[redacted]')
}

function addMinutes(date: Date, minutes: number) {
  return new Date(date.getTime() + minutes * 60 * 1000)
}
