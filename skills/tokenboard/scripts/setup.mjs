#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { hostname, platform } from 'node:os'
import {
  configDir,
  configPath,
  hasActiveServerProfile,
  parseArgs,
  readConfig,
  serverOriginFromEndpoint,
  withServerProfile,
  writeConfig
} from './config.mjs'
import { withCredentialsLock } from './credentials-lock.mjs'
import { existsSync } from 'node:fs'
import { readDeviceLink, writeDeviceLink } from './device-link.mjs'
import { assertReleaseInputs } from './release-feed.mjs'
import { errorMessage } from './error-message.mjs'
import { warnUnsupportedNodeVersion } from './node-version.mjs'
import { printHelpIfRequested } from './cli-help.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { dailyScheduleTimes, parseScheduleTimes } from './schedule.mjs'
import { ensureLauncher, launcherScriptPath } from './launcher.mjs'
import {
  buildInitialSyncArgs,
  buildInstallCollectorArgs,
  buildWarmHookCursorArgs,
  createPairingCodeFromDeviceLink,
  pinnedSetupSource,
  readSetupBaseUrl,
  resolveSetupClientType,
  resolveSetupGatewayRouting,
  resolveSetupInstallOptions,
  shouldUseDeviceLink,
  shouldWarmHookCursorsBeforeInstall
} from './setup-options.mjs'
import { describeGitClientSource, tsCollectorRetiredError } from './ts-retirement.mjs'

const usage =
  'Usage: setup.mjs [--pairing-code CODE] [--base-url URL] [--timezone TZ] [--device-name NAME] [--use-device-link] [--skip-collector] [--skip-schedule] [--skip-initial-sync] [--skip-hook] [--schedule-times HH:MM,...] [--client binary] [--repo-url URL] [--repo-ref REF] [--release-repo OWNER/REPO] [--release-tag TAG] [--release-base-url URL] [--gateway-routing on|off]'

if (printHelpIfRequested(process.argv.slice(2), usage)) {
  process.exit(0)
}

// An unsupported Node is a warning, not a refusal: installs pinned to an older
// release keep working, and the warning carries the security rationale.
warnUnsupportedNodeVersion(process.versions.node)

const flags = parseArgs(process.argv.slice(2))
let pairingCode = flags['pairing-code'] || process.env.TOKENBOARD_PAIRING_CODE
let baseUrl
try {
  baseUrl = readSetupBaseUrl({ flags })
} catch (error) {
  console.error(errorMessage(error))
  process.exit(1)
}
const timezone = flags.timezone || process.env.TOKENBOARD_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone
const deviceName = flags['device-name'] || `${hostname()} ${platform()}`

if (!baseUrl) {
  console.error('Missing --base-url or TOKENBOARD_BASE_URL')
  process.exit(1)
}
const currentConfig = configObject(existsSync(configPath()) ? readConfig() : {})
const serverOrigin = serverOriginFromEndpoint(baseUrl)
if (!serverOrigin) {
  console.error('Setup base URL did not include a valid endpoint.')
  process.exit(1)
}
const savedProfile = reusableServerProfile(currentConfig, serverOrigin)
const useDeviceLink = shouldUseDeviceLink(flags)
// Refuse bad feed input before pairing or any profile write: pairing consumes the
// pairing code, so failing afterwards would strand the retry on an already-used code.
// The client type has to be the one this run will install with — the *target* server's
// saved profile (or the flag/env override) — not the active profile's: with several
// servers configured, the active one can be a different client than the one being set
// up. The raw profile is used, not the reusable one: an incomplete profile (endpoint but
// no token, i.e. a device that needs re-pairing) still decides the client the paired
// install will run with. The same preflight turns a git-mode resolution into the
// retirement error (issue #59) — also before the code is spent.
try {
  const targetProfileObject = savedTargetProfile(currentConfig, serverOrigin)
  const setupClientType = resolveSetupClientType({ flags, env: process.env, profile: targetProfileObject })
  assertReleaseInputs({ flags, clientType: setupClientType, env: process.env })
  // The stage-2 switch is validated here too: the profile write that would
  // otherwise catch it runs after the pair request, and a refusal there burns
  // a one-shot pairing code and loses the upload token the response carried.
  resolveSetupGatewayRouting({ flags, env: process.env, profile: targetProfileObject })
  if (setupClientType === 'git') {
    throw tsCollectorRetiredError({
      surface: 'setup',
      detail: describeGitClientSource({
        flags,
        env: process.env,
        config: targetProfileObject,
        pinned: pinnedSetupSource({ flags, env: process.env, profile: targetProfileObject })
      })
    })
  }
} catch (error) {
  console.error(errorMessage(error))
  process.exit(1)
}
// Test-only guard. setup has no dry run, and its CLI tests assert on refusals -- which,
// if the refusal regressed, would fall through to the real install phases and rewrite
// the host's LaunchAgent, systemd units or hooks with a temp config directory. Under
// NODE_TEST_CONTEXT (set by node --test for every test file) setup therefore refuses to
// run an install phase at all; the tests that must reach one opt in with
// TOKENBOARD_SETUP_TEST_INSTALL. A --test subprocess is recognized here by the env
// variable alone because it cannot inherit the parent's skip flags.
if (
  process.env.NODE_TEST_CONTEXT !== undefined &&
  process.env.TOKENBOARD_SETUP_TEST_INSTALL === undefined &&
  !(flags['skip-collector'] && flags['skip-schedule'] && flags['skip-initial-sync'] && flags['skip-hook'])
) {
  console.error('setup: refusing to run under a test runner; see TOKENBOARD_SETUP_TEST_INSTALL')
  process.exit(1)
}
let activeProfile
// Resolved by whichever branch runs below and reused for the install step.
// Deliberately kept out of the profile write: `clientType` names a client that
// does not exist yet at that point. Writing it first meant a failed install
// (`setup.mjs --client binary` on an offline machine) left the config
// promising a binary that was never installed, and every later sync refused to
// run until the user hand-edited the config back. `install-collector.mjs`
// records the type itself once the install has actually succeeded.
let resolvedInstallOptions

if (!pairingCode && !useDeviceLink && savedProfile) {
  withSetupCredentialsLock(() => {
    const latestConfig = existsSync(configPath()) ? readConfig() : {}
    const latestProfile = reusableServerProfile(latestConfig, serverOrigin)
    if (!latestProfile) throw new Error('TokenBoard server profile changed during setup')
    const installOptions = resolveSetupInstallOptions({
      flags,
      profile: latestProfile,
      defaultScheduleTimes: dailyScheduleTimes
    })
    resolvedInstallOptions = installOptions
    const profileScheduleTimes = parseScheduleTimes(installOptions.scheduleTimesInput)
    const nextConfig = withServerProfile(latestConfig, serverOrigin, {
      ...latestProfile,
      repoUrl: installOptions.repoUrl,
      repoRef: installOptions.repoRef,
      scheduleTimes: profileScheduleTimes,
      ...(installOptions.codexSymlinkRoots === undefined
        ? {}
        : {
            codexSymlinkRoots: installOptions.codexSymlinkRoots
          }),
      ...(installOptions.gatewayRouting === undefined
        ? {}
        : {
            gatewayRouting: installOptions.gatewayRouting
          })
    })
    writeConfig(nextConfig)
    activeProfile = nextConfig.servers[serverOrigin]
  })
  console.log('TokenBoard server profile activated.')
} else {
  if (!pairingCode && useDeviceLink) {
    try {
      pairingCode = await createPairingCodeFromDeviceLink({
        baseUrl,
        readDeviceLink,
        writeDeviceLink
      })
    } catch (error) {
      console.error(errorMessage(error))
      process.exit(1)
    }
  }
  if (!pairingCode) {
    console.error('Missing --pairing-code')
    process.exit(1)
  }

  const response = await fetch(`${baseUrl}/api/v1/device/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // The body carries the pairing code and the install claim; following a
    // redirect would hand them to whatever host the answer names.
    redirect: 'manual',
    // Same bound as the other network paths (client-binary, model pricing): a
    // half-open connection must not park interactive setup on undici's 300s
    // default, and a timeout is a distinct, reportable failure.
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      pairingCode,
      deviceName,
      platform: platform(),
      timezone
    })
  })

  if (!response.ok) {
    // The server is the operator's own base URL, but its error body can echo the pairing code
    // it was sent; redact it before it reaches the terminal scrollback.
    console.error(`Pairing failed with status ${response.status}: ${redactUrlCredentials(await response.text())}`)
    process.exit(1)
  }

  const paired = await response.json()
  const pairedServerOrigin = serverOriginFromEndpoint(paired.endpoint || baseUrl)
  if (!pairedServerOrigin) {
    console.error('Pairing response did not include a valid endpoint.')
    process.exit(1)
  }
  withSetupCredentialsLock(() => {
    const latestConfig = configObject(existsSync(configPath()) ? readConfig() : {})
    // The preflight judges the origin this request targets; the pairing
    // response can name a different origin whose recorded profile is a
    // retired checkout (a custom-domain redirect). Judge that origin with the
    // same projection the profile write uses (savedTargetProfile), so a
    // legacy root pointing at the paired origin cannot slip past either.
    // The code is already spent, but the failure must carry the migration
    // steps instead of surfacing later in install/sync.
    const existingProfile = savedTargetProfile(latestConfig, pairedServerOrigin)
    if (resolveSetupClientType({ flags, env: process.env, profile: existingProfile }) === 'git') {
      throw tsCollectorRetiredError({
        surface: 'setup',
        detail: describeGitClientSource({ flags, env: process.env, config: existingProfile })
      })
    }
    const installOptions = resolveSetupInstallOptions({
      flags,
      profile: existingProfile,
      defaultScheduleTimes: dailyScheduleTimes
    })
    resolvedInstallOptions = installOptions
    const pairedScheduleTimes = parseScheduleTimes(installOptions.scheduleTimesInput)
    const nextConfig = withServerProfile(latestConfig, pairedServerOrigin, {
      endpoint: paired.endpoint,
      uploadToken: paired.uploadToken,
      deviceId: paired.deviceId,
      installationId: paired.installationId,
      ...(paired.installClaim ? { installClaim: paired.installClaim } : {}),
      timezone: paired.timezone,
      source: 'all',
      repoUrl: installOptions.repoUrl,
      repoRef: installOptions.repoRef,
      scheduleTimes: pairedScheduleTimes,
      ...(installOptions.codexSymlinkRoots === undefined
        ? {}
        : {
            codexSymlinkRoots: installOptions.codexSymlinkRoots
          }),
      ...(installOptions.gatewayRouting === undefined
        ? {}
        : {
            gatewayRouting: installOptions.gatewayRouting
          }),
      createdAt: new Date().toISOString()
    })
    writeConfig(nextConfig)
    activeProfile = nextConfig.servers[pairedServerOrigin]
    if (paired.installClaim) {
      writeDeviceLink(
        {
          serverOrigin: pairedServerOrigin,
          deviceId: paired.deviceId,
          installationId: paired.installationId,
          installClaim: paired.installClaim
        },
        { lockHeld: true }
      )
    }
  })
  console.log('TokenBoard config written.')
}

// Reuse the options resolved before the profile write: the saved profile no
// longer carries `clientType` (the installer records it), so re-resolving from
// `activeProfile` would re-derive the default client instead of the one this
// run resolved, and could install a different client than the profile was
// written for.
const installOptions =
  resolvedInstallOptions ||
  resolveSetupInstallOptions({
    flags,
    profile: activeProfile,
    defaultScheduleTimes: dailyScheduleTimes
  })
const scheduleTimes = parseScheduleTimes(installOptions.scheduleTimesInput)
const installFlags = {
  ...flags,
  ...(installOptions.repoUrl ? { 'repo-url': installOptions.repoUrl } : {}),
  ...(installOptions.repoRef ? { 'repo-ref': installOptions.repoRef } : {})
}

// configObject treats a config (or one profile) that is not a plain object —
// a literal null document, a hand-edited scalar — as absent, so the setup
// paths fail with one-line errors instead of TypeErrors after pairing.
function configObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

// savedTargetProfile resolves the profile this run will install for. A
// server-shaped config answers from its servers map. A legacy root-only config
// (endpoint and credentials at the root, no servers map) is projected onto its
// own origin by the profile write (serverProfilesWithLegacyRoot in config.mjs),
// so the preflight must judge that same projection — otherwise a root-level
// clientType: "git" or a pinned source stays invisible here and setup pairs
// before the retirement gate can fire.
function savedTargetProfile(config, serverOrigin) {
  const saved = config?.servers?.[serverOrigin]
  const savedObject = saved && typeof saved === 'object' ? saved : {}
  if (hasActiveServerProfile(config) || !config?.endpoint) return savedObject
  let legacyOrigin
  try {
    legacyOrigin = serverOriginFromEndpoint(config.endpoint)
  } catch {
    // The profile write parses this same endpoint, so a malformed value would
    // throw after the pairing code is spent. Refuse before pairing instead;
    // the value is not echoed (an endpoint can carry userinfo).
    throw new Error('TokenBoard config endpoint is not a valid URL; fix or remove the config, then retry.')
  }
  if (legacyOrigin !== serverOrigin) return savedObject
  // serverProfilesWithLegacyRoot composes {...root, ...servers[origin]}, and
  // the profile write builds on that composition; the preflight judges the
  // same object, so a root-level clientType or pin is never shadowed by a
  // saved profile that merely lacks the field.
  return { ...config, ...savedObject }
}

function reusableServerProfile(config, serverOrigin) {
  const profile = config?.servers?.[serverOrigin]
  if (!profile || typeof profile !== 'object') return null
  if (typeof profile.endpoint !== 'string' || !profile.endpoint.trim()) return null
  if (typeof profile.uploadToken !== 'string' || !profile.uploadToken.trim()) return null
  return profile
}

function withSetupCredentialsLock(callback) {
  try {
    return withCredentialsLock(configDir(), callback)
  } catch (error) {
    console.error(errorMessage(error))
    process.exit(1)
  }
}

function scriptPath(name) {
  return fileURLToPath(new URL(name, import.meta.url))
}

// Where the vendored launcher modules are copied from: this skill's scripts
// directory, the directory this file lives in.
function scriptDir() {
  return fileURLToPath(new URL('.', import.meta.url))
}

if (!flags['skip-collector']) {
  const installCollector = spawnSync(
    process.execPath,
    buildInstallCollectorArgs({
      flags: installFlags,
      clientType: installOptions.clientType,
      installCollectorScript: scriptPath('./install-collector.mjs')
    }),
    {
      stdio: 'inherit'
    }
  )
  if (installCollector.status !== 0) process.exit(installCollector.status ?? 1)
}

if (!flags['skip-schedule']) {
  // The scheduler must invoke the stable launcher, not this skill tree's sync.mjs:
  // a tick landing mid-upgrade would otherwise fail on a directory that is being
  // swapped. ensureLauncher is idempotent and runs before install-schedule so the
  // launcher file exists when the scheduler starts calling it.
  const resolvedConfigDir = configDir()
  ensureLauncher({ configDir: resolvedConfigDir, sourceDir: scriptDir() })
  const schedule = spawnSync(
    process.execPath,
    [
      scriptPath('./install-schedule.mjs'),
      '--schedule-times',
      scheduleTimes.join(','),
      '--launcher-path',
      launcherScriptPath(resolvedConfigDir)
    ],
    {
      stdio: 'inherit'
    }
  )
  if (schedule.status !== 0) process.exit(schedule.status ?? 1)
}

if (!flags['skip-initial-sync']) {
  const sync = spawnSync(process.execPath, [scriptPath('./sync.mjs'), ...buildInitialSyncArgs({ flags })], {
    stdio: 'inherit'
  })
  if (sync.status !== 0) process.exit(sync.status ?? 1)
}

if (shouldWarmHookCursorsBeforeInstall(flags)) {
  const warm = spawnSync(process.execPath, [scriptPath('./sync.mjs'), ...buildWarmHookCursorArgs()], {
    stdio: 'inherit'
  })
  if (warm.status !== 0) process.exit(warm.status ?? 1)
}

if (!flags['skip-hook']) {
  const hook = spawnSync(process.execPath, [scriptPath('./install-hook.mjs')], {
    stdio: 'inherit'
  })
  if (hook.status !== 0) process.exit(hook.status ?? 1)
}
