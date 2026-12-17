import { createRoute } from 'honox/factory'
import { AppNav } from '../../components/app-nav'
import { requireUserWithProfile } from '../../features/auth/middleware'
import { DashboardPreview } from '../../features/usage/components/dashboard-preview'
import { getDashboardSummary } from '../../features/usage/service'
import { timezoneOffsetLabel } from '../../lib/time'
import { measureServerTiming } from '../../lib/server-timing'

export default createRoute(async (c) => {
  // The auth boundary syncs the profile timezone from the browser cookie and hands the row back,
  // so this page renders in the same zone the public card uses — and does not re-read it.
  const { user, profile } = await measureServerTiming(c, 'auth', () => requireUserWithProfile(c))
  const summary = await measureServerTiming(c, 'usage', () =>
    getDashboardSummary(c.env.DB, user.id, new Date(), c.env, profile.timezone)
  )

  return c.render(
    <main class="min-h-screen bg-[var(--app-bg)] px-4 py-4 text-[var(--app-text)] sm:px-8 sm:py-6">
      <title>控制台 - TokenBoard</title>
      <AppNav active="dashboard" email={user.email} compact />
      <DashboardPreview
        summary={summary}
        userName={profile.displayName}
        timezone={profile.timezone}
        timezoneLabel={timezoneOffsetLabel(profile.timezone)}
      />
    </main>
  )
})
