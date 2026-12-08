import { describe, expect, test } from 'vitest'
import type { DueWebhookSubscription } from './queries'
import { nextRunAfterClearedPending } from './delivery-state/helpers'
import { scheduleSlotForDelivery } from './delivery-helpers'

function subscription(overrides: Partial<DueWebhookSubscription>): DueWebhookSubscription {
  return {
    id: 'sub_1',
    userId: 'user_1',
    timezone: 'UTC',
    scheduleTimesLocal: ['09:00'],
    scheduleWeekdays: [],
    nextRunAt: '2026-04-29T09:00:00.000Z',
    pendingScheduleSlot: null,
    failureCount: 0,
    ...overrides
  } as unknown as DueWebhookSubscription
}

describe('scheduleSlotForDelivery', () => {
  test('keys slots by timezone so same local times cannot collide on one local date', () => {
    // The history unique key is (user_id, report_date, schedule_slot). Without
    // the zone prefix these two subscriptions produce identical slots on the
    // same local date and the second delivery silently reuses the first row.
    const utc = subscription({ timezone: 'UTC', nextRunAt: '2026-04-29T09:00:00.000Z' })
    const shanghai = subscription({ timezone: 'Asia/Shanghai', nextRunAt: '2026-04-29T01:00:00.000Z' })

    const utcSlot = scheduleSlotForDelivery('daily', utc, '2026-04-29')
    const shanghaiSlot = scheduleSlotForDelivery('daily', shanghai, '2026-04-29')

    expect(utcSlot).toBe('UTC#2026-04-29T09:00')
    expect(shanghaiSlot).toBe('Asia/Shanghai#2026-04-29T09:00')
    expect(utcSlot).not.toBe(shanghaiSlot)
  })

  test('a pending slot is preserved verbatim across retries', () => {
    const pending = subscription({ pendingScheduleSlot: '2026-04-29T09:00' })
    expect(scheduleSlotForDelivery('daily', pending, '2026-04-29')).toBe('2026-04-29T09:00')
  })

  test('a test delivery carries no slot', () => {
    expect(scheduleSlotForDelivery('test', subscription({}), '2026-04-29')).toBeNull()
  })
})

describe('nextRunAfterClearedPending slot parsing', () => {
  test('a zone-prefixed slot still schedules from its own time, not from now', () => {
    // Both formats must resolve to the 09:00 slot (01:00Z) and advance to the
    // same-day 21:00 slot (13:00Z) even though the delivery cleared pending at
    // 22:00 local; falling back to `now` would push the next run to tomorrow.
    const sub = subscription({ timezone: 'Asia/Shanghai', scheduleTimesLocal: ['09:00', '21:00'] })
    const now = new Date('2026-04-29T14:00:00.000Z')

    expect(nextRunAfterClearedPending(sub, now, 'Asia/Shanghai#2026-04-29T09:00')).toBe('2026-04-29T13:00:00.000Z')
    expect(nextRunAfterClearedPending(sub, now, '2026-04-29T09:00')).toBe('2026-04-29T13:00:00.000Z')
  })
})
