import { createRoute } from 'honox/factory'
import { AppNav } from '../../components/app-nav'
import { requireUserWithProfile } from '../../features/auth/middleware'
import { listUserDevices } from '../../features/device/service'
import { UsageDetailsPanel } from '../../features/usage/components/usage-details-panel'
import { getUsageDetails } from '../../features/usage/queries'
import { parseUsageDetailsFilters } from '../../features/usage/service'
import { timezoneOffsetLabel } from '../../lib/time'

export default createRoute(async (c) => {
  // The auth boundary already read the profile row; the page only needs its zone, so a second
  // `getProfileTimezoneSettings` lookup would be a serial round trip for data in hand.
  const { user, profile } = await requireUserWithProfile(c)
  const timezone = profile.timezone
  const filters = parseUsageDetailsFilters(
    {
      source: c.req.query('source'),
      startDate: c.req.query('startDate'),
      endDate: c.req.query('endDate'),
      device: c.req.query('device'),
      model: c.req.query('model')
    },
    new Date(),
    timezone
  )
  const [details, devices] = await Promise.all([
    getUsageDetails(c.env.DB, {
      userId: user.id,
      ...filters
    }),
    listUserDevices(c.env.DB, user.id)
  ])

  return c.render(
    <main class="min-h-screen bg-[var(--app-bg)] px-4 py-4 text-[var(--app-text)] sm:px-8 sm:py-6">
      <title>用量详情 - TokenBoard</title>
      <AppNav active="details" email={user.email} />
      <UsageDetailsPanel
        details={details}
        filters={filters}
        devices={devices}
        timezone={timezone}
        timezoneLabel={timezoneOffsetLabel(timezone)}
      />
    </main>
  )
})
