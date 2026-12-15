import { existsSync, readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Default to the config next to this script — the same anchor `check-production-route.mjs`
// uses — so invoking either checker from any working directory reads the same file; the
// default relative path used to depend on `process.cwd()`, which made a bare run from the
// repository root fail differently from the route checker.
const DEFAULT_CONFIG_FILE = fileURLToPath(new URL('../wrangler.production.jsonc', import.meta.url))
const CONFIG_FILE = process.env.TOKENBOARD_WRANGLER_CONFIG?.trim() || DEFAULT_CONFIG_FILE
const EXAMPLE_FILE = 'wrangler.production.example.jsonc'
const DAILY_REPORT_HISTORY_DAYS_MAX = 31
const USAGE_SUMMARY_BACKFILL_LIMIT_MAX = 500
const WEBHOOK_LOG_RETENTION_DAYS_MAX = 365
const WEBHOOK_CRON_BATCH_SIZE_MAX = 50
const MODEL_PRICING_SYNC_INTERVAL_HOURS_MAX = 168
const DEFAULT_MODEL_PRICING_SOURCE_URL = 'https://models.dev/api.json'
const REQUIRED_RATE_LIMIT_BINDINGS = new Map([
  ['RATE_LIMIT_120', { limit: 120, period: 60 }],
  ['RATE_LIMIT_300', { limit: 300, period: 60 }]
])

// v0.6.0 retired the git-mode client. The install page forwards a non-default
// repo URL or a pinned ref to setup as --repo-url/--repo-ref, and setup refuses
// that; a deployment configured that way would pass every other check here and
// ship install prompts that always fail. Both variables therefore stay at the
// project defaults, and a fork installs the binary from its own release feed
// (--release-repo/--release-base-url) instead. Keep these values in sync with
// defaultCollectorRepoUrl in app/features/device/components/install-command-commands.ts.
const DEFAULT_COLLECTOR_REPO_URL = 'https://github.com/evepupil/TokenBoard.git'
const DEFAULT_COLLECTOR_REPO_REFS = new Set(['master', 'main'])

function normalizeRepoUrl(url) {
  return String(url)
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
}

const configPath = resolve(CONFIG_FILE)

if (!existsSync(configPath)) {
  fail(
    `Production deploy requires ${CONFIG_FILE}. Copy ${EXAMPLE_FILE} and fill the route, BETTER_AUTH_URL, and D1 database_id.`
  )
}

const content = readFileSync(configPath, 'utf8')
const config = parseJsoncConfig(content)

if (hasPlaceholderValue(config)) {
  fail(`${CONFIG_FILE} still contains placeholder values.`)
}

if (config.workers_dev !== false) {
  fail(`${CONFIG_FILE} is missing workers_dev: false.`)
}

const betterAuthUrl = readRequiredString(config.vars?.BETTER_AUTH_URL, 'vars.BETTER_AUTH_URL')
validateProductionAuthUrl(betterAuthUrl)
validateCollectorRepoUrl(
  readRequiredString(config.vars?.TOKENBOARD_COLLECTOR_REPO_URL, 'vars.TOKENBOARD_COLLECTOR_REPO_URL')
)
validateCollectorRepoRef(readRequiredString(config.vars?.TOKENBOARD_COLLECTOR_REF, 'vars.TOKENBOARD_COLLECTOR_REF'))
const routePattern = readRequiredString(firstRoute(config).pattern, 'routes[0].pattern')
validateProductionRoute(routePattern)
validateAuthUrlMatchesRoute(betterAuthUrl, routePattern)
validateProductionDatabaseId(readRequiredString(d1Database(config).database_id, 'd1_databases[DB].database_id'))
validateOptionalIntegerString(
  config.vars?.TOKENBOARD_DAILY_REPORT_HISTORY_DAYS,
  'vars.TOKENBOARD_DAILY_REPORT_HISTORY_DAYS',
  1,
  DAILY_REPORT_HISTORY_DAYS_MAX
)
validateOptionalIntegerString(
  config.vars?.TOKENBOARD_USAGE_SUMMARY_BACKFILL_LIMIT,
  'vars.TOKENBOARD_USAGE_SUMMARY_BACKFILL_LIMIT',
  1,
  USAGE_SUMMARY_BACKFILL_LIMIT_MAX
)
validateOptionalBooleanString(config.vars?.TOKENBOARD_USAGE_SUMMARY_STRICT, 'vars.TOKENBOARD_USAGE_SUMMARY_STRICT')
validateOptionalIntegerString(
  config.vars?.TOKENBOARD_WEBHOOK_LOG_RETENTION_DAYS,
  'vars.TOKENBOARD_WEBHOOK_LOG_RETENTION_DAYS',
  1,
  WEBHOOK_LOG_RETENTION_DAYS_MAX
)
validateOptionalIntegerString(
  config.vars?.TOKENBOARD_WEBHOOK_CRON_BATCH_SIZE,
  'vars.TOKENBOARD_WEBHOOK_CRON_BATCH_SIZE',
  1,
  WEBHOOK_CRON_BATCH_SIZE_MAX
)
validateOptionalBooleanString(
  config.vars?.TOKENBOARD_MODEL_PRICING_SYNC_ENABLED,
  'vars.TOKENBOARD_MODEL_PRICING_SYNC_ENABLED'
)
validateOptionalIntegerString(
  config.vars?.TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS,
  'vars.TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS',
  1,
  MODEL_PRICING_SYNC_INTERVAL_HOURS_MAX
)
validateModelPricingSourceUrl(config.vars?.TOKENBOARD_MODEL_PRICING_SOURCE_URL ?? DEFAULT_MODEL_PRICING_SOURCE_URL)
validateRateLimitBindings(config)
validateRequiredCronTrigger(config)
validateWorkerFirstAssetRoutes(config)
validateNoInlineAuthSecret(config)
validateNoInlineWebhookEncryptionKey(config)
validateNoInlineGithubClientSecret(config)

// The anonymous cost ceilings in app/lib/rate-limit.ts resolve a policy to a binding named by
// its (limit, period) pair. A production config without the bindings does not fail — the
// runtime falls back to the D1 counter — so a config that predates this feature would ship a
// Worker silently paying the D1 round trips the bindings exist to remove. Demand the exact set
// instead, and let drift fail the deploy rather than the fallback absorb it.
function validateRateLimitBindings(config) {
  const entries = Array.isArray(config.ratelimits) ? config.ratelimits : []
  const seen = new Map()
  const namespaceIds = new Set()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      fail(`${CONFIG_FILE} ratelimits entries must be objects.`)
    }
    const name = readRequiredString(entry.name, 'ratelimits[].name')
    const namespaceId = readRequiredString(entry.namespace_id, 'ratelimits[].namespace_id')
    if (!/^[1-9]\d*$/.test(namespaceId)) {
      fail(`${CONFIG_FILE} ratelimits[${name}].namespace_id must be a positive integer string.`)
    }
    // A shared namespace makes two bindings count into one bucket per key; within one Worker
    // that is never intended, so the duplicate is a config error rather than shared capacity.
    if (namespaceIds.has(namespaceId)) {
      fail(`${CONFIG_FILE} reuses ratelimits namespace_id ${namespaceId}.`)
    }
    namespaceIds.add(namespaceId)
    if (!entry.simple || typeof entry.simple !== 'object') {
      fail(`${CONFIG_FILE} ratelimits[${name}] must declare a simple limit.`)
    }
    if (seen.has(name)) {
      fail(`${CONFIG_FILE} declares ratelimits[${name}] twice.`)
    }
    seen.set(name, entry.simple)
  }
  for (const [name, expected] of REQUIRED_RATE_LIMIT_BINDINGS) {
    const simple = seen.get(name)
    if (!simple) {
      fail(`${CONFIG_FILE} is missing the ${name} rate limit binding (app/lib/rate-limit.ts).`)
    }
    if (simple.limit !== expected.limit || simple.period !== expected.period) {
      fail(
        `${CONFIG_FILE} ${name} must limit ${expected.limit} requests per ${expected.period}s, found ${simple.limit}/${simple.period}.`
      )
    }
    seen.delete(name)
  }
  for (const name of seen.keys()) {
    fail(`${CONFIG_FILE} declares unexpected rate limit binding ${name}.`)
  }
}

// `BETTER_AUTH_SECRET` must come from `wrangler secret put`, never from `vars`, which is
// committed to the repository in plain text. The runtime refuses to sign sessions without
// it (see `features/auth/auth.ts`), so a deploy that forgot the secret would fail on its
// first request; this catches the same mistake before anything ships.
function validateNoInlineAuthSecret(config) {
  const inline = config.vars?.BETTER_AUTH_SECRET
  if (typeof inline === 'string' && inline.trim()) {
    fail(
      `${CONFIG_FILE} sets vars.BETTER_AUTH_SECRET. Configure it as a Worker secret instead (\`wrangler secret put BETTER_AUTH_SECRET\`), so the value is not committed.`
    )
  }
}

// `WEBHOOK_ENCRYPTION_KEY` is required to be a Worker secret too (AGENTS.md): it decrypts the
// stored webhook URLs, so committing it to `vars` would leak the key that protects them. The
// deploy writes none today, but nothing stopped a hand-edit until this guard.
function validateNoInlineWebhookEncryptionKey(config) {
  const inline = config.vars?.WEBHOOK_ENCRYPTION_KEY
  if (typeof inline === 'string' && inline.trim()) {
    fail(
      `${CONFIG_FILE} sets vars.WEBHOOK_ENCRYPTION_KEY. Configure it as a Worker secret instead (\`wrangler secret put WEBHOOK_ENCRYPTION_KEY\`), so the value is not committed.`
    )
  }
}

// `GITHUB_CLIENT_SECRET` is the third credential that must be a Worker secret, not a var:
// `vars` is committed, and the OAuth client secret is what mints sessions. `GITHUB_CLIENT_ID`
// stays allowed in `vars` — it is public by design.
function validateNoInlineGithubClientSecret(config) {
  const inline = config.vars?.GITHUB_CLIENT_SECRET
  if (typeof inline === 'string' && inline.trim()) {
    fail(
      `${CONFIG_FILE} sets vars.GITHUB_CLIENT_SECRET. Configure it as a Worker secret instead (\`wrangler secret put GITHUB_CLIENT_SECRET\`), so the value is not committed.`
    )
  }
}

function parseJsoncConfig(value) {
  try {
    return JSON.parse(stripJsonc(value))
  } catch (error) {
    fail(`${CONFIG_FILE} must be valid JSONC: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function stripJsonc(value) {
  let result = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    const next = value[index + 1]
    if (inString) {
      result += char
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      result += char
      continue
    }
    if (char === '/' && next === '/') {
      while (index < value.length && value[index] !== '\n') index += 1
      result += '\n'
      continue
    }
    if (char === '/' && next === '*') {
      index += 2
      while (index < value.length && !(value[index] === '*' && value[index + 1] === '/')) index += 1
      index += 1
      continue
    }
    result += char
  }
  return stripTrailingCommas(result)
}

function stripTrailingCommas(value) {
  let result = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (inString) {
      result += char
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      result += char
      continue
    }
    if (char === ',') {
      let nextIndex = index + 1
      while (/\s/.test(value[nextIndex] ?? '')) nextIndex += 1
      if (value[nextIndex] === '}' || value[nextIndex] === ']') continue
    }
    result += char
  }
  return result
}

function hasPlaceholderValue(value) {
  if (typeof value === 'string') {
    return /<[^>]+>/.test(value) || value === '00000000-0000-0000-0000-000000000000'
  }
  if (Array.isArray(value)) return value.some(hasPlaceholderValue)
  if (value && typeof value === 'object') {
    return Object.values(value).some(hasPlaceholderValue)
  }
  return false
}

function readRequiredString(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    fail(`${CONFIG_FILE} is missing ${field}.`)
  }
  return value.trim()
}

function validateOptionalIntegerString(value, field, min, max) {
  if (value === undefined) return
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) {
    fail(`${CONFIG_FILE} ${field} must be an integer from ${min} to ${max}.`)
  }
  const parsed = Number(value.trim())
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    fail(`${CONFIG_FILE} ${field} must be an integer from ${min} to ${max}.`)
  }
}

function validateOptionalBooleanString(value, field) {
  if (value === undefined) return
  if (typeof value !== 'string') {
    fail(`${CONFIG_FILE} ${field} must be true, false, 1, or 0.`)
  }
  const normalized = value.trim().toLowerCase()
  if (!['true', 'false', '1', '0'].includes(normalized)) {
    fail(`${CONFIG_FILE} ${field} must be true, false, 1, or 0.`)
  }
}

// The same route `check-production-route.mjs` preflights and wrangler publishes: the first
// enabled custom domain. Taking `routes[0]` instead let a config whose first entry is a
// zone route (or a disabled one) validate one host while the deploy preflight and the
// published worker served another, so the OAuth origin check could pass against a domain
// that is not where the app actually answers.
function firstRoute(config) {
  const route = Array.isArray(config.routes)
    ? config.routes.find((value) => value && value.custom_domain === true && typeof value.pattern === 'string')
    : undefined
  if (!route) {
    fail(`${CONFIG_FILE} is missing an enabled custom domain route.`)
  }
  return route
}

function d1Database(config) {
  if (!Array.isArray(config.d1_databases) || config.d1_databases.length === 0) {
    fail(`${CONFIG_FILE} is missing d1_databases.`)
  }
  // The `DB` binding is what the Worker and `wrangler d1 migrations` address; falling back
  // to the first entry let a config with a renamed binding pass this check and fail later
  // with wrangler's "Couldn't find a D1 DB with the name or binding 'DB'".
  const database = config.d1_databases.find((item) => item?.binding === 'DB')
  if (!database) {
    fail(`${CONFIG_FILE} d1_databases has no entry bound as DB.`)
  }
  return database
}

function validateProductionAuthUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    fail(`${CONFIG_FILE} BETTER_AUTH_URL must be a valid production URL.`)
  }
  if (url.protocol !== 'https:') {
    fail(`${CONFIG_FILE} BETTER_AUTH_URL must use https.`)
  }
  if (
    hasExplicitDefaultHttpsPort(value) ||
    url.port ||
    url.username ||
    url.password ||
    isUnsafeProductionHostname(url.hostname) ||
    !isValidHostname(url.hostname)
  ) {
    fail(`${CONFIG_FILE} BETTER_AUTH_URL must use a public hostname without credentials or an explicit port.`)
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    fail(`${CONFIG_FILE} BETTER_AUTH_URL must be an origin without path, query, or hash.`)
  }
}

function validateCollectorRepoUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    fail(`${CONFIG_FILE} vars.TOKENBOARD_COLLECTOR_REPO_URL must be a valid https GitHub repository URL.`)
  }

  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password) {
    fail(`${CONFIG_FILE} vars.TOKENBOARD_COLLECTOR_REPO_URL must be a valid https GitHub repository URL.`)
  }
  // The install page and setup-options accept a trailing slash as the same
  // source, so normalize it before the shape check instead of rejecting a
  // spelling the page can express.
  const pathname = url.pathname.replace(/\/+$/, '')
  if (!/^\/[^/]+\/[^/]+(?:\.git)?$/.test(pathname) || url.search || url.hash) {
    fail(`${CONFIG_FILE} vars.TOKENBOARD_COLLECTOR_REPO_URL must be a valid https GitHub repository URL.`)
  }
  if (normalizeRepoUrl(value) !== normalizeRepoUrl(DEFAULT_COLLECTOR_REPO_URL)) {
    fail(
      `${CONFIG_FILE} vars.TOKENBOARD_COLLECTOR_REPO_URL must be the project default (${DEFAULT_COLLECTOR_REPO_URL}): ` +
        'the git-mode client is retired, and the install page forwards a fork or mirror URL to setup, which refuses it. ' +
        'Fork deployments keep the default here and install the binary from their own release feed instead.'
    )
  }
}

function validateCollectorRepoRef(value) {
  if (!value.trim() || /\s/.test(value)) {
    fail(`${CONFIG_FILE} vars.TOKENBOARD_COLLECTOR_REF must be a non-empty branch or ref name.`)
  }
  if (!DEFAULT_COLLECTOR_REPO_REFS.has(value)) {
    fail(
      `${CONFIG_FILE} vars.TOKENBOARD_COLLECTOR_REF must be the project default branch (master or main): ` +
        'a pinned ref is forwarded to setup as --repo-ref, which the retired git client cannot satisfy.'
    )
  }
}

function validateModelPricingSourceUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    fail(`${CONFIG_FILE} vars.TOKENBOARD_MODEL_PRICING_SOURCE_URL must be https://models.dev/api.json.`)
  }
  if (
    hasExplicitDefaultHttpsPort(value) ||
    url.protocol !== 'https:' ||
    url.hostname !== 'models.dev' ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/api.json' ||
    url.search ||
    url.hash
  ) {
    fail(`${CONFIG_FILE} vars.TOKENBOARD_MODEL_PRICING_SOURCE_URL must be https://models.dev/api.json.`)
  }
}

function hasExplicitDefaultHttpsPort(value) {
  return /^https:\/\/(?:[^/?#@]*@)?(?:\[[^\]]+\]|[^/?#:]+):0*443(?:[/?#]|$)/i.test(value)
}

function validateProductionRoute(value) {
  // wrangler rejects wildcard operators in custom domains outright ("Wildcard operators (*)
  // are not allowed in Custom Domains", verified against wrangler 4.173.1 dry-run), and this
  // config requires `custom_domain: true` (see check-production-route.mjs). Catching the `*`
  // here fails at config-check time with a precise message instead of a late dry-run error.
  if (value.trim().includes('*')) {
    fail(
      `${CONFIG_FILE} route pattern must not contain a wildcard: Cloudflare custom domains do not accept wildcard operators.`
    )
  }
  const hostname = extractProductionRouteHostname(value)
  if (isUnsafeProductionHostname(hostname) || !hostname.includes('.')) {
    fail(`${CONFIG_FILE} route pattern must be a production custom domain host.`)
  }
}

// The route pattern decides which hostnames reach this Worker; BETTER_AUTH_URL decides
// which origin Better Auth builds OAuth callback links against. When the two hosts
// diverge (for example after a domain rename), every sign-in round-trip starts on one
// host and posts back to the other, which fails at runtime. Validate the pair here so
// this checker and the CI generator both catch it before anything deploys.
function validateAuthUrlMatchesRoute(authUrl, routePattern) {
  if (!routePatternCoversHostname(routePattern, new URL(authUrl).hostname)) {
    fail(
      `${CONFIG_FILE} BETTER_AUTH_URL host must be covered by the enabled custom domain route's pattern host, or OAuth redirects will target a different origin.`
    )
  }
}

function routePatternCoversHostname(routePattern, hostname) {
  const pattern = routePattern.trim().toLowerCase().replace(/\.+$/, '')
  const target = hostname.toLowerCase().replace(/\.+$/, '')
  if (pattern.startsWith('*.')) {
    const base = pattern.slice(2)
    return target === base || target.endsWith(`.${base}`)
  }
  return target === pattern
}

function validateProductionDatabaseId(value) {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (!uuidPattern.test(value)) {
    fail(`${CONFIG_FILE} database_id must be a Cloudflare D1 database UUID.`)
  }
}

function validateRequiredCronTrigger(config) {
  if (!Array.isArray(config.triggers?.crons) || !config.triggers.crons.includes('*/15 * * * *')) {
    fail(`${CONFIG_FILE} triggers.crons must include */15 * * * * for scheduled webhook delivery.`)
  }
}

function validateWorkerFirstAssetRoutes(config) {
  if (config.assets?.binding !== 'ASSETS' || config.assets?.run_worker_first !== true) {
    fail(
      `${CONFIG_FILE} assets.binding must be ASSETS and assets.run_worker_first must be true so dynamic JSON, SVG, CSV, and static asset fallback routes are served correctly.`
    )
  }
}

function isLocalHostname(value) {
  return ['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(value.toLowerCase())
}

function isUnsafeProductionHostname(value) {
  const hostname = value
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
  if (
    !hostname ||
    isLocalHostname(hostname) ||
    hostname.endsWith('.local') ||
    isIP(hostname) !== 0 ||
    hostname.includes(':')
  ) {
    return true
  }

  // WHATWG URL parsing accepts abbreviated, hexadecimal, and octal IPv4
  // spellings (for example 127.1 and 0x7f.0.0.1). Reject them after parsing
  // as well, otherwise a route that looks like a hostname can resolve to a
  // private or loopback address in production.
  try {
    const parsedHostname = new URL(`https://${hostname}`).hostname.replace(/^\[|\]$/g, '')
    return isIP(parsedHostname) !== 0
  } catch {
    return false
  }
}

function extractProductionRouteHostname(value) {
  const route = value.trim()
  if (!route || /^https?:\/\//i.test(route) || /[/?#\s]/.test(route)) {
    fail(`${CONFIG_FILE} route pattern must be a production custom domain host.`)
  }

  const hostname = route
  if (!isValidHostname(hostname)) {
    fail(`${CONFIG_FILE} route pattern must be a production custom domain host.`)
  }
  return hostname
}

function isValidHostname(value) {
  if (value.length === 0 || value.length > 253) return false
  const labels = value.split('.')
  if (labels.length < 2) return false
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

function fail(message) {
  console.error(message)
  process.exit(1)
}
