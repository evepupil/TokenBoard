import { createRoute } from 'honox/factory'
import { ZodError } from 'zod'
import { requireUser, requireUserWithProfile } from '../../features/auth/middleware'
import { NotificationsPage } from '../../features/notifications/components'
import { dailyReportHistoryRetentionDays, listDailyReportHistory } from '../../features/notifications/report-history'
import { getDailyReportShareSettings } from '../../features/notifications/report-share'
import { scheduleTimeSlotCount } from '../../features/notifications/schedule-fields'
import {
  createWebhookSubscription,
  deleteWebhookSubscription,
  hasValidEncryptionKey,
  listWebhookSubscriptions,
  parseDailyReportId,
  parseWebhookAction,
  parseWebhookCreateForm,
  parseWebhookId,
  parseWebhookUpdateForm,
  revokeDailyReportShare,
  sendWebhookTest,
  setWebhookSubscriptionEnabled,
  updateDailyReportShareSettings,
  updateWebhookSubscription
} from '../../features/notifications/service'
import { NotificationFormError, notificationFormErrorMessage } from '../../features/notifications/errors'
import { jsonError } from '../../lib/http'
import { enforceRequestRateLimit, writeRateLimitPolicies } from '../../lib/rate-limit'

export { NotificationsPage }

export const GET = createRoute(async (c) => {
  // The auth boundary already loaded the profile row; its zone feeds the page directly instead
  // of a duplicate lookup inside the batch below.
  const { user, profile } = await requireUserWithProfile(c)
  const reportHistoryRetentionDays = dailyReportHistoryRetentionDays(c.env)
  const [subscriptions, reportHistory, shareSettings] = await Promise.all([
    listWebhookSubscriptions(c.env.DB, user.id),
    listDailyReportHistory({
      db: c.env.DB,
      userId: user.id,
      limit: reportHistoryRetentionDays * scheduleTimeSlotCount,
      retentionDays: reportHistoryRetentionDays,
      now: new Date()
    }),
    getDailyReportShareSettings({
      db: c.env.DB,
      userId: user.id
    })
  ])

  return c.render(
    <NotificationsPage
      email={user.email}
      timezone={profile.timezone}
      subscriptions={subscriptions}
      reportHistory={reportHistory}
      dailyReportShareEnabled={shareSettings.dailyReportShareEnabled}
      reportHistoryRetentionDays={reportHistoryRetentionDays}
      saved={c.req.query('saved') === '1'}
      tested={c.req.query('tested') === '1'}
      testFailed={c.req.query('testFailed') === '1'}
      formErrorMessage={notificationFormErrorMessage(c.req.query('error'))}
      encryptionConfigured={hasValidEncryptionKey(c.env)}
    />
  )
})

export const POST = createRoute(async (c) => {
  try {
    const user = await requireUser(c)
    // The form has a `test` action that sends an outbound webhook request, and every action
    // writes D1 rows. Bound a scripted loop per user before any of it runs.
    await enforceRequestRateLimit(c.env, {
      policy: writeRateLimitPolicies.notificationsForm,
      subject: { kind: 'user', value: user.id }
    })
    const form = await c.req.parseBody({ all: true })
    const action = parseWebhookAction(form)

    if (action === 'update-share-settings') {
      await updateDailyReportShareSettings({
        db: c.env.DB,
        userId: user.id,
        enabled: form.dailyReportShareEnabled === 'on'
      })
      return c.redirect('/settings/notifications?saved=1', 303)
    }

    if (action === 'revoke-report-share') {
      await revokeDailyReportShare({
        db: c.env.DB,
        userId: user.id,
        reportId: parseDailyReportId(form)
      })
      return c.redirect('/settings/notifications?saved=1', 303)
    }

    const subscriptionId = parseWebhookId(form)

    if (action === 'create') {
      await createWebhookSubscription({
        env: c.env,
        userId: user.id,
        form: parseWebhookCreateForm(form)
      })
      return c.redirect('/settings/notifications?saved=1', 303)
    }

    if (action === 'update') {
      await updateWebhookSubscription({
        env: c.env,
        userId: user.id,
        subscriptionId,
        form: parseWebhookUpdateForm(form)
      })
      return c.redirect('/settings/notifications?saved=1', 303)
    }

    if (action === 'enable' || action === 'disable') {
      await setWebhookSubscriptionEnabled({
        db: c.env.DB,
        userId: user.id,
        subscriptionId,
        enabled: action === 'enable'
      })
      return c.redirect('/settings/notifications?saved=1', 303)
    }

    if (action === 'delete') {
      await deleteWebhookSubscription({
        db: c.env.DB,
        userId: user.id,
        subscriptionId
      })
      return c.redirect('/settings/notifications?saved=1', 303)
    }

    if (action === 'test') {
      const result = await sendWebhookTest({
        env: c.env,
        userId: user.id,
        subscriptionId
      })
      if (result.status !== 'success') {
        return c.redirect('/settings/notifications?testFailed=1', 303)
      }
      return c.redirect('/settings/notifications?tested=1', 303)
    }

    return c.redirect('/settings/notifications', 303)
  } catch (error) {
    const formErrorCode = notificationFormErrorCode(error)
    if (formErrorCode) {
      return c.redirect(`/settings/notifications?error=${formErrorCode}`, 303)
    }
    return jsonError(c, error)
  }
})

export { notificationFormErrorMessage }

function notificationFormErrorCode(error: unknown) {
  if (error instanceof ZodError) return 'invalid-request'
  if (error instanceof NotificationFormError) return error.formErrorCode
  return null
}
