import type { Context } from 'hono'

/**
 * The fixed stages a page can report. A closed union rather than `string` so a caller cannot
 * pass a dynamic value (a parameter name, a user id) into the header: `Server-Timing` is
 * public response metadata, and the promise is that it carries only these labels and elapsed
 * milliseconds.
 */
export type ServerTimingStage = 'auth' | 'timezone' | 'usage' | 'leaderboard'

/**
 * Measures one named stage of a request and reports it through `Server-Timing`.
 *
 * The dashboard and the boards are `no-store` and rebuilt per request, so a slow navigation
 * cannot be attributed from the outside: the aggregate query, the session read and the network
 * all show up as one response time. Each stage reports only its fixed label and elapsed
 * milliseconds — never a user id, token, SQL text or data — so the header can be read from any
 * client without exposing what the request was about.
 *
 * The measurement is recorded in `finally`, so a stage that throws is still timed and then its
 * error is rethrown unchanged; this reports, it does not swallow.
 */
export async function measureServerTiming<T>(c: Context, name: ServerTimingStage, work: () => Promise<T>): Promise<T> {
  const start = performance.now()
  try {
    return await work()
  } finally {
    c.header('Server-Timing', `${name};dur=${(performance.now() - start).toFixed(1)}`, { append: true })
  }
}
