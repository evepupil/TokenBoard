import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, normalize, parse, sep } from 'node:path'
import { assertCredentialsLockOwnership, withCredentialsLock } from './credentials-lock.mjs'
import { renameWithRetry } from './rename-with-retry.mjs'
import { usageSources } from './usage-sources.mjs'

export function configDir() {
  return process.env.TOKENBOARD_CONFIG_DIR || join(homedir(), '.tokenboard')
}

// Only touches a directory, and only when its mode is not already private, so a directory the
// user owns and has already locked down is left exactly as-is.
function chmodConfigDirPrivate(dir) {
  // Windows has no POSIX permission bits: Go synthesizes them (every non-readonly entry reads as
  // 0666, see Go's os/types_windows.go), so testing `mode & 0o077` would call every directory
  // world-accessible and chmod here is a no-op anyway. Access is governed by the ACLs the state
  // directory inherits from the user profile, which is private by default. Mirrors Go's
  // internal/state/perm_windows.go.
  if (process.platform === 'win32') return
  try {
    const stats = statSync(dir)
    if (!stats.isDirectory()) return
    if ((stats.mode & 0o077) !== 0) chmodSync(dir, 0o700)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

// resolveStateDir mirrors Go's state.ResolveDir (TOKENBOARD_STATE_DIR, then
// TOKENBOARD_CONFIG_DIR, then ~/.tokenboard) including its trim: the skill and the Go
// client must resolve the same directory, or each side holds its own lock and the
// upgrade/recovery locks stop excluding each other.
export function resolveStateDir(env = process.env) {
  const stateDir = String(env.TOKENBOARD_STATE_DIR ?? '').trim()
  if (stateDir) return cleanStateDirPath(stateDir)
  const configDir = String(env.TOKENBOARD_CONFIG_DIR ?? '').trim()
  if (configDir) return cleanStateDirPath(configDir)
  return join(homedir(), '.tokenboard')
}

// Normalizes a state directory the way Go's `filepath.Clean` does, because both clients must
// inspect and write the same directory: `lstat("link/")` follows the final symlink and reports
// its target, so a trailing separator lets a symlinked state directory slip past the check that
// exists to refuse it; `link/.` survives a check that only trims separators. Collapsing `.`
// segments and trailing separators (while preserving the filesystem root) closes both. Only the
// platform's own separator is a separator — on POSIX a trailing backslash is a legal filename
// character, and trimming it would lstat a different path than Go's Clean would. A
// drive-relative value (`C:`) is outside the supported contract: filepath.Clean turns it into
// `C:.`, and Go's Join cleans after concatenation while join() here cleans the directory before
// it, so that value names different directories on the two clients. Every usable state dir is
// absolute, where both orders agree.
export function cleanStateDirPath(value) {
  if (typeof value !== 'string' || value.length === 0) return value
  const normalized = normalize(value)
  const root = parse(normalized).root
  let end = normalized.length
  while (end > root.length && isPathSeparator(normalized[end - 1])) end -= 1
  return normalized.slice(0, end)
}

function isPathSeparator(character) {
  return character === '/' || (sep === '\\' && character === '\\')
}

export function configPath() {
  return join(configDir(), 'config.json')
}

export function collectorDir() {
  return process.env.TOKENBOARD_COLLECTOR_DIR || join(configDir(), 'TokenBoard')
}

// Which collector implementation this machine runs: the released Go binary
// (the default since the client went GA) or the legacy git checkout. Existing
// installs carry a recorded clientType; a recorded 'git' is an explicit legacy
// value, not a missing one. The git client was retired in v0.6.0 (issue #59):
// the entry points refuse it (ts-retirement.mjs), so this resolver keeps
// answering 'git' only so the refusal can name the shape and the migration.
//
// machineDefault overrides only the wiring default, never an explicit flag,
// env or recorded value: sync passes 'git' for a legacy checkout install so the
// checkout it already has outranks the GA binary default it never installed.
export function readClientType({ flags = {}, env = process.env, config = {}, machineDefault } = {}) {
  const value = flags.client || env.TOKENBOARD_CLIENT || config.clientType || machineDefault || 'binary'
  if (value === 'git' || value === 'binary') {
    return value
  }
  throw new Error(`Unsupported client type: ${value}. Expected git or binary.`)
}

// The per-source rollout map from spec §7: {pi: 'go', codex: 'ts', ...}. A
// mapping is the operator's explicit choice for that source and outranks the
// machine-wide clientType, so a migration can move one source at a time
// instead of flipping the whole install.
//
// 'go' and 'binary' both mean the released Go binary; 'ts' and 'git' both mean
// the checkout. Keeping both spellings means the map can echo the language of
// whichever side it is describing.
const sourceClientAliases = new Map([
  ['go', 'binary'],
  ['binary', 'binary'],
  ['ts', 'git'],
  ['git', 'git']
])

export function readPerSource(config = {}) {
  const mapping = config.perSource
  if (mapping === undefined) return {}
  if (mapping === null || typeof mapping !== 'object' || Array.isArray(mapping)) {
    throw new Error('Invalid perSource: expected an object mapping source names to git or binary.')
  }
  const resolved = {}
  for (const [source, value] of Object.entries(mapping)) {
    // A misspelled source is not harmless: it never matches a real run, so the
    // operator believes the migration is staged while every run stays on the
    // machine-wide client. Refuse the name instead, the way the source list
    // itself is a closed set.
    if (!usageSources.includes(source)) {
      throw new Error(`Invalid perSource entry for ${source}: unknown usage source.`)
    }
    if (typeof value !== 'string') {
      throw new Error(`Invalid perSource entry for ${source}: expected git, ts, go or binary.`)
    }
    const client = sourceClientAliases.get(value)
    if (!client) {
      throw new Error(`Invalid perSource entry for ${source}: ${value}. Expected git, ts, go or binary.`)
    }
    resolved[source] = client
  }
  return resolved
}

// perSourceConsensusClient returns the client a uniform perSource map implies,
// or null when the map is empty or mixed. Callers use it before defaulting:
// an install staged on one client must not be silently flipped by a re-run
// that records the machine-wide default, because an `all` run requires the
// map to agree with clientType (a mismatch fails every collection). A mixed
// map cannot run `all` under either client by design, so it gives no signal
// and the caller's default stands.
export function perSourceConsensusClient(config = {}) {
  const perSource = readPerSource(config)
  const clients = new Set(Object.values(perSource))
  if (clients.size !== 1) return null
  return clients.values().next().value
}

// resolveClientForSource picks the client for one invocation. A named source
// uses its perSource entry when it has one; 'all' is the case that cannot be
// split, so it requires every mapped source to agree with the machine-wide
// client and refuses a mixed map rather than silently running one client for
// everything.
export function resolveClientForSource({ flags = {}, env = process.env, config = {}, source, machineDefault }) {
  const defaultClient = readClientType({ flags, env, config, machineDefault })
  const perSource = readPerSource(config)
  const mapped = perSource[source]
  if (mapped !== undefined) {
    return mapped
  }
  if (source !== 'all') {
    return defaultClient
  }
  // An all-source run collects everything with one client. A map that names a
  // different client for any source cannot be honored, and picking either side
  // would silently collect the other's sources incorrectly.
  const conflicting = Object.entries(perSource).filter(([, client]) => client !== defaultClient)
  if (conflicting.length > 0) {
    const detail = conflicting.map(([name, client]) => `${name}=${client === 'binary' ? 'go' : 'ts'}`).join(', ')
    throw new Error(
      `perSource maps ${detail}, which differs from the machine clientType (${defaultClient === 'binary' ? 'go' : 'ts'}). ` +
        'An all-source run needs one client; sync each source separately or set perSource to a single client.'
    )
  }
  return defaultClient
}

export function readConfig() {
  return normalizeActiveServerConfig(readRawConfig())
}

function readRawConfig() {
  const file = configPath()
  // Read first and classify the failure: `existsSync` answers false for a file whose
  // parent directory is unreadable (`EACCES`) or not a directory (`ENOTDIR`), which would
  // report a permission problem as "config missing" and let callers fall back to defaults
  // on top of a config they simply could not see.
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const missing = new Error(`TokenBoard config not found: ${file}`)
      missing.code = 'ENOENT'
      throw missing
    }
    throw error
  }
  const raw = stripUtf8Bom(text)
  try {
    return JSON.parse(raw)
  } catch (error) {
    // `JSON.parse` embeds the offending source text in its message, and Node prints that
    // message (and, for a syntax error, the source line itself) when it reaches an
    // uncaught handler. The config file holds the upload token, so a truncated or
    // hand-edited file would put the token on stderr — exactly what SKILL.md forbids.
    // Re-throwing without the parse detail keeps the diagnosis useful and the secret out.
    throw new Error(
      `TokenBoard config is not valid JSON: ${file}. Fix or remove it, then retry. (${jsonErrorLocation(error)})`
    )
  }
}

// Only the position is carried over: `SyntaxError.message` also contains a snippet of the
// offending text, which is the part that can hold a secret.
export function jsonErrorLocation(error) {
  if (!(error instanceof SyntaxError)) return 'unparseable'
  const match = /position (\d+)/.exec(error.message)
  return match ? `parse error at position ${match[1]}` : 'parse error'
}

export function writeConfig(config, options = {}) {
  // 0700 up front rather than waiting for the first sync to tighten it: the directory holds the
  // upload token in `config.json`, and between `setup` and the first sync it would otherwise sit
  // at the umask default. `recursive: true` does not change an existing directory's mode, so a
  // directory the user created themselves (or one that has since been loosened) is tightened here
  // as well — same guarantee `sync.mjs`'s `ensurePrivateStateDir` gives it on every run.
  const dir = configDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodConfigDirPrivate(dir)
  const file = configPath()
  const tempFile = `${file}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
  const rename = options.rename || renameSync
  try {
    writeFileSync(tempFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
    assertCredentialsLockOwnership(configDir())
    // A scanner or backup tool briefly holding the temp file answers the
    // rename with EPERM/EBUSY. One bare try loses a just-earned upload token
    // (shown once, pairing code burned) and forces the whole pair again, so
    // the rename goes through the bounded retry shared with the device-link
    // store (`rename-with-retry.mjs`, same delays as the binary-swap path in
    // `client-binary.mjs`). Non-busy errors still propagate; a rename that
    // never clears fails loudly with the temp file cleaned up, never falling
    // back to a direct write.
    renameWithRetry(tempFile, file, rename)
  } catch (error) {
    rmSync(tempFile, { force: true })
    throw error
  }
}

export function stripUtf8Bom(value) {
  if (value.charCodeAt(0) === 0xfeff) {
    return value.slice(1)
  }
  return value
}

export function mergeConfig(patch, options = {}) {
  const removals = configRemovals(options.remove)
  const transform = (current) => removeConfigFields(mergeConfigPatch(current, patch), removals)
  if (options.lockHeld) {
    const current = existsSync(configPath()) ? readRawConfig() : {}
    const next = transform(current)
    writeConfig(next)
    return next
  }
  return updateConfig(transform)
}

// `mergeConfig` is additive by design: a field a patch does not mention keeps its stored
// value, and `undefined` is filtered out. That leaves no way to remove an override —
// switching a release feed back to the default needs one, or the old feed is resolved
// forever. Removals are an explicit, allow-listed list rather than a null sentinel so a
// stray `null` in a patch can never delete credentials or endpoints.
const clearableConfigKeys = new Set(['releaseRepo', 'releaseBaseUrl'])

function configRemovals(remove) {
  if (remove === undefined) return []
  if (!Array.isArray(remove)) throw new Error('mergeConfig remove must be an array')
  for (const key of remove) {
    if (typeof key !== 'string' || !clearableConfigKeys.has(key)) {
      throw new Error(`mergeConfig cannot remove ${String(key)}`)
    }
  }
  return [...new Set(remove)]
}

function removeConfigFields(config, removals) {
  if (removals.length === 0) return config
  const next = { ...config }
  for (const key of removals) delete next[key]
  return next
}

export function updateConfig(transform) {
  return withCredentialsLock(configDir(), () => {
    const current = existsSync(configPath()) ? readRawConfig() : {}
    const next = transform(current)
    writeConfig(next)
    return next
  })
}

export function serverOriginFromEndpoint(value) {
  if (!value) return null
  const url = new URL(value)
  return url.origin
}

export function normalizeActiveServerConfig(config) {
  if (!config || typeof config !== 'object') {
    return config
  }
  if (!config.activeServer || !config.servers || typeof config.servers !== 'object') {
    return config
  }

  const activeProfile = config.servers[config.activeServer]
  if (!activeProfile || typeof activeProfile !== 'object') {
    return config
  }

  return rootConfigFromProfile(config, activeProfile)
}

function mergeConfigPatch(current, patch) {
  const definedPatch = withoutUndefinedFields(patch)
  if (!hasActiveServerProfile(current)) {
    const next = { ...current, ...definedPatch }
    if (definedPatch.servers !== undefined || current.servers !== undefined) {
      const servers = definedPatch.servers !== undefined ? definedPatch.servers : current.servers
      next.servers = persistedServerProfiles(servers)
    }
    return next
  }

  const activeServer = patchActiveServer(definedPatch) || current.activeServer
  const profilePatch = serverProfilePatch(definedPatch)
  const servers = mergeServerProfiles(current.servers, definedPatch.servers)
  const activeProfile = {
    ...persistedServerProfile(servers[activeServer]),
    ...profilePatch
  }
  servers[activeServer] = activeProfile

  return rootConfigFromProfile({ ...current, ...definedPatch, activeServer, servers }, activeProfile)
}

// Exported so setup's preflight judges the legacy-root projection with the
// exact predicate the profile write uses (serverProfilesWithLegacyRoot).
export function hasActiveServerProfile(config) {
  if (!config || typeof config !== 'object') return false
  if (!config.activeServer || !config.servers || typeof config.servers !== 'object') return false
  return Boolean(config.servers[config.activeServer] && typeof config.servers[config.activeServer] === 'object')
}

function mergeServerProfiles(currentServers, patchServers) {
  const servers = persistedServerProfiles(currentServers)
  if (!patchServers || typeof patchServers !== 'object') return servers

  for (const [serverOrigin, profile] of Object.entries(patchServers)) {
    if (profile === undefined) continue
    if (profile && typeof profile === 'object') {
      const nextProfile = persistedServerProfile(profile)
      if (servers[serverOrigin] && typeof servers[serverOrigin] === 'object') {
        servers[serverOrigin] = { ...persistedServerProfile(servers[serverOrigin]), ...nextProfile }
      } else {
        servers[serverOrigin] = nextProfile
      }
    } else {
      servers[serverOrigin] = profile
    }
  }
  return servers
}

function patchActiveServer(patch) {
  if (typeof patch.activeServer !== 'string') return null
  const activeServer = patch.activeServer.trim()
  return activeServer || null
}

function serverProfilePatch(patch) {
  const profilePatch = {}
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'activeServer' || key === 'servers') continue
    if (value === undefined) continue
    if (!profileScopedRootKeys.has(key)) continue
    profilePatch[key] = value
  }
  return profilePatch
}

export function withServerProfile(current, serverOrigin, profile) {
  const { servers, nextProfile } = mergedServerProfile(current, serverOrigin, profile)
  return rootConfigFromProfile({ ...current, activeServer: serverOrigin, servers }, nextProfile)
}

export function withUpdatedServerProfile(current, serverOrigin, profile) {
  const { servers, nextProfile } = mergedServerProfile(current, serverOrigin, profile)
  const activeServer = current.activeServer
  if (!activeServer || activeServer === serverOrigin) {
    return rootConfigFromProfile({ ...current, activeServer: serverOrigin, servers }, nextProfile)
  }
  const activeProfile = servers[activeServer]
  if (!activeProfile || typeof activeProfile !== 'object') {
    return { ...current, servers }
  }
  return rootConfigFromProfile({ ...current, servers }, activeProfile)
}

function mergedServerProfile(current, serverOrigin, profile) {
  const servers = serverProfilesWithLegacyRoot(current)
  const definedProfile = persistedServerProfile(profile)
  const nextProfile = {
    ...persistedServerProfile(servers[serverOrigin]),
    ...definedProfile
  }
  servers[serverOrigin] = nextProfile
  return { servers, nextProfile }
}

function serverProfilesWithLegacyRoot(current) {
  const servers = persistedServerProfiles(current.servers)
  if (hasActiveServerProfile(current) || !current?.endpoint) return servers
  const legacyOrigin = serverOriginFromEndpoint(current.endpoint)
  const legacyProfile = persistedServerProfile(current)
  servers[legacyOrigin] = {
    ...legacyProfile,
    ...persistedServerProfile(servers[legacyOrigin])
  }
  return servers
}

function withoutUndefinedFields(value) {
  const next = {}
  for (const [key, fieldValue] of Object.entries(value || {})) {
    if (fieldValue !== undefined) next[key] = fieldValue
  }
  return next
}

function rootConfigFromProfile(config, profile) {
  const root = {}
  for (const [key, value] of Object.entries(config || {})) {
    if (key === 'activeServer' || key === 'servers') {
      continue
    }
    if (!profileScopedRootKeys.has(key)) {
      root[key] = value
    }
  }

  return {
    ...root,
    ...profileScopedFields(profile),
    activeServer: config.activeServer,
    servers: persistedServerProfiles(config.servers)
  }
}

function profileScopedFields(profile) {
  const fields = {}
  for (const [key, value] of Object.entries(profile || {})) {
    if (profileScopedRootKeys.has(key)) {
      fields[key] = value
    }
  }
  return fields
}

function persistedServerProfile(profile) {
  return profileScopedFields(withoutUndefinedFields(profile))
}

function persistedServerProfiles(servers) {
  const next = {}
  for (const [serverOrigin, profile] of Object.entries(servers || {})) {
    next[serverOrigin] = profile && typeof profile === 'object' ? persistedServerProfile(profile) : profile
  }
  return next
}

const profileScopedRootKeys = new Set([
  'endpoint',
  'uploadToken',
  'deviceId',
  'installationId',
  'installClaim',
  'timezone',
  'source',
  'collectorDir',
  'repoUrl',
  'repoRef',
  // Frozen legacy key: nothing writes or reads it since v0.7.1, but keeping it
  // profile-scoped keeps existing configs normalizing byte-identically.
  'packageManager',
  'clientType',
  'perSource',
  'scheduleTimes',
  'codexSymlinkRoots',
  'gatewayRouting',
  'gatewayRoutingBudgetMs',
  'createdAt',
  'updatedAt'
])

// gatewayRouting is the stage-2 gateway routing switch, recorded by setup
// (`--gateway-routing on|off`) and translated to TOKENBOARD_ROUTING by sync.mjs on
// every run — the config file is the one surface every launch path reads (scheduled
// run, manual run, hook run), so the switch lives here rather than in a plist or unit
// file. Reading it strictly is the point: the Go side treats an unrecognized
// environment value as off with one warning, but a config value is written by this
// project, so anything that is not on or off can only be a typo — and running a whole
// machine on a silently-off switch is the failure this strictness prevents. Missing
// (or empty) is absent: an unconfigured install passes no env var at all.
const gatewayRoutingValues = new Set(['on', 'off'])

export function normalizeGatewayRouting(value, source = 'gatewayRouting') {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${source}: expected "on" or "off"`)
  }
  const normalized = value.trim().toLowerCase()
  if (normalized === '') return undefined
  if (gatewayRoutingValues.has(normalized)) return normalized
  throw new Error(`Invalid ${source}: expected "on" or "off"`)
}

// gatewayRoutingBudgetMs raises the collector's per-round magpie ledger budget
// (TOKENBOARD_ROUTING_LEDGER_BUDGET_MS). It lives in the config beside the switch
// because the rounds that hit the budget stop are the scheduled wide-window ones:
// the schedule files carry no TOKENBOARD_* environment, so a knob that only lived
// in the shell could never reach the run that needs it. sync.mjs translates it on
// every launch path. The accepted range is what the Go side can honour: it floors
// values below its 2s default back to the default and caps anything above 60s, so
// this refuses both instead of recording a number that changes nothing.
const routingBudgetFloorMs = 2000
const routingBudgetCapMs = 60000

export function normalizeRoutingLedgerBudgetMs(value, source = 'gatewayRoutingBudgetMs') {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new Error(`Invalid ${source}: expected an integer between ${routingBudgetFloorMs} and ${routingBudgetCapMs}`)
  }
  const raw = typeof value === 'number' ? String(value) : value.trim()
  if (raw === '') return undefined
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${source}: expected an integer between ${routingBudgetFloorMs} and ${routingBudgetCapMs}`)
  }
  const millis = Number(raw)
  if (!Number.isSafeInteger(millis) || millis < routingBudgetFloorMs || millis > routingBudgetCapMs) {
    throw new Error(`Invalid ${source}: expected an integer between ${routingBudgetFloorMs} and ${routingBudgetCapMs}`)
  }
  return millis
}

// Boolean flags whose readers compare with `=== true`. The inline spelling
// (`--hook=true`) is what a user or wrapper copying a flag might write; left
// as a string it would silently open the gate instead of closing it — a hook
// run would upgrade and reach the network, `--skip-upgrade=false` would skip,
// and `--scheduled=false` would read as scheduled. Normalizing here keeps the
// `=== true` checks honest without touching every reader.
const inlineBooleanFlags = new Set(['hook', 'skip-upgrade', 'scheduled'])

function readInlineValue(key, value) {
  if (!inlineBooleanFlags.has(key)) return value
  const normalized = value.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1') return true
  if (normalized === 'false' || normalized === '0') return false
  throw new Error(`--${key} expects true or false, got ${JSON.stringify(value)}`)
}

// Flags may be written as `--key value` or `--key=value`. The inline form is
// what this project writes into its own hook commands (`--source=codex`), so a
// user copying that spelling into sync.mjs must get the same result instead of
// a flag literally named `source=codex` that every reader ignores.
export function parseArgs(args) {
  const flags = {}
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!arg.startsWith('--')) continue
    const [key, inlineValue] = arg.slice(2).split(/=(.*)/s, 2)
    if (inlineValue !== undefined) {
      flags[key] = readInlineValue(key, inlineValue)
      continue
    }
    const next = args[index + 1]
    if (!next || next.startsWith('--')) {
      flags[key] = true
      continue
    }
    // `--hook true` is how a shell answers "the flag, please"; normalizing it
    // keeps it from becoming the flag's value string, which readers comparing
    // with `=== true` would miss (a hook run would upgrade, --skip-upgrade=false
    // would skip).
    if (inlineBooleanFlags.has(key)) {
      flags[key] = readInlineValue(key, next)
      index += 1
      continue
    }
    flags[key] = next
    index += 1
  }
  return flags
}
