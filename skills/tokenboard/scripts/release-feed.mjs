import { defaultReleaseRepo } from './client-binary.mjs'

// resolveReleaseFeed decides which release feed an install uses and what the config
// should record for later `self-update` runs.
//
// A feed supplied explicitly — by flag or environment — wins over the stored override
// and is persisted exactly. Switching back to the default repository is an explicit
// action too: it removes the stored override rather than recording nothing, because a
// config that keeps the old override would silently resolve the previous feed forever
// (`mergeConfig` preserves fields a patch does not mention). An empty value means
// "use the default", which for the base URL means "clear it" — the default feed is
// addressed by the repository alone.
//
// With nothing explicit, the stored override (or the default) is used and the config
// is left untouched, so a plain re-install keeps the current feed.
export function resolveReleaseFeed({ flags = {}, env = process.env, saved = {} } = {}) {
  const repoInput = flags['release-repo'] !== undefined ? flags['release-repo'] : env.TOKENBOARD_RELEASE_REPO
  const baseInput =
    flags['release-base-url'] !== undefined ? flags['release-base-url'] : env.TOKENBOARD_RELEASE_BASE_URL
  const explicitRepo = repoInput !== undefined
  const explicitBase = baseInput !== undefined
  const requestedRepo = feedValue(repoInput, '--release-repo')
  const requestedBase = feedValue(baseInput, '--release-base-url')
  // A base URL that cannot be parsed would not fail here but later, while the installer
  // builds a download URL from it -- after setup has already paired (spending the one-time
  // code) and written the server profile. Refuse it at the point of input, like a blank.
  if (requestedBase) releaseBaseUrl(requestedBase)

  const repo = explicitRepo ? requestedRepo || defaultReleaseRepo : saved.releaseRepo || defaultReleaseRepo
  const baseUrl = explicitBase ? requestedBase || undefined : saved.releaseBaseUrl || undefined

  const patch = {}
  const remove = []
  if (explicitRepo) {
    if (requestedRepo && requestedRepo !== defaultReleaseRepo) patch.releaseRepo = requestedRepo
    else remove.push('releaseRepo')
  }
  if (explicitBase) {
    if (requestedBase) patch.releaseBaseUrl = requestedBase
    else remove.push('releaseBaseUrl')
  }
  return { repo, baseUrl, patch, remove }
}

// A tag is never recorded — it pins one install — so the only decisions are "use this
// tag" and "use the latest release". An explicit empty value means latest; a bare flag
// or whitespace would silently mean the same thing, so those are usage errors.
export function resolveReleaseTag({ flags = {}, env = process.env } = {}) {
  const raw = flags['release-tag'] !== undefined ? flags['release-tag'] : env.TOKENBOARD_RELEASE_TAG
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') throw new Error('--release-tag requires a value')
  const tag = raw.trim()
  if (!tag && raw !== '') throw new Error('--release-tag value is blank')
  return tag || undefined
}

// A pre-flight for callers that must refuse bad feed input before doing anything with
// side effects (setup pairs a device — which consumes the pairing code — before the
// installer runs). It validates the spellings and the client they belong to, and returns
// nothing: the real resolution happens where the install is recorded.
export function assertReleaseInputs({ flags = {}, clientType, env = process.env } = {}) {
  if (clientType !== 'binary') {
    const present = ['release-repo', 'release-tag', 'release-base-url'].filter((name) => flags[name] !== undefined)
    if (present.length > 0) {
      throw new Error(
        `Release feed flags apply only to the binary client: ${present.map((name) => `--${name}`).join(', ')}. ` +
          'Pass --client binary to install the released client.'
      )
    }
    // A git install never resolves a feed, so release environment values — including
    // malformed ones — are not its business; flagging them here would break existing
    // git installs that merely carry such an environment.
    return
  }
  resolveReleaseFeed({ flags, env, saved: {} })
  resolveReleaseTag({ flags, env })
}

// Mirrors client-binary.mjs's set: that module applies the same loopback rule
// again at install time, and the dependency runs one way (release-feed imports
// client-binary), so the two lists are kept side by side rather than shared.
const loopbackReleaseHostnames = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function releaseBaseUrl(value) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    // The value is not echoed: it reaches stderr through callers that do not redact,
    // and a typo'd URL can carry userinfo in shapes the redactor's `scheme://` rule
    // misses (e.g. `https//user:secret@host`). The flag name is all the diagnostic needs.
    throw new Error('--release-base-url is not a valid URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    // No protocol in the message either: a value like `glpat-...:@host` parses that
    // token as its scheme, and this error reaches unredacted sinks.
    throw new Error('--release-base-url must use http or https')
  }
  // Refuse a remote plain-http feed here, before the pairing code is consumed:
  // setup's preflight reaches this function, while the install-time assert in
  // client-binary would only run after the code is spent. Loopback stays legal
  // (local mirrors and tests).
  if (parsed.protocol === 'http:' && !loopbackReleaseHostnames.has(parsed.hostname.toLowerCase())) {
    throw new Error('--release-base-url must use https; plain http is allowed only for a loopback host')
  }
  return value
}

// A bare `--release-repo` with no value parses as `true`. Treating that as "clear the
// feed" would let a typo reset a custom mirror silently, so it is a usage error. A
// whitespace-only value gets the same treatment: only the exact empty string (the
// inline `--name=` spelling) expresses "clear".
function feedValue(value, flagName) {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new Error(`${flagName} requires a value`)
  const trimmed = value.trim()
  if (!trimmed && value !== '') throw new Error(`${flagName} value is blank`)
  return trimmed
}
