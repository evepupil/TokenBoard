// The Workers Rate Limiting binding (wrangler `ratelimits`). Counters are per Cloudflare
// location and approximate; the binding reports only whether the call is allowed.
export type RateLimiterBinding = {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export type Bindings = {
  ASSETS?: {
    fetch: typeof fetch
  }
  DB: D1Database
  // Edge rate limiters for the 60-second-window policies. Optional so local dev and tests
  // without the binding keep the exact D1 counter (app/lib/rate-limit.ts decides).
  RATE_LIMIT_60?: RateLimiterBinding
  RATE_LIMIT_120?: RateLimiterBinding
  RATE_LIMIT_240?: RateLimiterBinding
  RATE_LIMIT_300?: RateLimiterBinding
  BETTER_AUTH_SECRET?: string
  BETTER_AUTH_URL?: string
  TOKENBOARD_COLLECTOR_REPO_URL?: string
  TOKENBOARD_COLLECTOR_REF?: string
  TOKENBOARD_DAILY_REPORT_HISTORY_DAYS?: string
  TOKENBOARD_USAGE_SUMMARY_STRICT?: string
  TOKENBOARD_USAGE_SUMMARY_BACKFILL_LIMIT?: string
  // Optional tuning for the daily aggregate self-heal pass; the default chunk size is applied
  // when unset, so it needs no wrangler var to work.
  TOKENBOARD_USAGE_SELFHEAL_LIMIT?: string
  TOKENBOARD_WEBHOOK_LOG_RETENTION_DAYS?: string
  TOKENBOARD_WEBHOOK_CRON_BATCH_SIZE?: string
  TOKENBOARD_MODEL_PRICING_SYNC_ENABLED?: string
  TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS?: string
  TOKENBOARD_MODEL_PRICING_SOURCE_URL?: string
  TOKENBOARD_MODEL_PRICING_SYNC_TOKEN?: string
  TOKENBOARD_STEP_UP_REQUIRED?: string
  TOKENBOARD_ALLOW_DEV_IFRAME?: string
  WEBHOOK_ENCRYPTION_KEY?: string
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
}
