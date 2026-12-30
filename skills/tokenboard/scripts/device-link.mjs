import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configDir, jsonErrorLocation } from './config.mjs'
import { assertCredentialsLockOwnership, withCredentialsLock } from './credentials-lock.mjs'
import { readCanonicalDeviceLink, syncDeviceLinkToConfig } from './device-link-config.mjs'
import { renameWithRetry } from './rename-with-retry.mjs'

const deviceLinkStoreVersion = 2
const defaultFs = {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
}

export function deviceLinkPath(root = configDir()) {
  return join(root, 'device-link.json')
}

const updateOnlyFields = new Set(['deviceId', 'installationId', 'installClaim'])

export function writeDeviceLink(link, options = {}) {
  const root = options.configDir || configDir()
  const path = options.path || deviceLinkPath(root)
  const fs = options.fs || defaultFs
  const normalized = normalizeDeviceLink(link)
  const updateOnly = resolveUpdateOnly(options.updateOnly)
  fs.mkdirSync(root, { recursive: true })
  const update = () => {
    let effective = normalized
    if (updateOnly) {
      // The merge base is the CANONICAL link read inside the lock — config
      // profile first, store mirror as fallback (`readDeviceLink` is the same
      // authority the read path uses). Merging un-rotated fields from the
      // store mirror alone could downgrade config.json back to a stale device
      // identity: `rotate-token.mjs` writes config first and the store
      // second, so a failed store rename leaves "config new, store old", and
      // the reconnect write-back must converge the mirror, not resurrect the
      // mirror's values into config.
      const canonical = readDeviceLink({
        ...(options.fs ? { fs: options.fs } : {}),
        path,
        configDir: root,
        serverOrigin: normalized.serverOrigin
      })
      effective = applyUpdateOnly(normalized, canonical, updateOnly)
    }
    const store = readDeviceLinkStore(path, fs)
    syncDeviceLinkToConfig(effective, root, { ...options, lockHeld: true })
    store.servers[effective.serverOrigin] = storedDeviceLink(effective)
    writeDeviceLinkStore(path, store, fs, root)
  }
  if (options.fs || options.lockHeld) update()
  else withCredentialsLock(root, update)
  return path
}

function resolveUpdateOnly(updateOnly) {
  if (updateOnly === undefined) return null
  if (!Array.isArray(updateOnly) || updateOnly.length === 0) {
    throw new Error('Invalid writeDeviceLink updateOnly: expected a non-empty list of link fields')
  }
  for (const field of updateOnly) {
    if (typeof field !== 'string' || !updateOnlyFields.has(field)) {
      throw new Error(`Invalid writeDeviceLink updateOnly field: ${String(field)}`)
    }
  }
  return [...new Set(updateOnly)]
}

function applyUpdateOnly(normalized, existing, updateOnly) {
  if (!existing) return normalized
  const effective = { ...normalized }
  for (const field of updateOnlyFields) {
    if (!updateOnly.includes(field)) effective[field] = existing[field]
  }
  return effective
}

export function readDeviceLink(options = {}) {
  const path = options.path || deviceLinkPath(options.configDir || configDir())
  const fs = options.fs || { existsSync, readFileSync }
  const root = options.configDir || configDir()
  const requestedOrigin = options.serverOrigin ? normalizeServerOrigin(options.serverOrigin) : null
  const configLink = readCanonicalDeviceLink(root, requestedOrigin, options)
  if (configLink) return configLink
  if (!fs.existsSync(path)) return null
  const store = normalizeDeviceLinkStore(parseDeviceLinkJson(fs.readFileSync(path, 'utf8'), path))
  if (requestedOrigin) {
    return store.servers[requestedOrigin] ? deviceLinkFromStored(requestedOrigin, store.servers[requestedOrigin]) : null
  }
  const entries = Object.entries(store.servers)
  if (entries.length === 0) return null
  if (entries.length > 1) {
    throw new Error('Invalid TokenBoard device link: serverOrigin is required')
  }
  return deviceLinkFromStored(entries[0][0], entries[0][1])
}

export function deviceLinkStatus(options = {}) {
  const path = options.path || deviceLinkPath(options.configDir || configDir())
  const fs = options.fs || { existsSync }
  return {
    path,
    present: fs.existsSync(path)
  }
}

function normalizeDeviceLink(link) {
  if (!link || typeof link !== 'object' || Array.isArray(link)) {
    throw new Error('Invalid TokenBoard device link: expected object')
  }
  const normalized = {
    version: 1,
    serverOrigin: normalizeServerOrigin(link.serverOrigin),
    deviceId: requiredString(link.deviceId, 'deviceId'),
    installationId: requiredString(link.installationId, 'installationId'),
    installClaim: requiredString(link.installClaim, 'installClaim')
  }
  return normalized
}

function readDeviceLinkStore(path, fs) {
  if (!fs.existsSync(path)) {
    return { version: deviceLinkStoreVersion, servers: {} }
  }
  return normalizeDeviceLinkStore(parseDeviceLinkJson(fs.readFileSync(path, 'utf8'), path))
}

// `JSON.parse` embeds the offending source text in its message, and the device link holds
// the install claim — the one value SKILL.md forbids printing. Every caller reports this
// error to stderr (`setup.mjs`, `rotate-token.mjs`), so only the parse position is carried
// over, matching the config reader's handling of the same hazard.
function parseDeviceLinkJson(raw, path) {
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(
      `TokenBoard device link is not valid JSON: ${path}. Fix or remove it, then retry. (${jsonErrorLocation(error)})`
    )
  }
}

function writeDeviceLinkStore(path, store, fs, root) {
  const content = `${JSON.stringify(store, null, 2)}\n`
  if (!fs.renameSync || !fs.rmSync) {
    fs.writeFileSync(path, content, { mode: 0o600 })
    fs.chmodSync?.(path, 0o600)
    return
  }
  const tempPath = `${path}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
  try {
    fs.writeFileSync(tempPath, content, { mode: 0o600 })
    assertCredentialsLockOwnership(root)
    // Same bounded busy-rename retry as the config write (K1a-3): the install
    // claim in this store is the reconnect credential, and a scanner's
    // transient EPERM must not lose a rotation the server already accepted.
    renameWithRetry(tempPath, path, fs.renameSync)
    fs.chmodSync?.(path, 0o600)
  } catch (error) {
    fs.rmSync(tempPath, { force: true })
    throw error
  }
}

function normalizeDeviceLinkStore(value) {
  if (value?.version === 1) {
    const legacy = normalizeDeviceLink(value)
    return {
      version: deviceLinkStoreVersion,
      servers: { [legacy.serverOrigin]: storedDeviceLink(legacy) }
    }
  }
  if (value?.version !== deviceLinkStoreVersion) {
    throw new Error(`Invalid TokenBoard device link: unsupported store version ${String(value?.version)}`)
  }
  if (!value.servers || typeof value.servers !== 'object' || Array.isArray(value.servers)) {
    throw new Error('Invalid TokenBoard device link: expected servers object')
  }
  const servers = {}
  for (const [serverOrigin, link] of Object.entries(value.servers)) {
    const normalized = normalizeDeviceLink({ ...link, serverOrigin })
    servers[normalized.serverOrigin] = storedDeviceLink(normalized)
  }
  return { version: deviceLinkStoreVersion, servers }
}

function storedDeviceLink(link) {
  return {
    deviceId: link.deviceId,
    installationId: link.installationId,
    installClaim: link.installClaim
  }
}

function deviceLinkFromStored(serverOrigin, link) {
  return normalizeDeviceLink({ ...link, serverOrigin })
}

function normalizeServerOrigin(value) {
  const raw = requiredString(value, 'serverOrigin')
  try {
    return new URL(raw).origin
  } catch {
    throw new Error('Invalid TokenBoard device link: invalid serverOrigin')
  }
}

function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Invalid TokenBoard device link: missing ${name}`)
  }
  return value.trim()
}
