import { normalizeGatewayRouting, perSourceConsensusClient } from './config.mjs'
import { defaultRepoUrl } from './upgrade.mjs'

// A ref that names a default branch is not a source pin. The deployed install
// page ships TOKENBOARD_COLLECTOR_REF=master, so every official install prompt
// carries `--repo-ref master`; treating that as an explicit choice would force
// those installs onto the git client and keep the binary migration off for
// good.
const defaultBranchRefs = new Set(['master', 'main'])

export function isDefaultBranchRef(repoRef) {
  return typeof repoRef === 'string' && defaultBranchRefs.has(repoRef)
}

// A repo mirror that differs from the project default, or a pinned ref, is an
// explicit source choice wherever it comes from (recorded config, this run's
// flags, or the environment). The GA binary default would silently drop it, so
// the client-type resolvers keep the checkout path for it.
//
// The comparison ignores a trailing `.git` and trailing slash: the deployed
// config sometimes spells the default repository without `.git`, and that
// spelling names the same repository, not a fork.
function normalizeRepoUrl(url) {
  return typeof url === 'string' ? url.replace(/\/+$/, '').replace(/\.git$/, '') : url
}

export function hasPinnedSource({ repoUrl, repoRef } = {}, defaultRepoUrl) {
  const pinnedRef = Boolean(repoRef) && !isDefaultBranchRef(repoRef)
  const repo = normalizeRepoUrl(repoUrl)
  return (typeof repo === 'string' && repo !== '' && repo !== normalizeRepoUrl(defaultRepoUrl)) || pinnedRef
}

// resolveSetupClientType resolves the client setup asks install-collector to
// install. A fork mirror (repoUrl) or pinned ref (repoRef) is an explicit
// source choice wherever it comes from — the recorded profile, this run's
// flags, or the environment — and the GA binary default would silently drop
// it, so those keep the checkout path exactly like a uniform checkout
// perSource map. Invalid values are refused here, before setup consumes the
// pairing code: this replaced readClientType, whose validation used to be the
// pre-pairing gate.
export function resolveSetupClientType({ flags = {}, env = process.env, profile = {} } = {}) {
  const pinnedSource = pinnedSetupSource({ flags, env, profile })
  const resolved =
    flags.client ||
    env.TOKENBOARD_CLIENT ||
    profile.clientType ||
    (pinnedSource ? 'git' : perSourceConsensusClient(profile)) ||
    'binary'
  if (resolved !== 'git' && resolved !== 'binary') {
    throw new Error(`Unsupported client type: ${resolved}. Expected git or binary.`)
  }
  return resolved
}

// pinnedSetupSource reports whether this run's source choices name a checkout
// install (a non-default repoUrl or a pinned ref), the same fact
// resolveSetupClientType weighs after the explicit client overrides. The
// retirement message uses it to tell a pinned fork/mirror apart from the other
// shapes that resolve to git.
export function pinnedSetupSource({ flags = {}, env = process.env, profile = {} } = {}) {
  return (
    hasPinnedSource({ repoUrl: flags['repo-url'], repoRef: flags['repo-ref'] }, defaultRepoUrl) ||
    hasPinnedSource({ repoUrl: env.TOKENBOARD_REPO_URL, repoRef: env.TOKENBOARD_REPO_REF }, defaultRepoUrl) ||
    hasPinnedSource(profile, defaultRepoUrl)
  )
}

export function buildInitialSyncArgs({ flags = {} } = {}) {
  const requestedSince = typeof flags.since === 'string' && flags.since.trim() === 'all' ? 'all' : flags.since
  // The install that just ran is this machine's upgrade: re-running it here
  // would immediately re-fetch the release (binary) or re-pull the checkout
  // (git), and a --repo-ref install would log a spurious "Refusing automatic
  // upgrade". Hook cursor warming already skips for the same reason.
  return ['--mode', 'sync', '--source', 'all', '--since', requestedSince || 'all', '--skip-upgrade']
}

export function shouldWarmHookCursorsBeforeInstall(flags = {}) {
  if (flags['skip-hook']) return false
  if (flags['skip-initial-sync']) return true
  return flags.since !== undefined && !(typeof flags.since === 'string' && flags.since.trim() === 'all')
}

export function buildWarmHookCursorArgs() {
  return ['--mode', 'warm-hooks', '--source', 'all', '--skip-upgrade']
}

export function readSetupBaseUrl({ flags = {}, env = process.env } = {}) {
  const value = flags['base-url'] || env.TOKENBOARD_BASE_URL
  const baseUrl = value ? String(value).replace(/\/$/, '') : null
  if (baseUrl) assertSecureSetupBaseUrl(baseUrl)
  return baseUrl
}

// The pairing code and the returned upload token cross the network on this URL
// in the clear over plain HTTP, so the setup boundary matches the upload
// endpoint's rule (`clients/go/internal/cli/endpoint.go`): https anywhere, http
// only for a loopback host. There is no mirror or LAN exception — the pairing
// code is a credential, and a typo'd `http://` is exactly the mistake that
// hands it to the network.
const loopbackSetupHostnames = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

export function assertSecureSetupBaseUrl(baseUrl) {
  let parsed
  try {
    parsed = new URL(baseUrl)
  } catch {
    // The value is not echoed: it can carry userinfo, and this message reaches the
    // terminal and logs unredacted (same rule as release-feed's base URL error).
    throw new Error('TokenBoard base URL is not a valid URL')
  }
  if (parsed.protocol === 'https:') return baseUrl
  if (parsed.protocol === 'http:' && loopbackSetupHostnames.has(parsed.hostname)) return baseUrl
  throw new Error(
    `TokenBoard base URL must use https (the pairing code and upload token travel over it); http is allowed only for a loopback host, not ${parsed.origin}`
  )
}

export function resolveSetupInstallOptions({
  flags = {},
  env = process.env,
  profile = {},
  defaultScheduleTimes = []
} = {}) {
  const scheduleTimes =
    flags['schedule-times'] || env.TOKENBOARD_SCHEDULE_TIMES || profile.scheduleTimes || defaultScheduleTimes
  const codexSymlinkRoots = readCodexSymlinkRoots({ flags, env, profile })
  const gatewayRouting = resolveSetupGatewayRouting({ flags, env, profile })
  return {
    repoUrl: flags['repo-url'] || env.TOKENBOARD_REPO_URL || profile.repoUrl,
    repoRef: flags['repo-ref'] || env.TOKENBOARD_REPO_REF || profile.repoRef,
    // A bare re-run forwards this client to install-collector explicitly, so it
    // outranks the installer's guard; the default therefore has to respect a
    // uniform perSource map and pinned sources itself, or the documented
    // recovery ("run setup.mjs again") would flip a staged-checkout install to
    // the binary and break its all-source runs.
    clientType: resolveSetupClientType({ flags, env, profile }),
    scheduleTimesInput: Array.isArray(scheduleTimes) ? scheduleTimes.join(',') : scheduleTimes,
    ...(codexSymlinkRoots === undefined ? {} : { codexSymlinkRoots }),
    ...(gatewayRouting === undefined ? {} : { gatewayRouting })
  }
}

// resolveSetupGatewayRouting resolves the stage-2 switch setup records: the flag
// outranks the environment, the environment outranks the recorded profile (so a
// one-off `TOKENBOARD_ROUTING=off setup.mjs` can turn it off without editing the
// file), and nothing set leaves the key absent. The value is validated here, before
// pairing is consumed, for the same reason the client type is: a typo that reached
// the profile would otherwise be refused later, by every single sync round.
export function resolveSetupGatewayRouting({ flags = {}, env = process.env, profile = {} } = {}) {
  if (Object.prototype.hasOwnProperty.call(flags, 'gateway-routing')) {
    return normalizeGatewayRouting(flags['gateway-routing'], '--gateway-routing')
  }
  // An empty or blank TOKENBOARD_ROUTING means "unset", the same convention the config
  // value uses: a leftover export must not silently outrank the recorded profile. An
  // invalid non-blank value still throws.
  if (
    Object.prototype.hasOwnProperty.call(env, 'TOKENBOARD_ROUTING') &&
    String(env.TOKENBOARD_ROUTING ?? '').trim() !== ''
  ) {
    return normalizeGatewayRouting(env.TOKENBOARD_ROUTING, 'TOKENBOARD_ROUTING')
  }
  return normalizeGatewayRouting(profile.gatewayRouting, 'profile gatewayRouting')
}

function readCodexSymlinkRoots({ flags, env, profile }) {
  const hasFlag = Object.prototype.hasOwnProperty.call(flags, 'codex-symlink-roots-json')
  const hasEnv = Object.prototype.hasOwnProperty.call(env, 'TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON')
  const source = hasFlag
    ? '--codex-symlink-roots-json'
    : hasEnv
      ? 'TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON'
      : 'profile codexSymlinkRoots'
  const value = hasFlag
    ? flags['codex-symlink-roots-json']
    : hasEnv
      ? env.TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON
      : profile.codexSymlinkRoots
  if (value === undefined) return undefined
  if (Array.isArray(value)) {
    if (value.length === 0 || !value.every((item) => typeof item === 'string' && item.trim())) {
      throw new Error(`Invalid ${source}: expected a non-empty list of paths`)
    }
    return [...new Set(value.map((item) => item.trim()))]
  }
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${source}: expected a JSON array of paths`)
  }
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch (error) {
    throw new Error(`Invalid ${source}: expected a JSON array of paths`, { cause: error })
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((item) => typeof item === 'string' && item.trim())
  ) {
    throw new Error(`Invalid ${source}: expected a non-empty JSON array of paths`)
  }
  return [...new Set(parsed.map((item) => item.trim()))]
}

export function buildInstallCollectorArgs({
  flags = {},
  clientType,
  installCollectorScript = './install-collector.mjs'
} = {}) {
  const args = [installCollectorScript]
  if (flags['repo-url']) {
    args.push('--repo-url', flags['repo-url'])
  }
  if (flags['repo-ref']) {
    args.push('--repo-ref', flags['repo-ref'])
  }
  if (typeof clientType === 'string' && clientType.trim()) {
    args.push('--client', clientType)
  }
  // Without these a `setup --release-repo` install silently used the default
  // feed: the flag never reached the installer, so neither the download nor
  // the recorded release source could honour it. A present-but-empty value is
  // forwarded inline (`--name=`) instead of dropped: an empty release source is
  // how the installer is told to clear a stored override, and dropping it would
  // silently keep the previous mirror. A bare flag is forwarded as-is so the
  // installer rejects it as a usage error rather than setup reading it as
  // "not supplied".
  for (const name of ['release-repo', 'release-tag', 'release-base-url']) {
    const value = flags[name]
    if (value === undefined) continue
    if (typeof value !== 'string') {
      // A bare flag parses as `true`; forwarding it as-is makes the installer
      // reject it as a usage error instead of setup silently dropping the typo.
      args.push(`--${name}`)
      continue
    }
    // The inline empty form is meaningful for the feed flags: it clears a
    // recorded repository or base URL. Forward it as presence — a bare
    // `--name ''` pair would parse as a missing value instead.
    args.push(value === '' ? `--${name}=` : `--${name}`, ...(value === '' ? [] : [value]))
  }
  return args
}

export function shouldUseDeviceLink(flags = {}, env = process.env) {
  const explicit = flags['use-device-link']
  if (explicit === false || explicit === 'false' || explicit === '0') {
    return false
  }
  if (explicit) {
    return true
  }
  return env.TOKENBOARD_USE_DEVICE_LINK === '1'
}

export async function createPairingCodeFromDeviceLink({
  baseUrl,
  readDeviceLink,
  writeDeviceLink,
  fetcher = fetch
} = {}) {
  if (!baseUrl) {
    throw new Error('Missing --base-url or TOKENBOARD_BASE_URL')
  }
  const baseOrigin = serverOriginFromUrl(baseUrl)
  if (!baseOrigin) {
    throw new Error('TokenBoard device link belongs to a different server')
  }
  const deviceLink = readDeviceLink({ serverOrigin: baseOrigin })
  if (!deviceLink) {
    throw new Error('TokenBoard device link not found')
  }
  if (deviceLink.serverOrigin !== baseOrigin) {
    throw new Error('TokenBoard device link belongs to a different server')
  }
  const response = await fetcher(`${baseOrigin}/api/v1/device/reconnect-pairing-codes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // Same 15s bound as setup's /device/pair call: a half-open connection is a
    // reportable timeout, not an unbounded wait on undici's 300s default.
    signal: AbortSignal.timeout(15000),
    // The body carries the install claim, a credential. Following a redirect
    // would hand it to whatever host the answer names; the upload and release
    // paths follow redirects by hand for the same reason.
    redirect: 'manual',
    body: JSON.stringify({
      deviceId: deviceLink.deviceId,
      installationId: deviceLink.installationId,
      installClaim: deviceLink.installClaim
    })
  })
  if (!response.ok) {
    throw new Error(`Device-link reconnect failed with status ${response.status}`)
  }
  const result = await response.json()
  if (result && typeof result.installClaim === 'string' && result.installClaim.trim() !== '') {
    if (typeof writeDeviceLink !== 'function') {
      throw new Error('Failed to refresh TokenBoard device link after reconnect')
    }
    try {
      // The link above was read before the (up to 15s) network call, so only
      // the installClaim this response actually rotates gets written; a
      // rotate-token that completed during the window keeps its newer
      // deviceId/installationId on disk (`writeDeviceLink` re-reads inside
      // the lock and merges). Without this the stale snapshot would overwrite
      // the rotated pair with pre-network values.
      await writeDeviceLink(
        {
          serverOrigin: baseOrigin,
          deviceId: deviceLink.deviceId,
          installationId: deviceLink.installationId,
          installClaim: result.installClaim
        },
        { updateOnly: ['installClaim'] }
      )
    } catch {
      throw new Error('Failed to refresh TokenBoard device link after reconnect')
    }
  }
  if (!result || typeof result.pairingCode !== 'string' || result.pairingCode.trim() === '') {
    throw new Error('Device-link reconnect response did not include a pairing code')
  }
  return result.pairingCode
}

function serverOriginFromUrl(value) {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}
