import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import test from 'node:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { homedir } from 'node:os'
import { join, parse } from 'node:path'
import {
  cleanStateDirPath,
  mergeConfig,
  normalizeActiveServerConfig,
  normalizeRoutingLedgerBudgetMs,
  parseArgs,
  readClientType,
  readPerSource,
  resolveClientForSource,
  resolveStateDir,
  readConfig,
  serverOriginFromEndpoint,
  stripUtf8Bom,
  withServerProfile,
  writeConfig
} from './config.mjs'
import { credentialsLockPath, withCredentialsLock } from './credentials-lock.mjs'

test('parseArgs accepts the --key=value spelling the project writes into hooks', () => {
  // The hook installers write `--source=codex` into every Codex config, so that
  // exact spelling has to work when a user copies it into sync.mjs. Read as a
  // bare key it would become a flag named `source=codex` no reader consults,
  // silently downgrading `--mode=preview` to a real upload.
  assert.deepEqual(parseArgs(['--mode=preview']), { mode: 'preview' })
  assert.deepEqual(parseArgs(['--source=codex']), { source: 'codex' })
  // A value containing `=` keeps everything after the first separator.
  assert.deepEqual(parseArgs(['--until=2026-10-01T00:00:00Z']), { until: '2026-10-01T00:00:00Z' })
  assert.deepEqual(parseArgs(['--endpoint=https://h/p?a=b']), { endpoint: 'https://h/p?a=b' })
  // An empty inline value is present-but-empty, not absent.
  assert.deepEqual(parseArgs(['--source=']), { source: '' })
})

test('parseArgs keeps the space-separated and boolean forms', () => {
  assert.deepEqual(parseArgs(['--source', 'codex']), { source: 'codex' })
  assert.deepEqual(parseArgs(['--scheduled']), { scheduled: true })
  assert.deepEqual(parseArgs(['--mode=preview', '--source', 'codex', '--scheduled']), {
    mode: 'preview',
    source: 'codex',
    scheduled: true
  })
  // A bare positional is not a flag.
  assert.deepEqual(parseArgs(['preview']), {})
})

test('parseArgs normalizes inline boolean flags instead of leaving them strings', () => {
  // Readers compare with `=== true`, so a string here would fail open:
  // `--hook=true` would upgrade and reach the network, `--skip-upgrade=false`
  // would skip. Boolean flags accept the inline true/false spelling too.
  assert.deepEqual(parseArgs(['--hook=true']), { hook: true })
  assert.deepEqual(parseArgs(['--skip-upgrade=1']), { 'skip-upgrade': true })
  assert.deepEqual(parseArgs(['--scheduled=false']), { scheduled: false })
  assert.throws(() => parseArgs(['--hook=yes']), /--hook expects true or false/)
})

test('parseArgs normalizes the spaced boolean spelling too', () => {
  // `--hook true` is what a shell user types; a string value would fail the
  // same `=== true` readers the inline form protects.
  assert.deepEqual(parseArgs(['--hook', 'true']), { hook: true })
  assert.deepEqual(parseArgs(['--skip-upgrade', 'false']), { 'skip-upgrade': false })
  assert.throws(() => parseArgs(['--scheduled', 'sometimes']), /--scheduled expects true or false/)
})

test('resolveStateDir mirrors the Go precedence and trims the value', () => {
  // `node:path` is the platform's implementation, and so is Go's filepath.Clean: on Windows a
  // `/state` value normalizes to `\state` on both sides. Build the expected values the same
  // way instead of hardcoding the POSIX spelling, which would fail the Windows CI job.
  const stateDir = join('/', 'state')
  const configDir = join('/', 'config')
  // state.ResolveDir trims before deciding; a value with surrounding spaces
  // otherwise made the skill and the Go client lock different directories.
  assert.equal(resolveStateDir({ TOKENBOARD_STATE_DIR: ' /state ' }), stateDir)
  assert.equal(
    resolveStateDir({ TOKENBOARD_STATE_DIR: '   ', TOKENBOARD_CONFIG_DIR: '/config' }),
    configDir,
    'a blank state dir must fall through to the config dir, as Go does'
  )
  assert.equal(resolveStateDir({ TOKENBOARD_CONFIG_DIR: ' /config ' }), configDir)
  assert.equal(resolveStateDir({}), join(homedir(), '.tokenboard'), 'neither variable set falls back to ~/.tokenboard')
  // The returned value is cleaned like Go's filepath.Clean: a trailing separator or a
  // trailing `.` segment would let a symlinked directory slip past the lstat check that
  // exists to refuse it, in whichever module writes into the directory first.
  assert.equal(resolveStateDir({ TOKENBOARD_STATE_DIR: `${stateDir}/` }), stateDir)
  assert.equal(resolveStateDir({ TOKENBOARD_STATE_DIR: `${stateDir}/.` }), stateDir)
  assert.equal(
    resolveStateDir({ TOKENBOARD_STATE_DIR: `${stateDir}/./nested//` }),
    join(stateDir, 'nested'),
    'interior `.` and doubled separators collapse the way filepath.Clean does'
  )
})

test('cleanStateDirPath matches Go filepath.Clean without touching legal POSIX names', () => {
  // Platform-built expectations: on Windows normalize('/state') is `\state`, exactly what
  // filepath.Clean('/state') returns there.
  const state = join('/', 'state')
  const root = parse(state).root
  assert.equal(cleanStateDirPath(state), state)
  assert.equal(cleanStateDirPath(`${state}/`), state)
  assert.equal(cleanStateDirPath(`${state}//`), state)
  assert.equal(cleanStateDirPath(`${state}/.`), state)
  assert.equal(cleanStateDirPath(`${state}/./`), state)
  assert.equal(cleanStateDirPath(root), root, 'the filesystem root keeps its separator')
  assert.equal(cleanStateDirPath('.'), '.')
  assert.equal(cleanStateDirPath('state/../other'), 'other', 'a `..` segment collapses like filepath.Clean')
  assert.equal(cleanStateDirPath(''), '')
  if (process.platform !== 'win32') {
    // POSIX treats a backslash as an ordinary filename character; trimming it would lstat a
    // different path than Go's filepath.Clean inspects.
    assert.equal(cleanStateDirPath('/tmp/state\\'), '/tmp/state\\')
  } else {
    assert.equal(cleanStateDirPath('C:\\state\\'), 'C:\\state')
    assert.equal(cleanStateDirPath('C:\\state\\.'), 'C:\\state')
    assert.equal(cleanStateDirPath('C:\\'), 'C:\\')
  }
})

test('readClientType defaults to binary; recorded config and explicit git still win', () => {
  assert.equal(readClientType({ flags: {}, env: {}, config: {} }), 'binary')
  assert.equal(readClientType({ flags: {}, env: {}, config: { clientType: 'git' } }), 'git')
  assert.equal(readClientType({ flags: {}, env: {}, config: { clientType: 'binary' } }), 'binary')
  assert.equal(readClientType({ flags: { client: 'binary' }, env: {}, config: {} }), 'binary')
  assert.equal(readClientType({ flags: {}, env: { TOKENBOARD_CLIENT: 'binary' }, config: {} }), 'binary')
})

test('readClientType prefers the flag over the environment and the config', () => {
  assert.equal(
    readClientType({
      flags: { client: 'git' },
      env: { TOKENBOARD_CLIENT: 'binary' },
      config: { clientType: 'binary' }
    }),
    'git'
  )
})

test('readClientType refuses an unknown value instead of silently running git', () => {
  assert.throws(
    () => readClientType({ flags: {}, env: {}, config: { clientType: 'cargo' } }),
    /Unsupported client type/
  )
  assert.throws(() => readClientType({ flags: { client: 'true' }, env: {}, config: {} }), /Unsupported client type/)
})

test('strips UTF-8 BOM before parsing config content', () => {
  const parsed = JSON.parse(stripUtf8Bom('\ufeff{"configured":true}'))

  assert.deepEqual(parsed, { configured: true })
})

test('leaves non-BOM config content unchanged', () => {
  const config = '{"configured":true}'

  assert.equal(stripUtf8Bom(config), config)
})

test('rejects config replacement after credentials lock ownership is lost', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-lock-fence-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory
  try {
    assert.throws(
      () =>
        withCredentialsLock(directory, () => {
          writeFileSync(credentialsLockPath(directory), JSON.stringify({ pid: process.pid, token: 'replacement' }))
          writeConfig({ activeServer: 'https://tokenboard.example', servers: {} })
        }),
      /credentials lock ownership changed before write/
    )
    assert.equal(statSync(join(directory, 'config.json'), { throwIfNoEntry: false }), undefined)
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    rmSync(directory, { recursive: true, force: true })
  }
})

test('extracts server origin from ingest endpoint', () => {
  assert.equal(
    serverOriginFromEndpoint('https://tokenboard.example.com/api/v1/ingest'),
    'https://tokenboard.example.com'
  )
})

test('writes active server profile while preserving other server credentials', () => {
  const config = withServerProfile(
    {
      activeServer: 'https://prod.example.com',
      servers: {
        'https://prod.example.com': {
          endpoint: 'https://prod.example.com/api/v1/ingest',
          uploadToken: 'prod-token',
          deviceId: 'dev_prod',
          installationId: 'inst_prod',
          timezone: 'UTC'
        }
      }
    },
    'https://private.example.com',
    {
      endpoint: 'https://private.example.com/api/v1/ingest',
      uploadToken: 'private-token',
      deviceId: 'dev_private',
      installationId: 'inst_private',
      timezone: 'Asia/Shanghai'
    }
  )

  assert.equal(config.activeServer, 'https://private.example.com')
  assert.equal(config.uploadToken, 'private-token')
  assert.equal(config.installationId, 'inst_private')
  assert.equal(config.servers['https://prod.example.com'].uploadToken, 'prod-token')
})

test('migrates legacy root credentials before activating another server profile', () => {
  const config = withServerProfile(
    {
      endpoint: 'https://prod.example.com/api/v1/ingest',
      uploadToken: 'prod-token',
      deviceId: 'dev_prod',
      installationId: 'inst_prod',
      repoUrl: 'https://github.com/example/prod.git',
      repoRef: 'prod-branch'
    },
    'https://private.example.com',
    {
      endpoint: 'https://private.example.com/api/v1/ingest',
      uploadToken: 'private-token',
      deviceId: 'dev_private',
      installationId: 'inst_private'
    }
  )

  assert.equal(config.activeServer, 'https://private.example.com')
  assert.equal(config.uploadToken, 'private-token')
  assert.equal(config.servers['https://prod.example.com'].uploadToken, 'prod-token')
  assert.equal(config.servers['https://prod.example.com'].deviceId, 'dev_prod')
  assert.equal(config.servers['https://prod.example.com'].repoUrl, 'https://github.com/example/prod.git')
  assert.equal(config.servers['https://prod.example.com'].repoRef, 'prod-branch')
  assert.equal(config.servers['https://private.example.com'].uploadToken, 'private-token')
})

test('normalizes config by mirroring the active server profile', () => {
  const config = normalizeActiveServerConfig({
    activeServer: 'https://prod.example.com',
    servers: {
      'https://prod.example.com': {
        endpoint: 'https://prod.example.com/api/v1/ingest',
        uploadToken: 'prod-token',
        deviceId: 'dev_prod',
        installationId: 'inst_prod',
        timezone: 'UTC'
      }
    },
    endpoint: 'https://stale.example.com/api/v1/ingest',
    uploadToken: 'stale-token'
  })

  assert.equal(config.endpoint, 'https://prod.example.com/api/v1/ingest')
  assert.equal(config.uploadToken, 'prod-token')
  assert.equal(config.installationId, 'inst_prod')
})

// Switching a release feed back to the default needs removal: `mergeConfig` preserves
// anything a patch does not mention, so recording nothing would keep resolving the old
// override forever. Removals are allow-listed — a patch must not be able to delete
// credentials or endpoints.
// `existsSync` answers false for a file under an unreadable directory, so a permission
// problem used to be reported as "config not found" and callers silently used defaults.
test(
  'readConfig reports a permission problem instead of a missing config',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 },
  () => {
    const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
    const parent = mkdtempSync(join(tmpdir(), 'tokenboard-config-denied-'))
    const directory = join(parent, 'config')
    mkdirSync(directory)
    writeFileSync(join(directory, 'config.json'), '{}')
    chmodSync(directory, 0o000)
    process.env.TOKENBOARD_CONFIG_DIR = directory

    try {
      assert.throws(
        () => readConfig(),
        (error) => {
          assert.equal(error.code, 'EACCES')
          assert.equal(String(error.message).includes('config not found'), false)
          return true
        }
      )
    } finally {
      chmodSync(directory, 0o700)
      if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
      else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
      rmSync(parent, { recursive: true, force: true })
    }
  }
)

test('mergeConfig removes an allow-listed override on request', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory

  try {
    writeConfig({
      releaseRepo: 'other/TokenBoard',
      releaseBaseUrl: 'https://github.example',
      deviceId: 'dev_keep'
    })

    const next = mergeConfig({ clientType: 'binary' }, { remove: ['releaseRepo', 'releaseBaseUrl'] })

    assert.equal(next.releaseRepo, undefined)
    assert.equal(next.releaseBaseUrl, undefined)
    assert.equal(next.clientType, 'binary')
    assert.equal(next.deviceId, 'dev_keep')
    const stored = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'))
    assert.equal(stored.releaseRepo, undefined)
    assert.equal(stored.deviceId, 'dev_keep')
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    rmSync(directory, { recursive: true, force: true })
  }
})

test('mergeConfig removal touches only the root override, not server profiles', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory

  try {
    writeConfig({
      activeServer: 'https://prod.example.com',
      servers: {
        'https://prod.example.com': {
          endpoint: 'https://prod.example.com/api/v1/ingest',
          uploadToken: 'prod-token',
          clientType: 'binary'
        }
      },
      releaseRepo: 'other/TokenBoard',
      releaseBaseUrl: 'https://github.example'
    })

    const next = mergeConfig({}, { remove: ['releaseRepo', 'releaseBaseUrl'] })

    assert.equal(next.releaseRepo, undefined)
    assert.equal(next.releaseBaseUrl, undefined)
    assert.equal(next.servers['https://prod.example.com'].endpoint, 'https://prod.example.com/api/v1/ingest')
    assert.equal(next.servers['https://prod.example.com'].uploadToken, 'prod-token')
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    rmSync(directory, { recursive: true, force: true })
  }
})

test('mergeConfig applies removals on the lockHeld path too', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory

  try {
    writeConfig({ releaseRepo: 'other/TokenBoard', deviceId: 'dev_keep' })

    const next = mergeConfig({ clientType: 'binary' }, { remove: ['releaseRepo'], lockHeld: true })

    assert.equal(next.releaseRepo, undefined)
    assert.equal(next.clientType, 'binary')
    assert.equal(next.deviceId, 'dev_keep')
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    rmSync(directory, { recursive: true, force: true })
  }
})

test('mergeConfig refuses removals outside the allow-list', () => {
  assert.throws(() => mergeConfig({}, { remove: ['uploadToken'] }), /cannot remove uploadToken/)
  assert.throws(() => mergeConfig({}, { remove: 'releaseRepo' }), /must be an array/)
})

test('mergeConfig updates the active server profile as well as the mirrored root fields', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory

  try {
    writeConfig({
      activeServer: 'https://prod.example.com',
      servers: {
        'https://prod.example.com': {
          endpoint: 'https://prod.example.com/api/v1/ingest',
          uploadToken: 'prod-token',
          collectorDir: '/old/collector',
          repoUrl: 'https://github.com/example/old.git',
          repoRef: 'old-branch'
        },
        'https://private.example.com': {
          endpoint: 'https://private.example.com/api/v1/ingest',
          uploadToken: 'private-token',
          collectorDir: '/private/collector'
        }
      },
      endpoint: 'https://stale.example.com/api/v1/ingest',
      uploadToken: 'stale-token'
    })

    mergeConfig({
      collectorDir: '/new/collector',
      repoUrl: 'https://github.com/example/new.git',
      repoRef: 'new-branch',
      packageManager: 'pnpm',
      servers: {
        'https://private.example.com': {
          collectorDir: '/private/new-collector'
        }
      }
    })

    const raw = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'))
    assert.equal(raw.collectorDir, '/new/collector')
    assert.equal(raw.servers['https://prod.example.com'].collectorDir, '/new/collector')
    assert.equal(raw.servers['https://prod.example.com'].repoUrl, 'https://github.com/example/new.git')
    assert.equal(raw.servers['https://prod.example.com'].repoRef, 'new-branch')
    assert.equal(raw.servers['https://private.example.com'].uploadToken, 'private-token')
    assert.equal(raw.servers['https://private.example.com'].collectorDir, '/private/new-collector')

    const normalized = readConfig()
    assert.equal(normalized.collectorDir, '/new/collector')
    assert.equal(normalized.repoUrl, 'https://github.com/example/new.git')
    assert.equal(normalized.repoRef, 'new-branch')
  } finally {
    if (previousConfigDir === undefined) {
      delete process.env.TOKENBOARD_CONFIG_DIR
    } else {
      process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    }
    rmSync(directory, { recursive: true, force: true })
  }
})

test('mergeConfig can switch active server without overwriting the previous profile', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-switch-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory

  try {
    writeConfig({
      activeServer: 'https://prod.example.com',
      servers: {
        'https://prod.example.com': {
          endpoint: 'https://prod.example.com/api/v1/ingest',
          uploadToken: 'prod-token',
          collectorDir: '/prod/collector'
        },
        'https://private.example.com': {
          endpoint: 'https://private.example.com/api/v1/ingest',
          uploadToken: 'private-token',
          collectorDir: '/private/collector'
        }
      },
      endpoint: 'https://prod.example.com/api/v1/ingest',
      uploadToken: 'prod-token'
    })

    mergeConfig({
      activeServer: 'https://private.example.com',
      uploadToken: 'private-new-token',
      repoUrl: 'https://github.com/example/private.git',
      servers: {
        'https://private.example.com': {
          collectorDir: '/private/new-collector'
        }
      }
    })

    const raw = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'))
    assert.equal(raw.activeServer, 'https://private.example.com')
    assert.equal(raw.uploadToken, 'private-new-token')
    assert.equal(raw.repoUrl, 'https://github.com/example/private.git')
    assert.equal(raw.servers['https://private.example.com'].uploadToken, 'private-new-token')
    assert.equal(raw.servers['https://private.example.com'].collectorDir, '/private/new-collector')
    assert.equal(raw.servers['https://private.example.com'].repoUrl, 'https://github.com/example/private.git')
    assert.equal(raw.servers['https://prod.example.com'].uploadToken, 'prod-token')
    assert.equal(raw.servers['https://prod.example.com'].collectorDir, '/prod/collector')

    const normalized = readConfig()
    assert.equal(normalized.activeServer, 'https://private.example.com')
    assert.equal(normalized.uploadToken, 'private-new-token')
    assert.equal(normalized.collectorDir, '/private/new-collector')
  } finally {
    if (previousConfigDir === undefined) {
      delete process.env.TOKENBOARD_CONFIG_DIR
    } else {
      process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    }
    rmSync(directory, { recursive: true, force: true })
  }
})

test('mergeConfig does not mirror stale profile fields when switching servers', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-switch-clean-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory

  try {
    writeConfig({
      activeServer: 'https://prod.example.com',
      servers: {
        'https://prod.example.com': {
          endpoint: 'https://prod.example.com/api/v1/ingest',
          uploadToken: 'prod-token',
          collectorDir: '/prod/collector',
          repoUrl: 'https://github.com/example/prod.git',
          repoRef: 'prod-branch',
          scheduleTimes: ['09:00'],
          updatedAt: '2026-06-30T10:00:00.000Z'
        },
        'https://private.example.com': {
          endpoint: 'https://private.example.com/api/v1/ingest',
          uploadToken: 'private-token'
        }
      },
      endpoint: 'https://prod.example.com/api/v1/ingest',
      uploadToken: 'prod-token',
      collectorDir: '/prod/collector',
      repoUrl: 'https://github.com/example/prod.git',
      repoRef: 'prod-branch',
      source: 'all',
      packageManager: 'bun',
      scheduleTimes: ['09:00'],
      createdAt: '2026-06-29T10:00:00.000Z',
      updatedAt: '2026-06-30T10:00:00.000Z'
    })

    mergeConfig({
      activeServer: 'https://private.example.com',
      uploadToken: 'private-new-token'
    })

    const raw = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'))
    assert.equal(raw.activeServer, 'https://private.example.com')
    assert.equal(raw.uploadToken, 'private-new-token')
    assert.equal(raw.repoUrl, undefined)
    assert.equal(raw.repoRef, undefined)
    assert.equal(raw.collectorDir, undefined)
    assert.equal(raw.source, undefined)
    assert.equal(raw.packageManager, undefined)
    assert.equal(raw.scheduleTimes, undefined)
    assert.equal(raw.createdAt, undefined)
    assert.equal(raw.updatedAt, undefined)
    assert.equal(raw.servers['https://private.example.com'].repoUrl, undefined)
    assert.equal(raw.servers['https://prod.example.com'].repoUrl, 'https://github.com/example/prod.git')

    const normalized = readConfig()
    assert.equal(normalized.uploadToken, 'private-new-token')
    assert.equal(normalized.repoUrl, undefined)
    assert.equal(normalized.repoRef, undefined)
    assert.equal(normalized.collectorDir, undefined)
    assert.equal(normalized.source, undefined)
    assert.equal(normalized.packageManager, undefined)
    assert.equal(normalized.scheduleTimes, undefined)
  } finally {
    if (previousConfigDir === undefined) {
      delete process.env.TOKENBOARD_CONFIG_DIR
    } else {
      process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    }
    rmSync(directory, { recursive: true, force: true })
  }
})

test('mergeConfig keeps global fields outside server profiles across switches', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-global-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory

  try {
    writeConfig({
      activeServer: 'https://prod.example.com',
      globalFlag: 'initial',
      servers: {
        'https://prod.example.com': {
          endpoint: 'https://prod.example.com/api/v1/ingest',
          uploadToken: 'prod-token'
        },
        'https://private.example.com': {
          endpoint: 'https://private.example.com/api/v1/ingest',
          uploadToken: 'private-token'
        }
      }
    })

    mergeConfig({ globalFlag: 'prod-global' })
    let raw = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'))
    assert.equal(raw.globalFlag, 'prod-global')
    assert.equal(raw.servers['https://prod.example.com'].globalFlag, undefined)

    mergeConfig({ activeServer: 'https://private.example.com' })
    mergeConfig({ globalFlag: 'private-global' })
    raw = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'))
    assert.equal(raw.globalFlag, 'private-global')
    assert.equal(raw.servers['https://private.example.com'].globalFlag, undefined)

    mergeConfig({ activeServer: 'https://prod.example.com' })
    raw = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'))
    assert.equal(raw.globalFlag, 'private-global')
    assert.equal(raw.servers['https://prod.example.com'].globalFlag, undefined)

    const normalized = readConfig()
    assert.equal(normalized.globalFlag, 'private-global')
    assert.equal(normalized.endpoint, 'https://prod.example.com/api/v1/ingest')
  } finally {
    if (previousConfigDir === undefined) {
      delete process.env.TOKENBOARD_CONFIG_DIR
    } else {
      process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    }
    rmSync(directory, { recursive: true, force: true })
  }
})

test('normalizeActiveServerConfig ignores legacy global fields inside profiles', () => {
  const config = normalizeActiveServerConfig({
    activeServer: 'https://prod.example.com',
    globalFlag: 'root-global',
    servers: {
      'https://prod.example.com': {
        endpoint: 'https://prod.example.com/api/v1/ingest',
        uploadToken: 'prod-token',
        globalFlag: 'stale-profile-global'
      }
    }
  })

  assert.equal(config.endpoint, 'https://prod.example.com/api/v1/ingest')
  assert.equal(config.uploadToken, 'prod-token')
  assert.equal(config.globalFlag, 'root-global')
})

test('withServerProfile does not carry stale root fields to another server', () => {
  const config = withServerProfile(
    {
      activeServer: 'https://prod.example.com',
      endpoint: 'https://prod.example.com/api/v1/ingest',
      uploadToken: 'prod-token',
      collectorDir: '/prod/collector',
      repoUrl: 'https://github.com/example/prod.git',
      repoRef: 'prod-branch',
      source: 'all',
      packageManager: 'bun',
      scheduleTimes: ['09:00'],
      createdAt: '2026-06-29T10:00:00.000Z',
      updatedAt: '2026-06-30T10:00:00.000Z',
      servers: {
        'https://prod.example.com': {
          endpoint: 'https://prod.example.com/api/v1/ingest',
          uploadToken: 'prod-token',
          collectorDir: '/prod/collector',
          repoUrl: 'https://github.com/example/prod.git',
          repoRef: 'prod-branch',
          scheduleTimes: ['09:00'],
          updatedAt: '2026-06-30T10:00:00.000Z'
        }
      }
    },
    'https://private.example.com',
    {
      endpoint: 'https://private.example.com/api/v1/ingest',
      uploadToken: 'private-token'
    }
  )

  assert.equal(config.activeServer, 'https://private.example.com')
  assert.equal(config.endpoint, 'https://private.example.com/api/v1/ingest')
  assert.equal(config.uploadToken, 'private-token')
  assert.equal(config.repoUrl, undefined)
  assert.equal(config.repoRef, undefined)
  assert.equal(config.collectorDir, undefined)
  assert.equal(config.source, undefined)
  assert.equal(config.packageManager, undefined)
  assert.equal(config.scheduleTimes, undefined)
  assert.equal(config.createdAt, undefined)
  assert.equal(config.updatedAt, undefined)
  assert.equal(config.servers['https://prod.example.com'].repoUrl, 'https://github.com/example/prod.git')
})

test('withServerProfile preserves existing fields when setup profile patch omits them', () => {
  const config = withServerProfile(
    {
      activeServer: 'https://private.example.com',
      repoUrl: 'https://github.com/example/private.git',
      repoRef: 'release-branch',
      servers: {
        'https://private.example.com': {
          endpoint: 'https://private.example.com/api/v1/ingest',
          uploadToken: 'old-token',
          repoUrl: 'https://github.com/example/private.git',
          repoRef: 'release-branch'
        }
      }
    },
    'https://private.example.com',
    {
      endpoint: 'https://private.example.com/api/v1/ingest',
      uploadToken: 'new-token',
      repoUrl: undefined,
      repoRef: undefined
    }
  )

  assert.equal(config.uploadToken, 'new-token')
  assert.equal(config.repoUrl, 'https://github.com/example/private.git')
  assert.equal(config.repoRef, 'release-branch')
  assert.equal(config.servers['https://private.example.com'].repoUrl, 'https://github.com/example/private.git')
  assert.equal(config.servers['https://private.example.com'].repoRef, 'release-branch')
})

test('withServerProfile stores only profile-scoped fields', () => {
  const config = withServerProfile(
    {
      activeServer: 'https://prod.example.com',
      globalFlag: 'root-global',
      servers: {
        'https://prod.example.com': {
          endpoint: 'https://prod.example.com/api/v1/ingest',
          uploadToken: 'old-token',
          globalFlag: 'legacy-profile-global'
        }
      }
    },
    'https://prod.example.com',
    {
      endpoint: 'https://prod.example.com/api/v1/ingest',
      uploadToken: 'new-token',
      collectorDir: '/prod/collector',
      globalFlag: 'patch-profile-global'
    }
  )

  assert.equal(config.globalFlag, 'root-global')
  assert.equal(config.collectorDir, '/prod/collector')
  assert.equal(config.servers['https://prod.example.com'].uploadToken, 'new-token')
  assert.equal(config.servers['https://prod.example.com'].collectorDir, '/prod/collector')
  assert.equal(config.servers['https://prod.example.com'].globalFlag, undefined)
})

test('mergeConfig stores only profile-scoped fields from server patches', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-profile-scope-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory

  try {
    writeConfig({
      activeServer: 'https://prod.example.com',
      globalFlag: 'root-global',
      servers: {
        'https://prod.example.com': {
          endpoint: 'https://prod.example.com/api/v1/ingest',
          uploadToken: 'prod-token',
          globalFlag: 'legacy-prod-profile-global'
        },
        'https://private.example.com': {
          endpoint: 'https://private.example.com/api/v1/ingest',
          uploadToken: 'private-token'
        }
      }
    })

    mergeConfig({
      servers: {
        'https://prod.example.com': {
          collectorDir: '/prod/collector',
          globalFlag: 'patch-prod-profile-global'
        },
        'https://private.example.com': {
          collectorDir: '/private/collector',
          globalFlag: 'patch-private-profile-global'
        }
      }
    })

    const raw = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'))
    assert.equal(raw.globalFlag, 'root-global')
    assert.equal(raw.servers['https://prod.example.com'].collectorDir, '/prod/collector')
    assert.equal(raw.servers['https://prod.example.com'].globalFlag, undefined)
    assert.equal(raw.servers['https://private.example.com'].collectorDir, '/private/collector')
    assert.equal(raw.servers['https://private.example.com'].globalFlag, undefined)

    const normalized = readConfig()
    assert.equal(normalized.globalFlag, 'root-global')
    assert.equal(normalized.collectorDir, '/prod/collector')
  } finally {
    if (previousConfigDir === undefined) {
      delete process.env.TOKENBOARD_CONFIG_DIR
    } else {
      process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    }
    rmSync(directory, { recursive: true, force: true })
  }
})

test(
  'writeConfig re-tightens existing config file permissions',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 },
  () => {
    const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
    const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-mode-'))
    process.env.TOKENBOARD_CONFIG_DIR = directory

    try {
      writeConfig({ endpoint: 'https://tokenboard.example/api/v1/ingest' })
      const file = join(directory, 'config.json')
      chmodSync(file, 0o644)
      writeConfig({ endpoint: 'https://tokenboard.example/api/v1/ingest', timezone: 'UTC' })

      assert.equal(statSync(file).mode & 0o777, 0o600)
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.TOKENBOARD_CONFIG_DIR
      } else {
        process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
      }
      rmSync(directory, { recursive: true, force: true })
    }
  }
)

// The directory holds the config file, and `mkdirSync`'s mode applies only when it creates the
// directory — a pre-existing or later-loosened one keeps its own mode. writeConfig tightens it,
// so the token is never left readable by other users on the machine.
test(
  'writeConfig re-tightens an existing config directory',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 },
  () => {
    const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
    const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-dir-mode-'))
    process.env.TOKENBOARD_CONFIG_DIR = directory

    try {
      chmodSync(directory, 0o777)
      writeConfig({ endpoint: 'https://tokenboard.example/api/v1/ingest' })

      assert.equal(statSync(directory).mode & 0o777, 0o700)
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.TOKENBOARD_CONFIG_DIR
      } else {
        process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
      }
      rmSync(directory, { recursive: true, force: true })
    }
  }
)

test('mergeConfig preserves concurrent server profile updates across processes', async () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-concurrent-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory
  try {
    writeConfig({
      activeServer: 'https://base.example.com',
      servers: {
        'https://base.example.com': {
          endpoint: 'https://base.example.com/api/v1/ingest',
          uploadToken: 'base-token'
        }
      }
    })
    const script = [
      "import { mergeConfig } from './config.mjs'",
      'mergeConfig(JSON.parse(process.env.TOKENBOARD_CONFIG_PATCH))'
    ].join('\n')
    const writers = Array.from({ length: 12 }, (_, index) =>
      spawn(process.execPath, ['--input-type=module', '-e', script], {
        cwd: new URL('.', import.meta.url),
        env: {
          ...process.env,
          TOKENBOARD_CONFIG_DIR: directory,
          TOKENBOARD_CONFIG_PATCH: JSON.stringify({
            servers: {
              [`https://server-${index}.example.com`]: {
                endpoint: `https://server-${index}.example.com/api/v1/ingest`,
                uploadToken: `token-${index}`
              }
            }
          })
        },
        stdio: ['ignore', 'ignore', 'pipe']
      })
    )
    const errors = await Promise.all(writers.map((writer) => collectChildExit(writer)))
    assert.deepEqual(errors, Array(12).fill(''))

    const config = readConfig()
    assert.equal(Object.keys(config.servers).length, 13)
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    rmSync(directory, { recursive: true, force: true })
  }
})

test('mergeConfig creates a missing config directory before locking', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const parent = mkdtempSync(join(tmpdir(), 'tokenboard-config-first-write-'))
  const directory = join(parent, 'nested', 'config')
  process.env.TOKENBOARD_CONFIG_DIR = directory
  try {
    mergeConfig({ endpoint: 'https://tokenboard.example/api/v1/ingest' })
    assert.equal(readConfig().endpoint, 'https://tokenboard.example/api/v1/ingest')
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    rmSync(parent, { recursive: true, force: true })
  }
})

function collectChildExit(child, timeoutMs = 30000) {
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

test('readPerSource maps go/ts spellings onto the client types', () => {
  assert.deepEqual(readPerSource({}), {})
  assert.deepEqual(readPerSource({ perSource: { pi: 'go', codex: 'ts' } }), {
    pi: 'binary',
    codex: 'git'
  })
  assert.deepEqual(readPerSource({ perSource: { pi: 'binary', codex: 'git' } }), {
    pi: 'binary',
    codex: 'git'
  })
})

test('readPerSource fails closed on a malformed map', () => {
  assert.throws(() => readPerSource({ perSource: [] }), /perSource/)
  assert.throws(() => readPerSource({ perSource: { pi: 1 } }), /pi/)
  assert.throws(() => readPerSource({ perSource: { pi: 'python' } }), /pi/)
  // A misspelled source never matches a run, so accepting it would leave the
  // operator believing a migration is staged while every run stays on the
  // machine-wide client.
  assert.throws(() => readPerSource({ perSource: { py: 'go' } }), /unknown usage source/)
})

test('resolveClientForSource lets a named source follow its map entry', () => {
  assert.equal(
    resolveClientForSource({ flags: {}, env: {}, config: { perSource: { pi: 'go' } }, source: 'pi' }),
    'binary'
  )
  // An unmapped source keeps the machine-wide client.
  assert.equal(
    resolveClientForSource({
      flags: {},
      env: {},
      config: { clientType: 'git', perSource: { pi: 'go' } },
      source: 'codex'
    }),
    'git'
  )
})

test('resolveClientForSource refuses an all-source run that would split clients', () => {
  assert.throws(
    () =>
      resolveClientForSource({
        flags: {},
        env: {},
        config: { clientType: 'git', perSource: { pi: 'go' } },
        source: 'all'
      }),
    /perSource/
  )
  // A map that agrees with the machine client is fine.
  assert.equal(
    resolveClientForSource({
      flags: {},
      env: {},
      config: { clientType: 'binary', perSource: { pi: 'go', codex: 'binary' } },
      source: 'all'
    }),
    'binary'
  )
})

test('withServerProfile keeps a recorded gatewayRouting in the profile and at the root', () => {
  const config = withServerProfile(
    {
      activeServer: 'https://private.example.com',
      servers: {
        'https://private.example.com': {
          endpoint: 'https://private.example.com/api/v1/ingest',
          uploadToken: 'old-token'
        }
      }
    },
    'https://private.example.com',
    {
      endpoint: 'https://private.example.com/api/v1/ingest',
      uploadToken: 'new-token',
      gatewayRouting: 'on'
    }
  )

  assert.equal(config.servers['https://private.example.com'].gatewayRouting, 'on')
  assert.equal(config.gatewayRouting, 'on')

  // A later patch that omits the switch must not drop it: the mirror at the root
  // is rebuilt from the profile on every write.
  const rebuilt = withServerProfile(config, 'https://private.example.com', {
    endpoint: 'https://private.example.com/api/v1/ingest',
    uploadToken: 'newer-token'
  })
  assert.equal(rebuilt.gatewayRouting, 'on')
  assert.equal(rebuilt.servers['https://private.example.com'].gatewayRouting, 'on')
})

test('normalizeRoutingLedgerBudgetMs accepts the meaningful range and fails loud on anything else', () => {
  assert.equal(normalizeRoutingLedgerBudgetMs(2000), 2000)
  assert.equal(normalizeRoutingLedgerBudgetMs(60000), 60000)
  assert.equal(normalizeRoutingLedgerBudgetMs('30000'), 30000)
  assert.equal(normalizeRoutingLedgerBudgetMs('  '), undefined)
  assert.equal(normalizeRoutingLedgerBudgetMs(undefined), undefined)
  assert.equal(normalizeRoutingLedgerBudgetMs(null), undefined)
  // Below the collector's default the override is a no-op, and a typo like a
  // dropped zero lands here - both must fail loudly, not read as "applied".
  assert.throws(() => normalizeRoutingLedgerBudgetMs(1999), /gatewayRoutingBudgetMs/)
  assert.throws(() => normalizeRoutingLedgerBudgetMs(500), /gatewayRoutingBudgetMs/)
  // Above the collector's cap the extra would be silently clamped.
  assert.throws(() => normalizeRoutingLedgerBudgetMs(60001), /gatewayRoutingBudgetMs/)
  assert.throws(() => normalizeRoutingLedgerBudgetMs('2500.5'), /gatewayRoutingBudgetMs/)
  assert.throws(() => normalizeRoutingLedgerBudgetMs('slow'), /gatewayRoutingBudgetMs/)
  assert.throws(() => normalizeRoutingLedgerBudgetMs(true), /gatewayRoutingLedgerBudget|gatewayRoutingBudgetMs/)
  assert.throws(() => normalizeRoutingLedgerBudgetMs(-5000), /gatewayRoutingBudgetMs/)
})

test('withServerProfile keeps a recorded gatewayRoutingBudgetMs in the profile and at the root', () => {
  const config = withServerProfile(
    {
      activeServer: 'https://private.example.com',
      servers: {
        'https://private.example.com': {
          endpoint: 'https://private.example.com/api/v1/ingest',
          uploadToken: 'old-token'
        }
      }
    },
    'https://private.example.com',
    {
      endpoint: 'https://private.example.com/api/v1/ingest',
      uploadToken: 'new-token',
      gatewayRoutingBudgetMs: 30000
    }
  )

  assert.equal(config.servers['https://private.example.com'].gatewayRoutingBudgetMs, 30000)
  assert.equal(config.gatewayRoutingBudgetMs, 30000)

  const rebuilt = withServerProfile(config, 'https://private.example.com', {
    endpoint: 'https://private.example.com/api/v1/ingest',
    uploadToken: 'newer-token'
  })
  assert.equal(rebuilt.gatewayRoutingBudgetMs, 30000)
  assert.equal(rebuilt.servers['https://private.example.com'].gatewayRoutingBudgetMs, 30000)
})

// K1a-3: a scanner or backup tool holding the freshly written temp file makes
// the atomic rename answer EPERM/EBUSY for a moment. On `setup.mjs` the
// pairing response is already in hand — the upload token shows once and the
// pairing code is burned — so a single failed rename loses the credential and
// forces the whole pair again. The rename must retry with backoff, bounded,
// and a rename that never clears must fail visibly (no silent direct write).
test('writeConfig retries a busy rename and writes the config', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-rename-retry-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory
  try {
    const realRename = renameSync
    let attempts = 0
    writeConfig(
      { endpoint: 'https://tokenboard.example/api/v1/ingest', uploadToken: 'busy-token' },
      {
        rename: (from, to) => {
          attempts += 1
          if (attempts === 1) {
            const error = new Error('EPERM')
            error.code = 'EPERM'
            throw error
          }
          realRename(from, to)
        }
      }
    )
    assert.equal(attempts, 2, 'a transient EPERM must be retried once, not fatal')
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8')).uploadToken, 'busy-token')
    // the temp file is not left behind after the retried rename
    assert.deepEqual(
      readdirSyncSafe(directory).filter((name) => name.includes('.tmp-')),
      [],
      'no temp file may survive a successful write'
    )
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    rmSync(directory, { recursive: true, force: true })
  }
})

test('writeConfig gives up after the bounded retries instead of falling back to a direct write', () => {
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-config-rename-fail-'))
  process.env.TOKENBOARD_CONFIG_DIR = directory
  try {
    let attempts = 0
    assert.throws(
      () =>
        writeConfig(
          { endpoint: 'https://tokenboard.example/api/v1/ingest', uploadToken: 'busy-token' },
          {
            rename: () => {
              attempts += 1
              const error = new Error('EPERM')
              error.code = 'EPERM'
              throw error
            }
          }
        ),
      /EPERM/
    )
    assert.equal(attempts, 4, 'exactly one attempt plus the three backoff retries, then the error propagates')
    assert.equal(existsSync(join(directory, 'config.json')), false, 'a failed rename must not leave a config behind')
    assert.deepEqual(
      readdirSyncSafe(directory).filter((name) => name.includes('.tmp-')),
      [],
      'the temp file must be cleaned up when the rename fails'
    )
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    rmSync(directory, { recursive: true, force: true })
  }
})

function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
