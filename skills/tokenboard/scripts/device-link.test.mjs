import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfig, writeConfig } from './config.mjs'
import { normalizeMemoryPath } from './coordinator-test-helpers.mjs'
import { deviceLinkPath, deviceLinkStatus, readDeviceLink, writeDeviceLink } from './device-link.mjs'

test('writes device-link.json with private file mode', () => {
  const writes = []
  const chmods = []
  const mkdirs = []
  const files = new Map()
  const fs = {
    mkdirSync(path, options) {
      mkdirs.push({ path, options })
    },
    writeFileSync(path, value, options) {
      writes.push({ path, value, options })
      files.set(path, value)
    },
    chmodSync(path, mode) {
      chmods.push({ path, mode })
    },
    existsSync(path) {
      return files.has(path)
    },
    readFileSync(path) {
      return files.get(path)
    }
  }

  const path = writeDeviceLink(
    {
      serverOrigin: 'https://tokenboard.example',
      deviceId: 'dev_1',
      installationId: 'inst_1',
      installClaim: 'claim-secret'
    },
    { configDir: '/home/user/.tokenboard', fs }
  )

  assert.equal(normalizeMemoryPath(path), '/home/user/.tokenboard/device-link.json')
  assert.deepEqual(mkdirs, [{ path: '/home/user/.tokenboard', options: { recursive: true } }])
  assert.equal(writes[0].options.mode, 0o600)
  assert.deepEqual(
    chmods.map(({ path: chmodPath, mode }) => ({ path: normalizeMemoryPath(chmodPath), mode })),
    [{ path: '/home/user/.tokenboard/device-link.json', mode: 0o600 }]
  )
  assert.deepEqual(readDeviceLink({ path, fs }), {
    version: 1,
    serverOrigin: 'https://tokenboard.example',
    deviceId: 'dev_1',
    installationId: 'inst_1',
    installClaim: 'claim-secret'
  })
})

test('trims device link identity fields before persistence', () => {
  const files = new Map()
  const fs = {
    mkdirSync() {},
    writeFileSync(path, value) {
      files.set(path, value)
    },
    chmodSync() {},
    existsSync(path) {
      return files.has(path)
    },
    readFileSync(path) {
      return files.get(path)
    }
  }
  const path = writeDeviceLink(
    {
      serverOrigin: ' https://tokenboard.example/path ',
      deviceId: ' device-1 ',
      installationId: ' installation-1 ',
      installClaim: ' claim-1 '
    },
    { configDir: '/home/user/.tokenboard', fs }
  )

  assert.deepEqual(readDeviceLink({ path, fs }), {
    version: 1,
    serverOrigin: 'https://tokenboard.example',
    deviceId: 'device-1',
    installationId: 'installation-1',
    installClaim: 'claim-1'
  })
})

test('reports only device link presence and path', () => {
  assert.deepEqual(
    deviceLinkStatus({
      path: '/home/user/.tokenboard/device-link.json',
      fs: { existsSync: () => true }
    }),
    {
      path: '/home/user/.tokenboard/device-link.json',
      present: true
    }
  )
})

// `JSON.parse` embeds the offending source text in its message, and the device link holds the
// install claim — the one value SKILL.md forbids printing. The read path reaches stderr via
// setup/rotate-token's `console.error(errorMessage(error))`, so a hand-edited or truncated
// file must fail without carrying the snippet.
test('a malformed device link fails without echoing its contents', () => {
  const path = '/home/user/.tokenboard/device-link.json'
  const malformed = `{
  "version": 2,
  "servers": {
    "https://example.invalid": {
      "installClaim": CLAIM-SECRET-ABCDEF123456
    }
  }
}
`
  const fs = {
    existsSync(filePath) {
      return filePath === path
    },
    readFileSync() {
      return malformed
    }
  }

  assert.throws(
    () => readDeviceLink({ path, fs }),
    (error) => {
      assert.ok(!error.message.includes('CLAIM-SECRET'), `error message leaked the install claim: ${error.message}`)
      assert.match(error.message, /device link is not valid JSON/)
      assert.match(error.message, /parse error/)
      return true
    }
  )
})

// The write path re-reads the existing store before merging, so the same malformed file must
// not leak through `writeDeviceLink` either (rotate-token and setup both print write errors).
test('a malformed device link store fails without echoing its contents on write', () => {
  const path = '/home/user/.tokenboard/device-link.json'
  const malformed = `{"version": 2, "servers": {"https://example.invalid": {"installClaim": CLAIM-SECRET-ABCDEF123456}}`
  const fs = {
    mkdirSync() {},
    writeFileSync() {},
    chmodSync() {},
    existsSync(filePath) {
      return filePath === path
    },
    readFileSync() {
      return malformed
    }
  }

  assert.throws(
    () =>
      writeDeviceLink(
        {
          serverOrigin: 'https://tokenboard.example',
          deviceId: 'dev_1',
          installationId: 'inst_1',
          installClaim: 'claim-new'
        },
        { configDir: '/home/user/.tokenboard', path, fs }
      ),
    (error) => {
      assert.ok(!error.message.includes('CLAIM-SECRET'), `error message leaked the install claim: ${error.message}`)
      assert.match(error.message, /device link is not valid JSON/)
      return true
    }
  )
})

test('builds device link path under config directory', () => {
  assert.equal(normalizeMemoryPath(deviceLinkPath('/tmp/tokenboard')), '/tmp/tokenboard/device-link.json')
})

test('preserves and selects device links by server origin', () => {
  const files = new Map()
  const fs = {
    mkdirSync() {},
    writeFileSync(path, value) {
      files.set(path, value)
    },
    chmodSync() {},
    existsSync(path) {
      return files.has(path)
    },
    readFileSync(path) {
      return files.get(path)
    }
  }
  const path = '/home/user/.tokenboard/device-link.json'
  files.set(
    path,
    `${JSON.stringify({
      version: 1,
      serverOrigin: 'https://prod.example.com',
      deviceId: 'dev_prod',
      installationId: 'inst_prod',
      installClaim: 'claim-prod'
    })}\n`
  )

  writeDeviceLink(
    {
      serverOrigin: 'https://private.example.com',
      deviceId: 'dev_private',
      installationId: 'inst_private',
      installClaim: 'claim-private'
    },
    { configDir: '/home/user/.tokenboard', path, fs }
  )

  const stored = JSON.parse(files.get(path))
  assert.equal(stored.version, 2)
  assert.deepEqual(Object.keys(stored.servers).sort(), ['https://private.example.com', 'https://prod.example.com'])

  assert.deepEqual(readDeviceLink({ path, fs, serverOrigin: 'https://prod.example.com' }), {
    version: 1,
    serverOrigin: 'https://prod.example.com',
    deviceId: 'dev_prod',
    installationId: 'inst_prod',
    installClaim: 'claim-prod'
  })
  assert.deepEqual(readDeviceLink({ path, fs, serverOrigin: 'https://private.example.com' }), {
    version: 1,
    serverOrigin: 'https://private.example.com',
    deviceId: 'dev_private',
    installationId: 'inst_private',
    installClaim: 'claim-private'
  })
})

test('rejects unsupported device-link store versions without overwriting them', () => {
  const path = '/home/user/.tokenboard/device-link.json'
  const futureStore = `${JSON.stringify({ version: 3, servers: {} })}\n`
  const files = new Map([[path, futureStore]])
  const fs = {
    mkdirSync() {},
    writeFileSync(filePath, value) {
      files.set(filePath, value)
    },
    chmodSync() {},
    existsSync(filePath) {
      return files.has(filePath)
    },
    readFileSync(filePath) {
      return files.get(filePath)
    }
  }

  assert.throws(
    () =>
      writeDeviceLink(
        {
          serverOrigin: 'https://tokenboard.example',
          deviceId: 'dev_1',
          installationId: 'inst_1',
          installClaim: 'claim-new'
        },
        { configDir: '/home/user/.tokenboard', path, fs }
      ),
    /unsupported store version 3/
  )
  assert.equal(files.get(path), futureStore)
})

test('preserves all server links across concurrent writers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-device-link-concurrent-'))
  try {
    const script = [
      "import { writeDeviceLink } from './device-link.mjs'",
      'writeDeviceLink(JSON.parse(process.env.TOKENBOARD_DEVICE_LINK), { configDir: process.env.TOKENBOARD_DEVICE_ROOT })'
    ].join('\n')
    const writers = Array.from({ length: 12 }, (_, index) =>
      spawn(process.execPath, ['--input-type=module', '-e', script], {
        cwd: new URL('.', import.meta.url),
        env: {
          ...process.env,
          TOKENBOARD_DEVICE_ROOT: root,
          TOKENBOARD_DEVICE_LINK: JSON.stringify({
            serverOrigin: `https://server-${index}.example.com`,
            deviceId: `dev_${index}`,
            installationId: `inst_${index}`,
            installClaim: `claim_${index}`
          })
        },
        stdio: ['ignore', 'ignore', 'pipe']
      })
    )
    const errors = await Promise.all(writers.map((writer) => collectExit(writer)))
    assert.deepEqual(errors, Array(12).fill(''))

    const raw = JSON.parse(await readFile(join(root, 'device-link.json'), 'utf8'))
    assert.equal(Object.keys(raw.servers).length, 12)
    for (let index = 0; index < 12; index += 1) {
      assert.equal(raw.servers[`https://server-${index}.example.com`].installClaim, `claim_${index}`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// A crashed holder's bare pid recycled onto this process is not a live
// owner: the record carries no start identity, nothing in this process
// matches it, and waiting on the plain liveness probe (which answers
// `alive` for our own pid) would wedge every credential write until the
// pid changed. The lock now reclaims that shape (K1a-2, mirroring
// the bare-own-pid rule at the end of `isLockOwnerActive` in coordinator-lock.mjs).
test('reclaims a device-link lock whose bare pid was recycled onto this process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-device-link-recycled-pid-'))
  const lockPath = join(root, 'device-link.json.lock')
  try {
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, token: 'recycled-owner' }))
    const expiredAt = new Date(Date.now() - 120_000)
    await utimes(lockPath, expiredAt, expiredAt)

    writeDeviceLink(
      {
        serverOrigin: 'https://tokenboard.example',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-new'
      },
      { configDir: root }
    )

    const stored = JSON.parse(await readFile(join(root, 'device-link.json'), 'utf8'))
    assert.equal(stored.servers['https://tokenboard.example'].installClaim, 'claim-new')
    assert.equal(existsSync(lockPath), false, 'the reclaimed lock must be released after the write')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// The mutual-exclusion direction the old own-pid test stood for, kept
// honest with a genuinely alive foreign process: age alone is not
// evidence of death, and a live pid must never be dispossessed.
test('does not reclaim an old device-link lock while a foreign owner pid is alive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-device-link-alive-owner-'))
  const lockPath = join(root, 'device-link.json.lock')
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' })
  // P3-6: a failed spawn leaves `holder.pid` undefined; an undefined pid would
  // land in the record as a malformed lock and get reclaimed through the
  // grace-window branch, so the test would "prove" theft recovery instead of
  // the alive-holder protection it names. Confirm the pid is real first.
  await once(holder, 'spawn')
  assert.ok(Number.isSafeInteger(holder.pid) && holder.pid > 0, `holder pid invalid: ${String(holder.pid)}`)
  assert.notEqual(holder.pid, process.pid, 'the holder must be a different process')
  try {
    await writeFile(lockPath, JSON.stringify({ pid: holder.pid, token: 'live-foreign-owner' }))
    const expiredAt = new Date(Date.now() - 120_000)
    await utimes(lockPath, expiredAt, expiredAt)

    assert.throws(
      () =>
        writeDeviceLink(
          {
            serverOrigin: 'https://tokenboard.example',
            deviceId: 'dev_1',
            installationId: 'inst_1',
            installClaim: 'claim-new'
          },
          { configDir: root }
        ),
      /Timed out waiting for TokenBoard credentials lock/
    )
    assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), {
      pid: holder.pid,
      token: 'live-foreign-owner'
    })
    assert.equal(existsSync(join(root, 'device-link.json')), false, 'a refused write must not touch the store')
  } finally {
    holder.kill()
    await rm(root, { recursive: true, force: true })
  }
})

test('uses config profile as the canonical recovery credential', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-device-link-canonical-'))
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  process.env.TOKENBOARD_CONFIG_DIR = root
  try {
    writeConfig({
      activeServer: 'https://prod.example.com',
      servers: {
        'https://prod.example.com': {
          endpoint: 'https://prod.example.com/api/v1/ingest',
          uploadToken: 'token-new',
          deviceId: 'device-new',
          installationId: 'installation-new',
          installClaim: 'claim-new'
        }
      }
    })
    await writeFile(
      deviceLinkPath(root),
      `${JSON.stringify({
        version: 2,
        servers: {
          'https://prod.example.com': {
            version: 1,
            deviceId: 'device-old',
            installationId: 'installation-old',
            installClaim: 'claim-old'
          }
        }
      })}\n`,
      { mode: 0o600 }
    )

    assert.deepEqual(readDeviceLink({ serverOrigin: 'https://prod.example.com' }), {
      version: 1,
      serverOrigin: 'https://prod.example.com',
      deviceId: 'device-new',
      installationId: 'installation-new',
      installClaim: 'claim-new'
    })
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    await rm(root, { recursive: true, force: true })
  }
})

test('updates the canonical config together with the compatibility mirror', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-device-link-config-'))
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  process.env.TOKENBOARD_CONFIG_DIR = root
  try {
    writeConfig({
      activeServer: 'https://prod.example.com',
      servers: {
        'https://prod.example.com': {
          endpoint: 'https://prod.example.com/api/v1/ingest',
          uploadToken: 'token-new',
          deviceId: 'device-old',
          installationId: 'installation-old',
          installClaim: 'claim-old'
        }
      }
    })

    writeDeviceLink({
      serverOrigin: 'https://prod.example.com',
      deviceId: 'device-new',
      installationId: 'installation-new',
      installClaim: 'claim-new'
    })

    const profile = readConfig().servers['https://prod.example.com']
    assert.equal(profile.deviceId, 'device-new')
    assert.equal(profile.installationId, 'installation-new')
    assert.equal(profile.installClaim, 'claim-new')
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    await rm(root, { recursive: true, force: true })
  }
})

// These are the only real-process mutual-exclusion cases in the repo: 12
// child processes race on the live 6s credentials-lock budget. Without a
// bound, one hung child would hang the whole file forever, so each gets a
// total timeout well above the lock budget (node startup plus a fast lock
// acquisition is sub-second even on a loaded host); on expiry the child is
// killed and reported as a failure with whatever stderr it produced. The
// kill cap does not change what the test proves — a child that still cannot
// finish inside a generous wall clock is a genuine hang, not a flake.
function collectExit(child, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGKILL')
      } catch {
        // already gone
      }
      resolve(stderr ? `timed out after ${timeoutMs}ms: ${stderr}` : `timed out after ${timeoutMs}ms (no stderr)`)
    }, timeoutMs)
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(status === 0 ? '' : stderr || `exit ${status}`)
    })
  })
}

// K1a-3: the device-link store (install claim — the reconnect credential) is
// written through one bare rename. A scanner briefly holding the temp file
// makes rename answer EPERM and rotate-token's already-succeeded server-side
// rotation is lost on disk. Same bounded retry as the config write.
test('writeDeviceLink retries a busy rename of the store', () => {
  const files = new Map()
  const realRename = (from, to) => {
    files.set(to, files.get(from))
    files.delete(from)
  }
  let attempts = 0
  const path = '/home/user/.tokenboard/device-link.json'
  const fs = {
    mkdirSync() {},
    existsSync(p) {
      return files.has(p)
    },
    readFileSync(p) {
      return files.get(p)
    },
    writeFileSync(p, value) {
      files.set(p, value)
    },
    chmodSync() {},
    rmSync(p) {
      files.delete(p)
    },
    renameSync(from, to) {
      attempts += 1
      if (attempts === 1) {
        const error = new Error('EPERM')
        error.code = 'EPERM'
        throw error
      }
      realRename(from, to)
    }
  }

  // Explicit `path` like the neighbouring fixture tests: without it
  // `writeDeviceLink` derives the store path with the platform's `join`,
  // which on Windows yields `\\home\\user\\...` and no longer matches the
  // map keys these assertions use (the CI root cause — the retry itself
  // worked, the store landed under the win32 spelling).
  writeDeviceLink(
    {
      serverOrigin: 'https://tokenboard.example',
      deviceId: 'dev_1',
      installationId: 'inst_1',
      installClaim: 'claim-1'
    },
    { configDir: '/home/user/.tokenboard', path, fs }
  )

  assert.equal(attempts, 2, 'a transient EPERM must be retried once, not fatal')
  assert.ok(files.has(path), 'the store must land after the retried rename')
  assert.deepEqual(
    [...files.keys()].filter((name) => name.includes('.tmp-')),
    [],
    'no temp file may survive a successful write'
  )
})

test('writeDeviceLink gives up after the bounded retries with the error visible', () => {
  const files = new Map()
  const storePath = '/home/user/.tokenboard/device-link.json'
  let attempts = 0
  const fs = {
    mkdirSync() {},
    existsSync(p) {
      return files.has(p)
    },
    readFileSync(p) {
      return files.get(p)
    },
    writeFileSync(p, value) {
      files.set(p, value)
    },
    chmodSync() {},
    rmSync(p) {
      files.delete(p)
    },
    renameSync() {
      attempts += 1
      const error = new Error('EPERM')
      error.code = 'EPERM'
      throw error
    }
  }

  assert.throws(
    () =>
      writeDeviceLink(
        {
          serverOrigin: 'https://tokenboard.example',
          deviceId: 'dev_1',
          installationId: 'inst_1',
          installClaim: 'claim-1'
        },
        // explicit path (same Windows-join rationale as the retry case above)
        { configDir: '/home/user/.tokenboard', path: storePath, fs }
      ),
    /EPERM/
  )
  assert.equal(attempts, 4, 'exactly one attempt plus the three backoff retries, then the error propagates')
  assert.ok(!files.has(storePath), 'a failed rename must not publish a store')
  assert.ok(!files.has('/home/user/.tokenboard/config.json'), 'no config write belongs to this fs-seam path')
  assert.deepEqual(
    [...files.keys()].filter((name) => name.includes('.tmp-')),
    [],
    'the temp file must be cleaned up when the rename fails'
  )
})

// K1a-4: `createPairingCodeFromDeviceLink` reads the link without the lock,
// spends up to 15s on the network, and writes back what it read. A
// rotate-token that completed inside that window already published a new
// deviceId/installationId under the lock; the reconnect's write-back (which
// only ever rotates the installClaim it got from the server) must not stomp
// those values back to the stale snapshot. `updateOnly` re-reads the store
// inside the lock and refreshes only the named fields.
test('writeDeviceLink updateOnly keeps fields it did not rotate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-device-link-updateonly-'))
  try {
    writeDeviceLink(
      {
        serverOrigin: 'https://tokenboard.example',
        deviceId: 'device-rotated',
        installationId: 'installation-rotated',
        installClaim: 'claim-old'
      },
      { configDir: root }
    )

    writeDeviceLink(
      {
        serverOrigin: 'https://tokenboard.example',
        deviceId: 'device-snapshot-stale',
        installationId: 'installation-snapshot-stale',
        installClaim: 'claim-refreshed'
      },
      { configDir: root, updateOnly: ['installClaim'] }
    )

    const stored = readDeviceLink({ configDir: root, serverOrigin: 'https://tokenboard.example' })
    assert.equal(stored.deviceId, 'device-rotated', 'a rotated deviceId must survive an installClaim-only refresh')
    assert.equal(
      stored.installationId,
      'installation-rotated',
      'a rotated installationId must survive an installClaim-only refresh'
    )
    assert.equal(stored.installClaim, 'claim-refreshed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('writeDeviceLink updateOnly writes the whole link when no entry exists yet', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-device-link-updateonly-new-'))
  try {
    writeDeviceLink(
      {
        serverOrigin: 'https://tokenboard.example',
        deviceId: 'dev_first',
        installationId: 'inst_first',
        installClaim: 'claim_first'
      },
      { configDir: root, updateOnly: ['installClaim'] }
    )
    const stored = readDeviceLink({ configDir: root, serverOrigin: 'https://tokenboard.example' })
    assert.deepEqual(stored, {
      version: 1,
      serverOrigin: 'https://tokenboard.example',
      deviceId: 'dev_first',
      installationId: 'inst_first',
      installClaim: 'claim_first'
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// P2-1: `updateOnly` merged the un-rotated fields from the STORE mirror,
// then wrote that merge back into config.json — the file `readDeviceLink`
// treats as canonical. rotate-token writes config first and the store second,
// so a failed store rename (exactly the K1a-3 busy-rename shape) leaves
// "config new, store old" permanently, and the next reconnect would downgrade
// config.json back to the store's stale device identity while the upload
// token still belongs to the rotated device row. The merge base is now the
// canonical link read INSIDE the lock: config wins where both exist, and the
// diverged mirror converges to it instead of overwriting it.
test('writeDeviceLink updateOnly merges against the canonical config when it diverges from the store', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-device-link-canonical-merge-'))
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  process.env.TOKENBOARD_CONFIG_DIR = root
  try {
    writeConfig({
      activeServer: 'https://tokenboard.example',
      servers: {
        'https://tokenboard.example': {
          endpoint: 'https://tokenboard.example/api/v1/ingest',
          uploadToken: 'token-new',
          deviceId: 'device-new',
          installationId: 'installation-new',
          installClaim: 'claim-old'
        }
      }
    })
    await writeFile(
      deviceLinkPath(root),
      `${JSON.stringify({
        version: 2,
        servers: {
          'https://tokenboard.example': {
            deviceId: 'device-stale-mirror',
            installationId: 'installation-stale-mirror',
            installClaim: 'claim-stale'
          }
        }
      })}\n`,
      { mode: 0o600 }
    )

    writeDeviceLink(
      {
        serverOrigin: 'https://tokenboard.example',
        deviceId: 'device-snapshot',
        installationId: 'installation-snapshot',
        installClaim: 'claim-fresh'
      },
      { updateOnly: ['installClaim'] }
    )

    const profile = readConfig().servers['https://tokenboard.example']
    assert.equal(profile.deviceId, 'device-new', 'the write-back may not downgrade config.json to the stale mirror')
    assert.equal(
      profile.installationId,
      'installation-new',
      'the write-back may not downgrade config.json to the stale mirror'
    )
    assert.equal(profile.installClaim, 'claim-fresh')
    assert.equal(profile.uploadToken, 'token-new')
    const stored = JSON.parse(await readFile(deviceLinkPath(root), 'utf8')).servers['https://tokenboard.example']
    assert.equal(stored.deviceId, 'device-new', 'the mirror must converge to the canonical identity')
    assert.equal(stored.installClaim, 'claim-fresh')
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    await rm(root, { recursive: true, force: true })
  }
})

// P3-5: `resolveUpdateOnly` fail-closes on malformed requests, and it is the
// only thing keeping `serverOrigin` — the store's map key — out of the
// writable field set; naming it would let a write re-key the entry onto a
// different origin (`effective.serverOrigin` is where the row lands).
test('writeDeviceLink refuses malformed updateOnly requests', () => {
  const files = new Map()
  const fs = {
    mkdirSync() {},
    existsSync(p) {
      return files.has(p)
    },
    readFileSync(p) {
      return files.get(p)
    },
    writeFileSync(p, value) {
      files.set(p, value)
    },
    chmodSync() {},
    renameSync(from, to) {
      files.set(to, files.get(from))
      files.delete(from)
    },
    rmSync(p) {
      files.delete(p)
    }
  }
  const link = {
    serverOrigin: 'https://tokenboard.example',
    deviceId: 'dev_1',
    installationId: 'inst_1',
    installClaim: 'claim-1'
  }

  assert.throws(() => writeDeviceLink(link, { configDir: '/home/user/.tokenboard', fs, updateOnly: [] }), /non-empty/)
  assert.throws(
    () => writeDeviceLink(link, { configDir: '/home/user/.tokenboard', fs, updateOnly: 'installClaim' }),
    /non-empty/
  )
  assert.throws(
    () => writeDeviceLink(link, { configDir: '/home/user/.tokenboard', fs, updateOnly: ['serverOrigin'] }),
    /updateOnly field: serverOrigin/
  )
  assert.throws(
    () => writeDeviceLink(link, { configDir: '/home/user/.tokenboard', fs, updateOnly: ['deviceId', 'bogus'] }),
    /updateOnly field: bogus/
  )
})

// P3-4: this wave added `rename-with-retry.mjs` as the shared module, but
// `client-binary.mjs` keeps its own private twin (that file is outside this
// wave's boundary), and the review confirmed both bodies byte-identical
// today. "Keep the two in step when either changes" is a comment; the guard
// below is the gate. It pins the busy-error set and the retry schedule
// against drift between the two implementations.
test('the rename-with-retry module matches the client-binary twin', async () => {
  const [moduleSource, binarySource] = await Promise.all([
    readFile(new URL('./rename-with-retry.mjs', import.meta.url), 'utf8'),
    readFile(new URL('./client-binary.mjs', import.meta.url), 'utf8')
  ])

  const normalize = (text) =>
    text
      .replace(/^export /gm, '')
      // A1 (r3): strip comments before comparing. This repo's own style is to
      // annotate the twin implementations with "keep in step" notes, and a
      // pure doc-comment on one side must not read as divergence — the guard
      // is code-sensitive, not comment-sensitive. None of the compared bodies
      // or the delay table contain a `//` or `/*` inside a string literal, so
      // the strip cannot eat real code.
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/[^\n]*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()

  const grabFunction = (source, name, file) => {
    const start = source.indexOf(`function ${name}(`)
    assert.notEqual(start, -1, `${file}: renameWithRetry twin ${name} is gone`)
    const end = source.indexOf('\n}', start)
    assert.notEqual(end, -1, `${file}: could not find the end of ${name}`)
    return source.slice(start, end + 2)
  }

  const moduleDelays = /const renameRetryDelaysMs = (\[[^\]]*\])/.exec(moduleSource)
  const binaryDelays = /const renameRetryDelaysMs = (\[[^\]]*\])/.exec(binarySource)
  assert.ok(moduleDelays && binaryDelays, 'both files must keep a renameRetryDelaysMs table')
  assert.equal(
    normalize(moduleDelays[1]),
    normalize(binaryDelays[1]),
    'the retry delay schedules diverged between rename-with-retry.mjs and client-binary.mjs'
  )
  assert.deepEqual(JSON.parse(moduleDelays[1].replace(/,\s*$/, '')), [50, 150, 400])

  // P3-A: the backoff actually sleeps. The sleep is pinned structurally rather
  // than by a fake clock: `renameWithRetry` calls `sleepSync(delayMs)` per
  // retry (body comparison below) and `sleepSync` itself must be an
  // `Atomics.wait` (also compared), so the total bounded backoff is the delay
  // table's sum — asserted here. A timing-injectable `sleep` seam was
  // deliberately NOT added to `renameWithRetry`: it would make the twin bodies
  // differ by construction and weaken this very byte-comparison guard, and a
  // real-clock measurement is what "avoid flaky" rules out.
  const totalBackoffMs = JSON.parse(moduleDelays[1].replace(/,\s*$/, '')).reduce((sum, ms) => sum + ms, 0)
  assert.ok(
    totalBackoffMs >= 600,
    `the retry schedule must afford at least a 600ms total backoff, got ${totalBackoffMs}ms`
  )

  for (const name of ['isBusyRenameError', 'renameWithRetry', 'sleepSync']) {
    assert.equal(
      normalize(grabFunction(moduleSource, name, 'rename-with-retry.mjs')),
      normalize(grabFunction(binarySource, name, 'client-binary.mjs')),
      `the ${name} body diverged between rename-with-retry.mjs and client-binary.mjs`
    )
  }
  assert.match(normalize(grabFunction(moduleSource, 'sleepSync', 'rename-with-retry.mjs')), /Atomics\.wait\(/)
})

// P3-4 behavior halves the review flagged as unpinned: EBUSY must retry like
// EPERM, and a non-busy error (ENOENT — someone deleted the temp out from
// under us) must surface after exactly one attempt, never burned through
// four, never falling back to a direct write.
test('rename retries treat EBUSY as busy and pass non-busy errors straight through', () => {
  const files = new Map()
  const attempts = []
  const fs = {
    mkdirSync() {},
    existsSync(p) {
      return files.has(p)
    },
    readFileSync(p) {
      return files.get(p)
    },
    writeFileSync(p, value) {
      files.set(p, value)
    },
    chmodSync() {},
    rmSync(p) {
      files.delete(p)
    },
    renameSync(from, to) {
      attempts.push(1)
      if (attempts.length === 1) {
        const error = new Error('EBUSY')
        error.code = 'EBUSY'
        throw error
      }
      files.set(to, files.get(from))
      files.delete(from)
    }
  }

  const storePath = '/home/user/.tokenboard/device-link.json'
  writeDeviceLink(
    {
      serverOrigin: 'https://tokenboard.example',
      deviceId: 'dev_1',
      installationId: 'inst_1',
      installClaim: 'claim-1'
    },
    { configDir: '/home/user/.tokenboard', path: storePath, fs }
  )
  assert.equal(attempts.length, 2, 'EBUSY is a busy error and must be retried')
  assert.ok(files.has(storePath))

  attempts.length = 0
  files.clear()
  fs.renameSync = (from, to) => {
    attempts.push(1)
    const error = new Error('ENOENT')
    error.code = 'ENOENT'
    throw error
  }
  assert.throws(
    () =>
      writeDeviceLink(
        {
          serverOrigin: 'https://tokenboard.example',
          deviceId: 'dev_2',
          installationId: 'inst_2',
          installClaim: 'claim-2'
        },
        { configDir: '/home/user/.tokenboard', fs }
      ),
    /ENOENT/
  )
  assert.equal(attempts.length, 1, 'a non-busy error must not be retried')
  assert.deepEqual(
    [...files.keys()].filter((name) => name.includes('.tmp-')),
    [],
    'the temp file is cleaned up when a non-busy rename error surfaces'
  )
})
