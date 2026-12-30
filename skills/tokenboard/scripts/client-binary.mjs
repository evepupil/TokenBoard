// Binary client support (spec §8): a clean machine installs the release
// tarball once, and every later upgrade is the Go binary's own
// `self-update`.
//
// The download path here is the bootstrap only — it exists because the very
// first install has no binary to run `self-update` with. Everything after that
// belongs to `internal/release` + `internal/selfupdate`, which carry the same
// three rules this file implements and must stay in step with:
//   - the latest tag is found by following `/releases/latest`, never by
//     calling the rate-limited REST API;
//   - a release without a checksums manifest is refused, not installed;
//   - the previous binary is kept until the new one has answered `version`.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { scrubbedChildEnv } from './child-env.mjs'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { errorMessage } from './error-message.mjs'
import { resolveStateDir } from './config.mjs'
import { assertStateDirNotSymlink } from './state-dir.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { acquireLock, releaseLock } from './coordinator-lock.mjs'
import { selfUpdateLockFileName, stateLockRuntime } from './state-lock-runtime.mjs'

export const defaultReleaseRepo = 'evepupil/TokenBoard'
export const defaultReleaseBaseUrl = 'https://github.com'

export const loopbackReleaseHostnames = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

// assertReleaseBaseUrl refuses a plain-http feed unless it names this machine.
// A remote http feed lets an on-path attacker replace both the tarball and the
// checksums that vouch for it: same-origin hashes prove the two responses
// agree with each other, not that the publisher sent them. Go's release
// package draws the same line, and the upload endpoint already requires https
// except for loopback.
export function assertReleaseBaseUrl(baseUrl) {
  const value = String(baseUrl)
  // The value may carry `user:token@` for an authenticated mirror; an error
  // message travels to terminals and scheduled logs, so it never echoes the
  // value. A value that does not parse and a value whose scheme is wrong are
  // reported the same way. `https//user:token@host` does not parse at all,
  // while `id:secret@host` parses with scheme `id:` and userinfo after it; in
  // both the redactor's `scheme://` rule cannot see the userinfo
  // (release-feed.mjs draws the same line). The shape is the diagnostic; the
  // value is not.
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('Invalid release base URL; expected https://host')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Invalid release base URL; expected https://host')
  }
  if (parsed.protocol === 'http:' && !loopbackReleaseHostnames.has(parsed.hostname.toLowerCase())) {
    throw new Error('Release base URL must use https; plain http is allowed only for a loopback host')
  }
  return value
}

// resolveReleaseFeedForInstall decides which feed an install downloads from
// and whether the caller asked for it explicitly. An explicit feed wins; an
// explicit *default* is a request to return to the default feed, which must
// override a stored non-default override — that is why explicitness is
// returned separately: a resolved `repo` alone cannot tell "the user chose the
// default" from "nothing was chosen and the default applies". The empty inline
// form (`--release-base-url=`) is explicit too: it clears a recorded base URL.
export function resolveReleaseFeedForInstall({ flags = {}, env = process.env, saved = {} } = {}) {
  const repoInput = flags['release-repo'] !== undefined ? flags['release-repo'] : env.TOKENBOARD_RELEASE_REPO
  const baseInput =
    flags['release-base-url'] !== undefined ? flags['release-base-url'] : env.TOKENBOARD_RELEASE_BASE_URL
  const explicitRepo = repoInput !== undefined
  const explicitBase = baseInput !== undefined
  if (explicitRepo && typeof repoInput !== 'string') {
    throw new Error('--release-repo requires a value')
  }
  if (explicitBase && typeof baseInput !== 'string') {
    throw new Error('--release-base-url requires a value')
  }
  const repoValue = explicitRepo ? repoInput.trim() : saved.releaseRepo
  const baseValue = explicitBase ? baseInput.trim() : saved.releaseBaseUrl
  if (baseValue) assertReleaseBaseUrl(baseValue)
  return {
    repo: repoValue || defaultReleaseRepo,
    baseUrl: baseValue || undefined,
    explicitRepo,
    explicitBase
  }
}

// Bounds mirror internal/release: a few megabytes of binary, capped so a
// redirect to something else cannot fill the disk.
const maxDownloadBytes = 128 * 1024 * 1024
// checksums.txt is a one-line-per-asset digest list, a few hundred bytes.
const maxChecksumsBytes = 1 * 1024 * 1024
const downloadTimeoutMs = 120_000
const releaseLookupTimeoutMs = 15_000
const maxDownloadAttempts = 3
const downloadRetryDelayMs = 500
const maxRedirects = 5
const followedRedirectStatuses = new Set([301, 302, 303, 307, 308])
const childOutputMaxBuffer = 64 * 1024 * 1024
// A binary that cannot answer `version` must not hang the caller: the staged-file probe runs
// inside the sync lock, so an unbounded wait there holds sync.lock until the process dies.
// Go's selfupdate uses the same 10s bound; this is the git-side counterpart.
const versionProbeTimeoutMs = 10_000
// A timeout is only a bound if the kill behind it cannot be ignored: every
// probe here targets a binary the skill does not trust yet (a just-downloaded
// or half-swapped artifact) or a third-party helper, and an ignored SIGTERM
// turns the bound back into an unbounded wait that holds self-update.lock.
// Same rule process-liveness.mjs states for the identity probes.
const uncatchableKillSignal = 'SIGKILL'
// The upgrade chain (download, checksum, extract, swap) runs under sync.lock
// and the notify coordinator has no follow-up watcher by default, so the wait
// on the installed binary must be bounded by this side, not by the promise
// that the Go self-update is step-bounded. 20 minutes covers the real chain
// with room on a slow disk, while a wedged older binary still releases.
const selfUpdateTimeoutMs = 20 * 60_000
// tar parses an archive the release feed supplied; 30s is far above any
// honest extraction of a release tarball and keeps a wedged helper from
// running unbounded.
const externalToolTimeoutMs = 30_000

export function binaryFileName(platform = process.platform) {
  return platform === 'win32' ? 'tokenboard.exe' : 'tokenboard'
}

// clientBinaryPath is where the skill installs the binary: the config
// directory's own bin/, which is `~/.tokenboard/bin` for a default install.
export function clientBinaryPath({ configDir, platform = process.platform }) {
  return join(configDir, 'bin', binaryFileName(platform))
}

// releasePlatform maps Node's platform/arch spellings onto the GOOS/GOARCH
// names the release assets use. Anything else has no published build.
export function releasePlatform(platform = process.platform, arch = process.arch) {
  const os = platform === 'win32' ? 'windows' : platform
  if (os !== 'darwin' && os !== 'linux' && os !== 'windows') {
    throw new Error(`TokenBoard has no release for ${platform}/${arch}`)
  }
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`TokenBoard has no release for ${platform}/${arch}`)
  }
  return `${os}_${arch === 'x64' ? 'amd64' : arch}`
}

export function archiveName(suffix) {
  return `tokenboard_${suffix}.tar.gz`
}

export function checksumsName() {
  return 'checksums.txt'
}

export function versionOf(tag) {
  const trimmed = String(tag ?? '').trim()
  return trimmed.startsWith('v') ? trimmed.slice(1) : trimmed
}

// tagFromURL pulls the tag out of a `/releases/tag/<tag>` page URL.
export function tagFromURL(pageUrl) {
  const marker = '/releases/tag/'
  const index = String(pageUrl).indexOf(marker)
  if (index < 0) return ''
  const raw = String(pageUrl)
    .slice(index + marker.length)
    .split(/[?#]/)[0]
  const decoded = decodeURIComponent(raw)
  return decoded
}

// resolveRelease returns the tag and the two download URLs an install needs.
// An explicit tag skips the lookup, so a pinned release installs even when the
// latest-release page is unreachable.
export async function resolveRelease({
  repo = defaultReleaseRepo,
  tag,
  baseUrl = defaultReleaseBaseUrl,
  platform = process.platform,
  arch = process.arch,
  fetcher = fetch
} = {}) {
  const suffix = releasePlatform(platform, arch)
  const root = assertReleaseBaseUrl(String(baseUrl).replace(/\/+$/, ''))
  let resolvedTag = typeof tag === 'string' ? tag.trim() : ''
  if (!resolvedTag) {
    resolvedTag = await latestTag({ repo, baseUrl: root, fetcher })
  }
  if (!resolvedTag) {
    throw new Error('TokenBoard release tag is empty')
  }
  // The feed credential travels as the request's Authorization header (see
  // releaseFeedOrigin), never in a URL the install logs or stores; the caller
  // hands `authorization` to the downloads.
  const feed = releaseFeedOrigin(root)
  const downloadBase = `${feed.origin}/${repo}/releases/download/${encodeURIComponent(resolvedTag)}`
  return {
    tag: resolvedTag,
    version: versionOf(resolvedTag),
    authorization: feed.authorization,
    archive: { name: archiveName(suffix), url: `${downloadBase}/${archiveName(suffix)}` },
    checksums: { name: checksumsName(), url: `${downloadBase}/${checksumsName()}` }
  }
}

// latestTag follows the releases-latest redirect to the tag page. Redirects
// are followed by hand so a loop is reported instead of walked, and so the
// request never depends on the anonymous REST quota.
// lookupTimeoutMs bounds the whole redirect chain. The installer now holds
// self-update.lock while it resolves the tag, and a fetch without a budget
// would block every scheduled self-update for as long as the connection
// hangs; Go's release package draws the same line at 15s.
export async function latestTag({ repo, baseUrl, fetcher = fetch, lookupTimeoutMs = releaseLookupTimeoutMs }) {
  const feed = releaseFeedOrigin(`${baseUrl}/${repo}/releases/latest`)
  const origin = new URL(feed.origin)
  let current = origin.toString()
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, lookupTimeoutMs)
  try {
    return await latestTagHops({ repo, origin, current, fetcher, controller, authorization: feed.authorization })
  } catch (error) {
    if (timedOut) throw permanentDownloadError('TokenBoard release lookup timed out')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function latestTagHops({ repo, origin, current, fetcher, controller, authorization }) {
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await raceAbort(
      fetcher(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: releaseRequestHeaders(authorization, origin, new URL(current))
      }),
      controller.signal
    )
    if (response.status === 404) {
      throw new Error(`TokenBoard release lookup returned HTTP 404 for ${repo}`)
    }
    // Same rule as downloadBytes: only the statuses net/http follows are
    // redirects, so a 304 with a Location falls through to the error below.
    if (followedRedirectStatuses.has(response.status)) {
      const location = response.headers.get('location')
      if (!location) {
        throw new Error(`TokenBoard release lookup returned HTTP ${response.status} without a Location`)
      }
      // The asset download already refuses a hop to a host the release page
      // never named; the lookup is the earlier request and follows the same
      // rule, or an answer on the release host could send it anywhere.
      const next = new URL(location, current)
      if (!sameRedirectHost(origin, next)) {
        throw new Error(`TokenBoard release lookup redirected to ${next.host}, which is not the release host`)
      }
      current = next.toString()
      continue
    }
    if (response.status !== 200) {
      throw new Error(`TokenBoard release lookup returned HTTP ${response.status}`)
    }
    const tag = tagFromURL(current)
    if (!tag) {
      throw new Error('TokenBoard release lookup did not land on a tag page')
    }
    return tag
  }
  throw new Error(`TokenBoard release lookup redirected more than ${maxRedirects} times`)
}

// releaseRedirectHosts are the hosts a GitHub release download may land on:
// the origin itself and the asset CDN GitHub redirects to. Same rule the Go
// client's internal/release applies, so both installers trust the same hops.
const releaseRedirectHosts = ['objects.githubusercontent.com', 'release-assets.githubusercontent.com']

// sameRedirectHost keeps the port: hostname alone would treat two servers on
// the same address (a proxy, a test server, a local mirror) as one host. It
// also refuses an https -> http hop: the checksums travel over the same
// redirect, so a downgrade lets one intermediary replace both the binary and
// the file that vouches for it. An http release base URL (a local mirror the
// operator configured) may still upgrade to https; the reverse is the only
// direction the rule forbids.
function sameRedirectHost(origin, target) {
  if (origin.protocol === 'https:' && target.protocol !== 'https:') return false
  if (origin.host.toLowerCase() === target.host.toLowerCase()) return true
  return releaseRedirectHosts.includes(target.hostname.toLowerCase())
}

// downloadBytes fetches an asset into memory, bounded the same way
// internal/release bounds its downloads.
//
// The bound is enforced while reading, not after: a host that answers with a
// chunked body and no Content-Length would otherwise be buffered in full
// before the size check could refuse it.
//
// Redirects are followed by hand and pinned to the release host. A caller that
// let fetch follow them would accept a chain to an arbitrary host — the tarball
// and its checksums cannot vouch for each other when both arrive from a host
// the release page never named.
export async function downloadBytes({
  url,
  name,
  fetcher = fetch,
  authorization,
  timeoutMs = downloadTimeoutMs,
  maxAttempts = maxDownloadAttempts,
  retryDelayMs = downloadRetryDelayMs,
  maxBytes = maxDownloadBytes
}) {
  let lastError
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await downloadBytesOnce({ url, name, fetcher, timeoutMs, maxBytes, authorization })
    } catch (error) {
      lastError = error
      if (error?.permanent) throw error
      if (attempt < maxAttempts) await delay(retryDelayMs * attempt)
    }
  }
  throw lastError
}

function permanentDownloadError(message) {
  const error = new Error(message)
  error.permanent = true
  return error
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// releaseFeedOrigin splits a configured feed URL into the request origin and,
// when the URL carries `user:token@`, the Authorization header for it. Node's
// fetch refuses a URL that includes credentials, while Go's net/http answers
// such a URL with a Basic Authorization header — so without this the first
// binary install against an authenticated mirror fails where every later Go
// self-update succeeds. The header is kept apart from the URL so a redirect to
// a host the feed did not name never carries it (Go drops it on a host
// change, and every hop here is same-host-pinned anyway).
export function releaseFeedOrigin(baseUrl) {
  const parsed = new URL(String(baseUrl))
  const hasUserInfo = parsed.username !== '' || parsed.password !== ''
  const authorization = hasUserInfo
    ? `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString('base64')}`
    : null
  parsed.username = ''
  parsed.password = ''
  return { origin: parsed.toString().replace(/\/+$/, ''), authorization }
}

// releaseRequestHeaders attaches the feed credential only while the request
// stays on the feed's own origin. A redirect to the asset CDN (or anywhere
// else) must not carry the mirror's token: Go's net/http drops Authorization on
// a host change, and this keeps the skill's hop handling matching it.
function releaseRequestHeaders(authorization, feedOrigin, current) {
  return authorization && current.origin === feedOrigin.origin ? { authorization } : undefined
}

function abortError() {
  const error = new Error('TokenBoard release download timed out')
  error.name = 'AbortError'
  // A timeout is the budget, not the link: another attempt has the same
  // budget, and the caller holds self-update.lock while it waits.
  error.permanent = true
  return error
}

async function downloadBytesOnce({ url, name, fetcher, timeoutMs, maxBytes, authorization }) {
  const feed = releaseFeedOrigin(url)
  const origin = new URL(feed.origin)
  // resolveRelease already separated the feed credential from the URL; a
  // direct caller may still pass a URL that carries it.
  const credential = authorization ?? feed.authorization
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    let current = origin
    let response
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      response = await raceAbort(
        fetcher(current.toString(), {
          redirect: 'manual',
          signal: controller.signal,
          headers: releaseRequestHeaders(credential, origin, current)
        }),
        controller.signal
      )
      // Only the statuses a browser follows are redirects. Treating any 3xx
      // with a Location as one would walk a 304 (a cache answer, not a
      // redirect) somewhere it was never meant to go; Go's net/http follows
      // exactly 301/302/303 plus 307/308, so anything else has to land in the
      // same terminal branch on both sides.
      if (!followedRedirectStatuses.has(response.status)) break
      const location = response.headers?.get?.('location')
      if (!location) {
        throw permanentDownloadError(`download ${name} returned HTTP ${response.status} without a Location`)
      }
      const next = new URL(location, current)
      if (!sameRedirectHost(origin, next)) {
        throw permanentDownloadError(`download ${name} redirected to ${next.host}, which is not the release host`)
      }
      current = next
      if (hop === maxRedirects) {
        throw permanentDownloadError(`download ${name} redirected more than ${maxRedirects} times`)
      }
    }
    if (!response.ok) {
      // A retry only helps when the server is saying "not now": 408 (request
      // timeout), 429 (rate limited) and 5xx except 501/505, which mean it will
      // never answer this request. Everything else — a 4xx — is the release not
      // existing. Go's release.isRetryableStatus carries the same set; the two
      // installers must give up and retry on the same answers.
      const retryable =
        response.status === 408 ||
        response.status === 429 ||
        (response.status >= 500 && response.status !== 501 && response.status !== 505)
      const message = `download ${name} returned HTTP ${response.status}`
      throw retryable ? new Error(message) : permanentDownloadError(message)
    }
    const declared = Number(response.headers?.get?.('content-length') ?? 0)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw permanentDownloadError(`download ${name} exceeds ${maxBytes} bytes`)
    }
    if (!response.body || typeof response.body[Symbol.asyncIterator] !== 'function') {
      const data = Buffer.from(await raceAbort(response.arrayBuffer(), controller.signal))
      if (data.length > maxBytes) {
        throw permanentDownloadError(`download ${name} exceeds ${maxBytes} bytes`)
      }
      return data
    }
    const chunks = []
    let total = 0
    for await (const chunk of raceAbortStream(response.body, controller.signal)) {
      total += chunk.length
      if (total > maxBytes) {
        throw permanentDownloadError(`download ${name} exceeds ${maxBytes} bytes`)
      }
      chunks.push(Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  } catch (error) {
    if (timedOut) throw abortError()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function raceAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    const done = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => {
        done()
        resolve(value)
      },
      (error) => {
        done()
        reject(error)
      }
    )
  })
}

async function* raceAbortStream(stream, signal) {
  const iterator = stream[Symbol.asyncIterator]()
  for (;;) {
    const result = await raceAbort(iterator.next(), signal)
    if (result.done) return
    yield result.value
  }
}

// readChecksums parses a GoReleaser checksums.txt. A line that cannot be read
// is an error, not a skipped entry: a manifest that cannot be read in full
// cannot vouch for the asset it covers.
export function readChecksums(content) {
  const entries = new Map()
  for (const rawLine of String(content).split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (!line.trim()) continue
    const separator = line.indexOf(' ')
    if (separator < 0) throw new Error(`invalid checksums.txt line: ${JSON.stringify(line)}`)
    const digest = line.slice(0, separator).trim()
    const name = line.slice(separator + 1).trim()
    if (!name || !digest) throw new Error(`invalid checksums.txt line: ${JSON.stringify(line)}`)
    if (!/^[0-9a-fA-F]{64}$/.test(digest)) {
      throw new Error(`invalid checksums.txt digest: ${JSON.stringify(digest)}`)
    }
    entries.set(name, digest.toLowerCase())
  }
  if (entries.size === 0) {
    throw new Error('checksums.txt has no entries')
  }
  return entries
}

// verifyChecksum refuses an asset the manifest does not cover: installing an
// unlisted file defeats the point of the manifest.
export function verifyChecksum(data, name, checksums) {
  const expected = checksums.get(name)
  if (!expected) {
    throw new Error(`checksums.txt has no entry for ${name}`)
  }
  const digest = createHash('sha256').update(data).digest('hex')
  if (digest !== expected) {
    throw new Error(`checksum mismatch for ${name}`)
  }
}

function runExternal(command, args, { spawn, platform = process.platform, log = () => {}, cwd }) {
  const result = spawn(command, args, {
    shell: platform === 'win32' && /\.(cmd|bat)$/i.test(command),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: childOutputMaxBuffer,
    timeout: externalToolTimeoutMs,
    killSignal: uncatchableKillSignal,
    // tar is a system tool, but it parses an archive the release feed supplied
    // and runs with whatever the caller's environment holds. The credential
    // keys have no use for it (or for any child), so they are stripped here
    // like every other spawn in the upgrade chain.
    env: scrubbedChildEnv(),
    ...(cwd ? { cwd } : {})
  })
  const stdout = String(result.stdout ?? '')
  const stderr = String(result.stderr ?? '')
  if (stdout) log(redactUrlCredentials(stdout))
  if (stderr) log(redactUrlCredentials(stderr))
  if (result.error?.code === 'ENOBUFS') {
    throw new Error(`${command} produced more than 64 MiB of output and was stopped`)
  }
  if (result.error?.code === 'ETIMEDOUT') {
    throw new Error(`${command} timed out after ${externalToolTimeoutMs} ms and was killed`)
  }
  if (result.error) throw new Error(`${command} failed to start: ${errorMessage(result.error)}`)
  if (result.signal) throw new Error(`${command} was terminated by ${result.signal}`)
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status ?? 1}`)
  return result
}

// runTarExtract unpacks one member with the platform's tar.
//
// The archive is always named relatively, from the archive's own directory.
// An absolute Windows path such as `C:\...` reads as a remote host to GNU tar
// (the tar Git for Windows puts first on PATH), which then tries to open an
// rsh connection to a host named "C" and fails with "Cannot connect to C:
// resolve failed" — every binary install on such a machine failed this way.
// `--force-local` would fix GNU tar but Windows' own bsdtar rejects the flag,
// and bsdtar accepts a forward-slash destination while GNU tar rejects a
// backslash one, so the one shape both parsers agree on is: bare file name,
// cwd at the archive's directory, forward-slash destination. That shape is
// also exactly what the POSIX tars accept, so there is no platform branch
// here and CI exercises the same code path on every OS.
function runTarExtract({ archivePath, extractDir, name, platform = process.platform, spawn, log }) {
  return runExternal('tar', ['-xzf', basename(archivePath), '-C', toTarPath(extractDir), name], {
    spawn,
    platform,
    log,
    cwd: dirname(archivePath)
  })
}

function toTarPath(value) {
  return value.replaceAll('\\', '/')
}

// extractBinary unpacks the release tarball and returns the executable's
// bytes. Extraction shells out to the platform's tar (present on macOS, Linux
// and Windows 10+), the way the archive fallback already shells out to unzip.
export function extractBinary({ archivePath, extractDir, name, platform = process.platform, spawn = spawnSync, log }) {
  mkdirSync(extractDir, { recursive: true })
  const missingMessage = `TokenBoard release tarball does not contain ${name}`
  try {
    runTarExtract({ archivePath, extractDir, name, platform, spawn, log })
  } catch (error) {
    // `tar xzf <archive> <member>` exits non-zero when the member is absent,
    // and "tar failed with exit code 1" tells an operator nothing. When the
    // member is simply not there, report what is missing — the same wording
    // Go's extractBinary uses. An archive that is not a tarball at all gets the
    // same treatment: the directory is empty either way.
    if (!existsSync(join(extractDir, name))) {
      throw new Error(missingMessage)
    }
    throw error
  }
  return readExtractedFile(extractDir, name, missingMessage)
}

function readExtractedFile(extractDir, name, missingMessage) {
  const extracted = join(extractDir, name)
  if (!existsSync(extracted)) {
    throw new Error(missingMessage)
  }
  if (!statSync(extracted).isFile()) {
    throw new Error(`TokenBoard release tarball entry ${name} is not a file`)
  }
  const data = readFileSync(extracted)
  if (data.length === 0) {
    throw new Error(`TokenBoard release tarball entry ${name} is empty`)
  }
  return data
}

// verifyExecutable runs the staged binary's version check. A binary that
// cannot answer is not installed: swapping it in would break the next
// scheduled sync with no way to notice.
export function verifyExecutable(path, version, { spawn = spawnSync } = {}) {
  const result = spawn(path, ['version'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: childOutputMaxBuffer,
    timeout: versionProbeTimeoutMs,
    // The probed artifact is just downloaded and not yet trusted; the bound
    // only holds if the kill it delivers cannot be caught.
    killSignal: uncatchableKillSignal,
    // The staged binary is probed before it is trusted, and this is the one
    // spawn in the upgrade path that used to inherit the full environment.
    // A substituted or half-written download must not get the upload token.
    env: scrubbedChildEnv()
  })
  if (result.error) throw new Error(`the downloaded TokenBoard binary does not run: ${errorMessage(result.error)}`)
  if (result.status !== 0) {
    throw new Error(`the downloaded TokenBoard binary does not run: exit code ${result.status ?? 1}`)
  }
  const printed = String(result.stdout ?? '').trim()
  if (!printed) throw new Error('the downloaded TokenBoard binary does not run: it printed no version')
  // A substring test would accept "1.2.30" for "1.2.3", and this check is the
  // only thing between a truncated download and a broken install. Go's
  // `verifyExecutable` matches a whole token; the bootstrap has to agree.
  if (!namesVersion(printed, version)) {
    throw new Error(`the downloaded TokenBoard binary does not run: it printed ${JSON.stringify(printed)}`)
  }
}

// namesVersion reports whether the output names the version as a standalone
// token, delimited by anything that is not part of a version number.
export function namesVersion(output, version) {
  // A pre-release or build-metadata suffix belongs to the version's identity:
  // the Go probe treats '-' and '+' as continuations too, so a release tagged
  // v1.2.3 whose asset self-reports 1.2.3-rc1 is refused on both sides.
  const isContinuation = (char) => (char >= '0' && char <= '9') || char === '.' || char === '-' || char === '+'
  let start = 0
  for (;;) {
    const index = output.indexOf(version, start)
    if (index < 0) return false
    const before = index > 0 ? output[index - 1] : ' '
    const end = index + version.length
    const after = end < output.length ? output[end] : ' '
    if (!isContinuation(before) && !isContinuation(after)) return true
    start = index + 1
  }
}

// installClientBinary bootstraps a binary install on a machine that has none.
// It is the only place the skill downloads a release; every later upgrade is
// the binary's own `self-update`.
//
// It stages the same `<binary>.new` the binary's `self-update` does, so it
// takes the same `self-update.lock` in the state directory: two runs swapping
// into one path delete each other's staged file mid-verification, overwrite
// each other's backup, and both widen the window where the target is absent.
// The lock protocol is shared with Go (`internal/state.Acquire` writes the
// same JSON record), which is why the file name has to stay in sync.
export async function installClientBinary({
  repo = defaultReleaseRepo,
  tag,
  baseUrl = defaultReleaseBaseUrl,
  configDir,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  fetcher = fetch,
  spawn = spawnSync,
  workDir,
  rename = renameSync,
  readDir = readdirSync,
  log = () => {}
}) {
  const target = clientBinaryPath({ configDir, platform })
  const work = workDir || join(configDir, 'client-install')
  // acquireLock tries a handful of times without sleeping: a held lock is
  // reported at once, not waited out. That matches Go, which yields to a
  // running update rather than queueing behind a download it cannot shorten.
  //
  // Go's `self-update` takes this lock in state.ResolveDir, which prefers
  // TOKENBOARD_STATE_DIR over TOKENBOARD_CONFIG_DIR. Use the same resolution
  // here or the two paths lock different files when an operator overrides the
  // state directory, reintroducing the staged-file race. The environment is an
  // explicit parameter so an in-process caller (and the tests) can point at an
  // override without mutating process.env.
  const lockDir = resolveStateDir({
    TOKENBOARD_STATE_DIR: env.TOKENBOARD_STATE_DIR ?? '',
    TOKENBOARD_CONFIG_DIR: configDir
  })
  const lockPath = join(lockDir, selfUpdateLockFileName)
  const lockRuntime = stateLockRuntime({ lockTimeoutMs: 0 })
  // This bootstrap writes the same lock before any sync guard runs; refuse a
  // symlinked state directory itself, as Go's state.EnsurePrivateDir does. The
  // check repeats after the mkdir (as sync.mjs does) so a link planted before
  // the mkdir is caught before the lock is opened in it.
  assertStateDirNotSymlink(lockDir)
  mkdirSync(lockDir, { recursive: true, mode: 0o700 })
  assertStateDirNotSymlink(lockDir)
  const lock = acquireLock(lockPath, lockRuntime)
  if (!lock) {
    throw new Error(
      `a TokenBoard self-update is already in progress (${lockPath}); run the install again once it finishes`
    )
  }
  try {
    return await installClientBinaryLocked({
      repo,
      tag,
      baseUrl,
      configDir,
      platform,
      arch,
      fetcher,
      spawn,
      workDir: work,
      target,
      rename,
      readDir,
      log
    })
  } finally {
    releaseLock(lockPath, lockRuntime, lock)
  }
}

async function installClientBinaryLocked({
  repo,
  tag,
  baseUrl,
  configDir,
  platform,
  arch,
  fetcher,
  spawn,
  workDir: work,
  target,
  rename,
  readDir = readdirSync,
  log
}) {
  const release = await resolveRelease({ repo, tag, baseUrl, platform, arch, fetcher })
  // A feed whose "latest" points below the installed client is not an update: a
  // tag rolled back or a release yanked is exactly when that happens, and a
  // bootstrap re-run (setup, install-collector, or the one-time migration)
  // would otherwise silently roll the machine back below whatever the newer
  // binary fixed — the Go self-update leaves the installed binary alone in the
  // same situation. An explicit tag is the operator's choice and still
  // installs. The core comparison also treats two different same-core strings
  // as unordered, matching Go's ambiguousSameCoreRelease: official releases
  // carry no pre-release suffixes (the release workflow rejects them), but a
  // custom feed may, and an unpinned rerun must not walk the binary between
  // 1.2.3-rc1 and 1.2.3-rc2.
  if (!tag) {
    const installed = readVersion(target, spawn, ['version'])
    const installedParts = versionParts(installed)
    const releaseParts = versionParts(release.version)
    if (installedParts && releaseParts) {
      const order = compareVersionParts(installedParts, releaseParts)
      if (order > 0) {
        log(
          `TokenBoard client ${installed} is newer than the published release ${release.version}; leaving the installed binary in place`
        )
        return { version: installed, path: target, tag: release.tag }
      }
      if (order === 0 && installed !== release.version) {
        log(
          `TokenBoard client ${installed} and the published release ${release.version} share a version core and cannot be ordered; leaving the installed binary in place`
        )
        return { version: installed, path: target, tag: release.tag }
      }
    }
  }
  const archivePath = join(work, release.archive.name)
  const extractDir = join(work, 'extract')

  rmSync(work, { recursive: true, force: true })
  mkdirSync(work, { recursive: true })
  try {
    const archiveData = await downloadBytes({
      url: release.archive.url,
      name: release.archive.name,
      fetcher,
      authorization: release.authorization
    })
    // The digest manifest is a few hundred bytes; bounding it at the archive's
    // allowance would let a bad host buffer 128 MiB before the parse. Go's
    // release.Checksums draws the same 1 MiB line.
    const checksumData = await downloadBytes({
      url: release.checksums.url,
      name: release.checksums.name,
      fetcher,
      authorization: release.authorization,
      maxBytes: maxChecksumsBytes
    })
    verifyChecksum(archiveData, release.archive.name, readChecksums(checksumData.toString('utf8')))
    writeFileSync(archivePath, archiveData, { mode: 0o600 })

    const binary = extractBinary({
      archivePath,
      extractDir,
      name: binaryFileName(platform),
      platform,
      spawn,
      log
    })
    // Releases no longer carry a bundled ccusage (S5): the client collects
    // in process. A copy an earlier release installed stays on disk untouched,
    // and the install says so once instead of reporting a clean machine.
    const ccusageName = platform === 'win32' ? 'ccusage.exe' : 'ccusage'
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const staged = `${target}.new`
    rmSync(staged, { force: true })
    writeFileSync(staged, binary, { mode: 0o755 })
    // The umask may have stripped the execute bit; without it the verification
    // below would fail for a reason unrelated to the download.
    chmodSync(staged, 0o755)
    // Keep the binary this install replaces, exactly as the Go self-update
    // does: the bootstrap overwrites the client the machine is about to run,
    // and a download that answers `version` can still be broken in ways only
    // the next start reveals. The backup is the documented rollback path and
    // is what recoverOrphanedBinary restores after an interrupted swap.
    let backup = null
    try {
      verifyExecutable(staged, release.version, { spawn })
      if (existsSync(target)) {
        // Copy rather than rename aside: moving the target away leaves a
        // window in which the path is missing, and a concurrent sync that
        // sees the lock held skips recovery and reports "client is not
        // installed". With a copy the old binary stays in place until the
        // verified staged file atomically replaces it.
        backup = nextBackupPath(target)
        copyFileSync(target, backup)
      }
      // The bootstrap replaces a file a running collector may be holding, and
      // Windows answers that with EPERM/EBUSY for a moment. Recovery and the
      // Go swap already retry those; a plain rename made the first install on
      // such a machine fail where a second attempt would have worked.
      try {
        renameWithRetry(staged, target, rename)
      } catch (error) {
        // The target was never moved, so the previous binary is still in
        // place; the copy is not a rollback of anything.
        if (backup) {
          try {
            rmSync(backup, { force: true })
          } catch {
            // The original error is the actionable one.
          }
        }
        throw error
      }
    } catch (error) {
      try {
        rmSync(staged, { force: true })
      } catch {
        // Windows can hold the file open for a moment; the staged copy is
        // unusable either way, and the verification error is the one to report.
      }
      throw error
    }
    if (backup) pruneInstallBackups(target, backup, readDir, platform)
    const staleCcusage = join(configDir, 'bin', ccusageName)
    const kept = backup ? ` (previous binary kept at ${backup})` : ''
    if (existsSync(staleCcusage)) {
      log(
        `TokenBoard client ${release.version} installed at ${target}${kept}; the client no longer bundles or uses ccusage, so the existing ${staleCcusage} is left in place`
      )
    } else {
      log(`TokenBoard client ${release.version} installed at ${target}${kept}`)
    }
    return { version: release.version, path: target, tag: release.tag }
  } finally {
    // The binary is already verified and in place. A work directory that
    // Windows still holds open (AV scanner, indexer) must not turn that
    // success into a failure, so a cleanup error is only reported.
    try {
      rmSync(work, { recursive: true, force: true })
    } catch (error) {
      log(`TokenBoard install cleanup left ${work} behind: ${errorMessage(error)}`)
    }
  }
}

// recoverUnderInstallLock runs recovery while holding the self-update lock, so
// it cannot race a Go swap that is between its two renames. With no lock
// directory yet, no update can be running, so recovery proceeds directly; a
// lock that is held is respected and the caller decides what to do next.
export function recoverUnderInstallLock({
  binaryPath,
  env,
  readDir,
  rename,
  log,
  spawn,
  recover = recoverOrphanedBinary
}) {
  const lockDir = configDirFromEnvironment(env)
  const lockPath = join(lockDir, selfUpdateLockFileName)
  const runtime = stateLockRuntime({ lockTimeoutMs: 0 })
  let lock
  try {
    lock = acquireLock(lockPath, runtime)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      // No usable lock directory: nothing can be mid-swap here.
      recover({ binaryPath, readDir, rename, log, spawn })
      return
    }
    throw error
  }
  if (!lock) {
    log(`TokenBoard client is missing while a self-update holds ${lockPath}; leaving recovery to it`)
    return
  }
  try {
    recover({ binaryPath, readDir, rename, log, spawn })
  } finally {
    releaseLock(lockPath, runtime, lock)
  }
}

// configDirFromEnvironment resolves the state directory exactly as Go's
// state.ResolveDir does. The lock only excludes the Go side when both agree.
function configDirFromEnvironment(env = process.env) {
  return resolveStateDir(env)
}

// renameWithRetry renames a file, retrying the transient Windows busy errors.
//
// A scanner or backup tool can hold a freshly written file long enough for
// rename to answer EPERM or EBUSY, and a short backoff clears it. This is the
// synchronous twin of the Go client's internal/renameatomic, which its state
// writes use; recovery here runs synchronously inside runWithSyncLock.
const renameRetryDelaysMs = [50, 150, 400]

function isBusyRenameError(error) {
  return error?.code === 'EPERM' || error?.code === 'EBUSY'
}

function renameWithRetry(from, to, renameFn = renameSync) {
  try {
    renameFn(from, to)
    return
  } catch (error) {
    if (!isBusyRenameError(error)) throw error
    let lastError = error
    for (const delayMs of renameRetryDelaysMs) {
      sleepSync(delayMs)
      try {
        renameFn(from, to)
        return
      } catch (retryError) {
        if (!isBusyRenameError(retryError)) throw retryError
        lastError = retryError
      }
    }
    throw lastError
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms))
}

// recoverOrphanedBinary restores a binary whose swap was interrupted.
//
// `self-update` renames the running binary aside, then renames the staged one
// into its place. A process killed between those two leaves `tokenboard.backup-*`
// with no target in place, and the machine then reports "client is not
// installed" on every sync with no way back. The backup is the previous
// working binary, so the recovery is a rename back into place — and it only
// runs when the target is genuinely missing, so it cannot undo a good install.
export function recoverOrphanedBinary({
  binaryPath,
  readDir = readdirSync,
  rename = renameSync,
  remove = rmSync,
  spawn = spawnSync,
  platform = process.platform,
  log = () => {}
}) {
  if (existsSync(binaryPath)) {
    return null
  }
  const directory = dirname(binaryPath)
  // Go's backupPath is `current + ".backup-" + <UTC stamp>[-<sequence>]`, so the
  // prefix follows the path actually configured rather than the platform's
  // default file name. The optional sequence suffix still starts with the
  // prefix, so names written before it existed keep matching.
  //
  // Windows filesystems compare names case-insensitively, so the prefix must
  // too: the Go side names its backup after the path it was handed (a
  // resolved $PATH entry, say), and "TokenBoard.exe.backup-…" is a backup of
  // this same target there.
  const prefix = `${basename(binaryPath)}.backup-`

  // The staged copy is the newer binary, but a kill during its write leaves a
  // truncated file. It is restored only if it still answers `version`; the
  // known-good backup is the fallback, and a dead staged file is removed so it
  // cannot shadow a later install.
  //
  // "Answers version" is not enough to prefer it: a `.new` left by a failed
  // *older* download runs fine and would roll the client back below the backup
  // beside it. The staged copy is taken only when it is at least as new as the
  // newest backup; otherwise the backup wins and the stale `.new` is dropped.
  const staged = `${binaryPath}.new`
  const backups = listBackups(directory, prefix, platform, readDir)
  const newestBackup = backups.at(-1)
  if (existsSync(staged) && runsVersion(staged, spawn)) {
    if (!newestBackup || !isStagedOlderThanBackup(staged, join(directory, newestBackup), spawn)) {
      renameWithRetry(staged, binaryPath, rename)
      log(`TokenBoard client was missing; restored ${binaryPath} from the staged download`)
      return staged
    }
    log(`TokenBoard client was missing; the staged download is older than ${newestBackup}, keeping the backup`)
  }
  remove(staged, { force: true })

  if (!newestBackup) {
    return null
  }
  // A backup is a copy, and a copy interrupted by a full disk or a kill leaves a
  // truncated file under a perfectly valid backup name. Restoring it would make
  // "client missing" recover into a dead binary, so each candidate must answer
  // `version` before it is promoted; otherwise the next-oldest backup is tried.
  for (let index = backups.length - 1; index >= 0; index -= 1) {
    const candidate = join(directory, backups[index])
    if (!runsVersion(candidate, spawn)) {
      log(`TokenBoard backup ${backups[index]} does not answer version; trying an older backup`)
      continue
    }
    renameWithRetry(candidate, binaryPath, rename)
    log(`TokenBoard client was missing; restored ${binaryPath} from ${backups[index]}`)
    return candidate
  }
  return null
}

// nextBackupPath names the rollback copy an install makes before it replaces
// the target. The shape matches the Go side (`<current>.backup-<UTC
// stamp>[-<seq>]`), so recoverOrphanedBinary can find it; a same-second second
// install adds a sequence suffix instead of overwriting the first backup.
function nextBackupPath(target) {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  // Always carry the sequence, starting at 1 like the Go side's backups. Two
  // backups in one second must still sort in creation order: a plain
  // `<stamp>` name sorts before Go's `<stamp>-000001`, so recovery would pick
  // the older binary as the newest.
  for (let sequence = 1; ; sequence += 1) {
    const candidate = `${target}.backup-${stamp}-${String(sequence).padStart(6, '0')}`
    if (!existsSync(candidate)) return candidate
  }
}

// pruneInstallBackups keeps the backup this install just made and removes the
// older ones. Each is a full copy of the binary, and a machine that reinstalls
// often would otherwise accumulate one per install.
function pruneInstallBackups(target, keep, readDir, platform = process.platform) {
  const directory = dirname(target)
  const prefix = `${basename(target)}.backup-`
  let names
  try {
    names = readDir(directory)
  } catch {
    return
  }
  for (const name of names) {
    if (name === basename(keep) || !isBackupOf(name, prefix, platform)) continue
    try {
      rmSync(join(directory, name), { force: true })
    } catch {
      // Cleanup never fails an install: the new binary is already in place.
    }
  }
}

// listBackups returns this binary's backup file names, oldest first.
//
// Go names a backup `<current>.backup-<UTC stamp>[-<seq>]`, so the sort key is
// the stamp inside the name, compared as a string rather than by locale. The
// whole name is not the key: on Windows the prefix may differ in case between
// two backups of the same target, and a byte sort would order "T…0102" after
// "t…0101" — picking the older one as newest.
//
// The stamp is located by its own shape, not by the prefix's length: a Unicode
// prefix can lower-case to a different number of code points (`İ` becomes
// `i` plus a combining dot), so the matched prefix need not be as long as the
// one this target would spell.
const backupStampPattern = /(?:^|\.backup-)(\d{8}T\d{6}Z(?:-\d+)?)$/
function backupStamp(name) {
  const match = backupStampPattern.exec(name)
  return match ? match[1] : ''
}

// isBackupOf reports whether name is a backup of the target that spells
// prefix: exactly that prefix, followed by the stamp-shaped suffix. The head
// comparison is the whole name minus the stamp — not the existence of some
// `.backup-` segment — so a file such as `tokenboard.backup-old.backup-<stamp>`
// (a sibling from a differently named binary) is not mistaken for a backup of
// `tokenboard`, which recovery would otherwise offer to restore and pruning
// would delete.
function isBackupOf(name, prefix, platform) {
  const stamp = backupStamp(name)
  if (!stamp) return false
  const head = name.slice(0, name.length - stamp.length)
  return platform === 'win32' ? head.toLowerCase() === prefix.toLowerCase() : head === prefix
}

function listBackups(directory, prefix, platform, readDir) {
  let names
  try {
    names = readDir(directory)
  } catch (error) {
    // A directory that does not exist has no backups. Any other failure — a
    // directory that is executable but not listable, say — means the backups
    // are unknown, not absent: answering "none" would let recovery prefer a
    // runnable but older `.new` over a newer backup it simply could not see.
    if (error?.code === 'ENOENT') return []
    throw error
  }
  // Only names recovery understands count: a sibling that merely shares the
  // prefix — or one whose stamp belongs to a different binary's backup naming
  // — would otherwise be picked as this binary's newest backup; the same rule
  // pruneInstallBackups applies.
  return names
    .filter((name) => isBackupOf(name, prefix, platform))
    .sort((left, right) => {
      const a = backupStamp(left)
      const b = backupStamp(right)
      return a < b ? -1 : a > b ? 1 : 0
    })
}

// isStagedOlderThanBackup compares the versions two runnable binaries print.
// An unparseable version on either side is not proof the staged copy is stale,
// so it is treated as "not older" — the staged copy is the one an interrupted
// update was installing.
function isStagedOlderThanBackup(staged, backup, spawn) {
  const stagedVersion = versionParts(runsVersion(staged, spawn, true))
  const backupVersion = versionParts(runsVersion(backup, spawn, true))
  // A version that cannot be read is not evidence the staged copy is current.
  // Choosing it anyway would restore whatever an interrupted older download
  // left behind over a backup whose version is known — the rollback risk this
  // comparison exists to prevent. The known-good backup wins the tie; the
  // staged copy is only preferred when it proves it is at least as new.
  if (!stagedVersion) return true
  if (!backupVersion) return false
  for (let index = 0; index < Math.max(stagedVersion.length, backupVersion.length); index += 1) {
    const left = stagedVersion[index] ?? 0
    const right = backupVersion[index] ?? 0
    if (left !== right) return left < right
  }
  return false
}

function versionParts(output) {
  if (typeof output !== 'string') return null
  // "tokenboard (go) 1.2.3" — the last whitespace-separated field is the version.
  const token = output.trim().split(/\s+/).filter(Boolean).at(-1)
  if (!token) return null
  const parts = []
  for (const field of token.replace(/^v/, '').split('.')) {
    const value = Number.parseInt(field, 10)
    if (!Number.isFinite(value) || value < 0) break
    parts.push(value)
  }
  return parts.length > 0 ? parts : null
}

function compareVersionParts(left, right) {
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const l = left[index] ?? 0
    const r = right[index] ?? 0
    if (l !== r) return l - r
  }
  return 0
}

// runsVersion reports whether an executable answers `version` at all. The
// output is not compared to a release: the point is only to reject a file that
// a truncated write left unrunnable. With `withOutput` it returns the printed
// line instead of a boolean (null when it cannot run), which is what lets
// recovery compare two runnable candidates.
function runsVersion(path, spawn, withOutput = false) {
  try {
    const result = spawn(path, ['version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      maxBuffer: childOutputMaxBuffer,
      timeout: versionProbeTimeoutMs,
      // The recovery candidates are downloaded artifacts; an ignored SIGTERM
      // here would park the whole recovery (and the lock above it) forever.
      killSignal: uncatchableKillSignal,
      // The staged binary is a downloaded release artifact; it is probed before it is trusted,
      // so it must not see the upload token either.
      env: scrubbedChildEnv()
    })
    const ok = !result.error && result.status === 0
    if (withOutput) return ok ? String(result.stdout ?? '') : null
    return ok
  } catch {
    return withOutput ? null : false
  }
}

// readVersion returns the version token an executable prints, or null when it
// cannot be run. ccusage and tokenboard spell their version lines differently
// ("ccusage 20.0.33" and "tokenboard (go) 1.2.3"), so the last
// whitespace-separated field is the version in both.
//
// The two binaries take different flags — tokenboard answers `version`,
// ccusage answers `--version` — so the argument list is a parameter.
export function readVersion(path, spawn = spawnSync, args = ['--version']) {
  let result
  try {
    // The probed binary is third-party (ccusage) on the status path, so it must not inherit
    // the upload token the way every other child of this skill is prevented from doing.
    result = spawn(path, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 5000,
      // The probed binary is third-party; the 5s bound only holds when the
      // kill at its edge cannot be ignored.
      killSignal: uncatchableKillSignal,
      env: scrubbedChildEnv()
    })
  } catch {
    return null
  }
  if (result.error || result.status !== 0) return null
  const fields = String(result.stdout ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  return fields.length > 0 ? fields.at(-1) : null
}

// runSelfUpdate hands the upgrade to the installed binary, which owns the
// checksum verification and the rename-swap from here on. The scheduled path
// passes --scheduled so an offline machine stays quiet instead of failing the
// run.
export function runSelfUpdate({
  binaryPath,
  scheduled = false,
  spawn = spawnSync,
  env = process.env,
  log = () => {},
  readDir = readdirSync,
  rename = renameSync
}) {
  if (!existsSync(binaryPath)) {
    // A missing target may be the remains of an interrupted swap rather than a
    // client that was never installed. Recovery must hold the same
    // self-update.lock the Go swap takes: this call runs from the upgrade
    // path of a second process too, and an unlocked recovery there could move
    // that process's backup away mid-swap. When the lock is held the absence is
    // explained and the caller reports "not installed" for this run.
    try {
      recoverUnderInstallLock({ binaryPath, env, readDir, rename, log, spawn })
    } catch (error) {
      // A recovery that cannot run (permissions, a read-only directory) must
      // not mask the real outcome: the check below reports "not installed",
      // which is the actionable fact, and the next run retries the recovery.
      log(`TokenBoard binary recovery failed: ${errorMessage(error)}`)
    }
  }
  if (!existsSync(binaryPath)) {
    throw new Error(`TokenBoard client is not installed: ${binaryPath}`)
  }
  const args = ['self-update']
  if (scheduled) args.push('--scheduled')
  const result = spawn(binaryPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: childOutputMaxBuffer,
    // The Go client bounds each self-update step, but this wait must not
    // depend on that promise across versions: a wedged or mid-swap binary
    // would otherwise hold sync.lock forever (maxFollowUps is 0 by default).
    timeout: selfUpdateTimeoutMs,
    killSignal: uncatchableKillSignal,
    env
  })
  const stdout = String(result.stdout ?? '')
  const stderr = String(result.stderr ?? '')
  if (stdout.trim()) log(redactUrlCredentials(stdout.trim()))
  if (stderr.trim()) log(redactUrlCredentials(stderr.trim()))
  if (result.error?.code === 'ETIMEDOUT') {
    throw new Error(`TokenBoard self-update timed out after ${selfUpdateTimeoutMs} ms and was killed`)
  }
  if (result.error) throw new Error(`TokenBoard self-update failed to start: ${errorMessage(result.error)}`)
  if (result.status !== 0) {
    throw new Error(`TokenBoard self-update failed with exit code ${result.status ?? 1}`)
  }
  return { status: 0 }
}
