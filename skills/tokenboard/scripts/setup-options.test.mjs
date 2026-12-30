import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildInitialSyncArgs,
  buildInstallCollectorArgs,
  buildWarmHookCursorArgs,
  createPairingCodeFromDeviceLink,
  hasPinnedSource,
  readSetupBaseUrl,
  resolveSetupInstallOptions,
  resolveSetupClientType,
  shouldUseDeviceLink,
  shouldWarmHookCursorsBeforeInstall
} from './setup-options.mjs'
import { readDeviceLink, writeDeviceLink } from './device-link.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('setup install options inherit saved server profile values', () => {
  assert.deepEqual(
    resolveSetupInstallOptions({
      flags: {},
      env: {},
      profile: {
        repoUrl: 'https://github.com/example/private.git',
        repoRef: 'release-branch',
        packageManager: 'bun',
        scheduleTimes: ['07:15', '19:45'],
        codexSymlinkRoots: ['/Volumes/Work/CodexArchive/archived_sessions'],
        clientType: 'git'
      },
      defaultScheduleTimes: ['00:00']
    }),
    {
      repoUrl: 'https://github.com/example/private.git',
      repoRef: 'release-branch',
      clientType: 'git',
      scheduleTimesInput: '07:15,19:45',
      codexSymlinkRoots: ['/Volumes/Work/CodexArchive/archived_sessions']
    }
  )
})

test('explicit setup flags override saved server profile values', () => {
  assert.deepEqual(
    resolveSetupInstallOptions({
      flags: {
        'repo-url': 'https://github.com/example/override.git',
        'repo-ref': 'override-branch',
        'schedule-times': '08:30,20:30',
        'codex-symlink-roots-json': '["/srv/codex-archive"]'
      },
      env: {},
      profile: {
        repoUrl: 'https://github.com/example/private.git',
        repoRef: 'release-branch',
        packageManager: 'bun',
        scheduleTimes: ['07:15', '19:45'],
        clientType: 'git'
      },
      defaultScheduleTimes: ['00:00']
    }),
    {
      repoUrl: 'https://github.com/example/override.git',
      repoRef: 'override-branch',
      clientType: 'git',
      scheduleTimesInput: '08:30,20:30',
      codexSymlinkRoots: ['/srv/codex-archive']
    }
  )
})

// The project default is spelled with `.git` in the deployed config, but the
// same repository without it (or with a trailing slash) is not a fork pin:
// treating it as one would flip every such install onto the retired git client.
test('a default repository spelled without .git is not a pinned source', () => {
  const projectDefault = 'https://github.com/evepupil/TokenBoard.git'
  for (const spelling of [
    projectDefault,
    'https://github.com/evepupil/TokenBoard',
    'https://github.com/evepupil/TokenBoard/'
  ]) {
    assert.equal(hasPinnedSource({ repoUrl: spelling }, projectDefault), false, spelling)
    assert.equal(resolveSetupClientType({ flags: { 'repo-url': spelling }, env: {}, profile: {} }), 'binary')
  }
  assert.equal(hasPinnedSource({ repoUrl: 'https://github.com/example/TokenBoard.git' }, projectDefault), true)
  assert.equal(hasPinnedSource({ repoRef: 'feat/topic' }, projectDefault), true)
})

test('setup carries the binary client choice from flag, env or profile', () => {
  const fromFlag = resolveSetupInstallOptions({ flags: { client: 'binary' }, env: {}, profile: {} })
  assert.equal(fromFlag.clientType, 'binary')
  const fromEnv = resolveSetupInstallOptions({ flags: {}, env: { TOKENBOARD_CLIENT: 'binary' }, profile: {} })
  assert.equal(fromEnv.clientType, 'binary')
  const fromProfile = resolveSetupInstallOptions({ flags: {}, env: {}, profile: { clientType: 'binary' } })
  assert.equal(fromProfile.clientType, 'binary')
  // The flag wins, so a machine already on the binary can be switched back.
  const back = resolveSetupInstallOptions({
    flags: { client: 'git' },
    env: { TOKENBOARD_CLIENT: 'binary' },
    profile: { clientType: 'binary' }
  })
  assert.equal(back.clientType, 'git')
})

test('a bare setup re-run keeps a staged checkout perSource install on the checkout', () => {
  // setup forwards its resolved client to install-collector explicitly, so the
  // installer's staging guard never sees this decision: a uniform checkout map
  // must keep the default on git here, or the documented "run setup.mjs again"
  // recovery would flip the install to the binary and break its all runs.
  assert.equal(
    resolveSetupInstallOptions({ flags: {}, env: {}, profile: { perSource: { pi: 'ts' } } }).clientType,
    'git'
  )
  // A uniform go map agrees with the binary default; a mixed map has no
  // consensus and the default stands (it cannot run `all` either way).
  assert.equal(
    resolveSetupInstallOptions({ flags: {}, env: {}, profile: { perSource: { pi: 'go' } } }).clientType,
    'binary'
  )
  assert.equal(
    resolveSetupInstallOptions({ flags: {}, env: {}, profile: { perSource: { pi: 'go', codex: 'ts' } } }).clientType,
    'binary'
  )
  // Explicit choices still outrank the map.
  assert.equal(
    resolveSetupInstallOptions({ flags: { client: 'binary' }, env: {}, profile: { perSource: { pi: 'ts' } } })
      .clientType,
    'binary'
  )
  // A recorded fork mirror or pinned ref is an explicit source choice too:
  // the binary default would silently drop it, so the checkout path stays.
  assert.equal(
    resolveSetupInstallOptions({
      flags: {},
      env: {},
      profile: { repoUrl: 'https://github.com/someone/TokenBoard.git' }
    }).clientType,
    'git'
  )
  assert.equal(
    resolveSetupInstallOptions({ flags: {}, env: {}, profile: { repoRef: 'release-branch' } }).clientType,
    'git'
  )
  // The project-default repoUrl alone is not a pin.
  assert.equal(
    resolveSetupInstallOptions({
      flags: {},
      env: {},
      profile: { repoUrl: 'https://github.com/evepupil/TokenBoard.git' }
    }).clientType,
    'binary'
  )
  // A pin supplied by this run — flags or environment — is the same explicit
  // choice: the install prompt passes --repo-ref on a fresh machine, and
  // SKILL.md promises the collector stays on that ref.
  assert.equal(
    resolveSetupInstallOptions({ flags: { 'repo-ref': 'release-branch' }, env: {}, profile: {} }).clientType,
    'git'
  )
  assert.equal(
    resolveSetupInstallOptions({ flags: {}, env: { TOKENBOARD_REPO_REF: 'release-branch' }, profile: {} }).clientType,
    'git'
  )
  // The default repoUrl passed explicitly is not a pin.
  assert.equal(
    resolveSetupInstallOptions({
      flags: { 'repo-url': 'https://github.com/evepupil/TokenBoard.git' },
      env: {},
      profile: {}
    }).clientType,
    'binary'
  )
  // A ref naming the default branch is not a pin either: the deployed install
  // page sets TOKENBOARD_COLLECTOR_REF=master, so official prompt installs
  // used to carry --repo-ref master without ever choosing the git client.
  assert.equal(
    resolveSetupInstallOptions({ flags: { 'repo-ref': 'master' }, env: {}, profile: {} }).clientType,
    'binary'
  )
  assert.equal(resolveSetupInstallOptions({ flags: {}, env: {}, profile: { repoRef: 'master' } }).clientType, 'binary')
  assert.equal(
    resolveSetupInstallOptions({ flags: {}, env: { TOKENBOARD_REPO_REF: 'main' }, profile: {} }).clientType,
    'binary'
  )
})

// This replaced readClientType as the pre-pairing gate, so it must keep its
// validation: a bare --client parses as true and would otherwise be dropped
// by the installer's arg builder, silently installing the binary default; an
// invalid value would spend the pairing code before the installer refuses it.
test('setup refuses unsupported client values before anything else', () => {
  assert.throws(
    () => resolveSetupInstallOptions({ flags: { client: 'bogus' }, env: {}, profile: {} }),
    /Unsupported client type: bogus/
  )
  assert.throws(
    () => resolveSetupInstallOptions({ flags: { client: true }, env: {}, profile: {} }),
    /Unsupported client type: true/
  )
  assert.throws(
    () => resolveSetupInstallOptions({ flags: {}, env: { TOKENBOARD_CLIENT: 'Git' }, profile: {} }),
    /Unsupported client type: Git/
  )
})

test('setup rejects malformed or empty Codex symlink root configuration', () => {
  assert.throws(
    () =>
      resolveSetupInstallOptions({
        flags: { 'codex-symlink-roots-json': '{"path":"/srv/archive"}' },
        env: {},
        profile: {}
      }),
    /Invalid --codex-symlink-roots-json: expected a non-empty JSON array of paths/
  )
  assert.throws(
    () =>
      resolveSetupInstallOptions({
        flags: { 'codex-symlink-roots-json': '[]' },
        env: {},
        profile: {}
      }),
    /Invalid --codex-symlink-roots-json: expected a non-empty JSON array of paths/
  )
  assert.throws(
    () =>
      resolveSetupInstallOptions({
        flags: { 'codex-symlink-roots-json': '' },
        env: {},
        profile: { codexSymlinkRoots: ['/old/archive'] }
      }),
    /Invalid --codex-symlink-roots-json: expected a JSON array of paths/
  )

  assert.throws(
    () =>
      resolveSetupInstallOptions({
        flags: {},
        env: { TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON: '' },
        profile: {}
      }),
    /Invalid TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON: expected a JSON array of paths/
  )

  assert.throws(
    () =>
      resolveSetupInstallOptions({
        flags: {},
        env: {},
        profile: { codexSymlinkRoots: '' }
      }),
    /Invalid profile codexSymlinkRoots: expected a JSON array of paths/
  )
})

test('initial setup sync uses a full history scan by default', () => {
  assert.deepEqual(buildInitialSyncArgs({ flags: {} }), [
    '--mode',
    'sync',
    '--source',
    'all',
    '--since',
    'all',
    '--skip-upgrade'
  ])
})

test('initial setup sync forwards an explicit since value', () => {
  assert.deepEqual(buildInitialSyncArgs({ flags: { since: '20260501' } }), [
    '--mode',
    'sync',
    '--source',
    'all',
    '--since',
    '20260501',
    '--skip-upgrade'
  ])
})

test('setup warms hook cursors before installing hooks when initial sync is skipped', () => {
  assert.equal(shouldWarmHookCursorsBeforeInstall({ 'skip-initial-sync': true }), true)
})

test('setup warms hook cursors before installing hooks when initial sync is bounded', () => {
  assert.equal(shouldWarmHookCursorsBeforeInstall({ since: '20260501' }), true)
})

test('setup does not warm hook cursors after a full initial sync', () => {
  assert.equal(shouldWarmHookCursorsBeforeInstall({}), false)
  assert.equal(shouldWarmHookCursorsBeforeInstall({ since: 'all' }), false)
})

test('setup hook cursor warm command uses all sources', () => {
  assert.deepEqual(buildWarmHookCursorArgs(), ['--mode', 'warm-hooks', '--source', 'all', '--skip-upgrade'])
})

test('setup base url must come from flags or environment', () => {
  assert.equal(readSetupBaseUrl({ flags: {}, env: {} }), null)
  assert.equal(
    readSetupBaseUrl({ flags: {}, env: { TOKENBOARD_BASE_URL: 'https://tokenboard.example.com/' } }),
    'https://tokenboard.example.com'
  )
  assert.equal(
    readSetupBaseUrl({
      flags: { 'base-url': 'https://install.tokenboard.example.com/' },
      env: { TOKENBOARD_BASE_URL: 'https://tokenboard.example.com' }
    }),
    'https://install.tokenboard.example.com'
  )
  // The local dev server is the one place plain http is safe.
  assert.equal(readSetupBaseUrl({ flags: { 'base-url': 'http://localhost:8787/' } }), 'http://localhost:8787')
  assert.equal(readSetupBaseUrl({ flags: { 'base-url': 'http://127.0.0.1:8787' } }), 'http://127.0.0.1:8787')
})

// The pairing code and the returned upload token cross the network on this
// URL; a typo'd `http://` would hand both to the network. Same rule as the
// collector's upload endpoint (packages/collector/src/endpoint.ts).
test('setup base url refuses plain http outside loopback', () => {
  assert.throws(() => readSetupBaseUrl({ flags: { 'base-url': 'http://tokenboard.example.com' } }), /must use https/)
  assert.throws(
    () => readSetupBaseUrl({ flags: {}, env: { TOKENBOARD_BASE_URL: 'http://192.0.2.10:8787' } }),
    /must use https/
  )
  assert.throws(
    () => readSetupBaseUrl({ flags: { 'base-url': 'not-a-url' } }),
    (error) => error.message === 'TokenBoard base URL is not a valid URL'
  )
  assert.throws(
    () => readSetupBaseUrl({ flags: { 'base-url': 'https//user:s3cr3t@mirror.example' } }),
    (error) => !error.message.includes('s3cr3t') && error.message === 'TokenBoard base URL is not a valid URL'
  )
})

test('device-link reconnect setup is explicit opt-in', () => {
  assert.equal(shouldUseDeviceLink({}, {}), false)
  assert.equal(shouldUseDeviceLink({ 'use-device-link': true }, {}), true)
  assert.equal(shouldUseDeviceLink({ 'use-device-link': 'false' }, { TOKENBOARD_USE_DEVICE_LINK: '1' }), false)
  assert.equal(shouldUseDeviceLink({}, { TOKENBOARD_USE_DEVICE_LINK: '1' }), true)
})

test('device-link reconnect exchanges local claim for a pairing code', async () => {
  const requests = []
  const writes = []
  let requestedServerOrigin = null
  const pairingCode = await createPairingCodeFromDeviceLink({
    baseUrl: 'https://tokenboard.example.com',
    readDeviceLink: (options) => {
      requestedServerOrigin = options?.serverOrigin
      return {
        serverOrigin: 'https://tokenboard.example.com',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-secret'
      }
    },
    writeDeviceLink: (link) => writes.push(link),
    fetcher: async (url, init) => {
      requests.push({ url, init })
      return Response.json({ pairingCode: 'pairing-code' })
    }
  })

  assert.equal(pairingCode, 'pairing-code')
  assert.equal(requestedServerOrigin, 'https://tokenboard.example.com')
  assert.deepEqual(writes, [])
  assert.equal(requests[0].url, 'https://tokenboard.example.com/api/v1/device/reconnect-pairing-codes')
  assert.equal(requests[0].init.redirect, 'manual')
  // A half-open connection must fail on a bounded timer, not undici's 300s default.
  assert.ok(requests[0].init.signal instanceof AbortSignal)
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    deviceId: 'dev_1',
    installationId: 'inst_1',
    installClaim: 'claim-secret'
  })
})

test('device-link reconnect supports legacy rotated claim responses before pairing', async () => {
  const writes = []
  const pairingCode = await createPairingCodeFromDeviceLink({
    baseUrl: 'https://tokenboard.example.com',
    readDeviceLink: () => ({
      serverOrigin: 'https://tokenboard.example.com',
      deviceId: 'dev_1',
      installationId: 'inst_1',
      installClaim: 'claim-secret'
    }),
    writeDeviceLink: (link) => writes.push(link),
    fetcher: async () =>
      Response.json({
        pairingCode: 'pairing-code',
        installClaim: 'claim-rotated'
      })
  })

  assert.equal(pairingCode, 'pairing-code')
  assert.deepEqual(writes, [
    {
      serverOrigin: 'https://tokenboard.example.com',
      deviceId: 'dev_1',
      installationId: 'inst_1',
      installClaim: 'claim-rotated'
    }
  ])
})

test('device-link reconnect fails when a legacy rotated claim cannot be written', async () => {
  await assert.rejects(
    createPairingCodeFromDeviceLink({
      baseUrl: 'https://tokenboard.example.com',
      readDeviceLink: () => ({
        serverOrigin: 'https://tokenboard.example.com',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-secret'
      }),
      writeDeviceLink: () => {
        throw new Error('permission denied')
      },
      fetcher: async () =>
        Response.json({
          pairingCode: 'pairing-code',
          installClaim: 'claim-rotated'
        })
    }),
    (error) => {
      assert(error instanceof Error)
      assert.equal(error.message, 'Failed to refresh TokenBoard device link after reconnect')
      assert.equal(error.message.includes('claim-secret'), false)
      assert.equal(error.message.includes('claim-rotated'), false)
      return true
    }
  )
})

test('device-link reconnect fails when a legacy rotated claim has no writer', async () => {
  await assert.rejects(
    createPairingCodeFromDeviceLink({
      baseUrl: 'https://tokenboard.example.com',
      readDeviceLink: () => ({
        serverOrigin: 'https://tokenboard.example.com',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-secret'
      }),
      fetcher: async () =>
        Response.json({
          pairingCode: 'pairing-code',
          installClaim: 'claim-rotated'
        })
    }),
    (error) => {
      assert(error instanceof Error)
      assert.equal(error.message, 'Failed to refresh TokenBoard device link after reconnect')
      assert.equal(error.message.includes('claim-secret'), false)
      assert.equal(error.message.includes('claim-rotated'), false)
      return true
    }
  )
})

test('device-link reconnect fails when an async legacy rotated claim write rejects', async () => {
  await assert.rejects(
    createPairingCodeFromDeviceLink({
      baseUrl: 'https://tokenboard.example.com',
      readDeviceLink: () => ({
        serverOrigin: 'https://tokenboard.example.com',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-secret'
      }),
      writeDeviceLink: async () => {
        throw new Error('permission denied')
      },
      fetcher: async () =>
        Response.json({
          pairingCode: 'pairing-code',
          installClaim: 'claim-rotated'
        })
    }),
    (error) => {
      assert(error instanceof Error)
      assert.equal(error.message, 'Failed to refresh TokenBoard device link after reconnect')
      assert.equal(error.message.includes('claim-secret'), false)
      assert.equal(error.message.includes('claim-rotated'), false)
      return true
    }
  )
})

test('device-link reconnect writes a legacy rotated claim before rejecting a missing pairing code', async () => {
  const writes = []
  await assert.rejects(
    createPairingCodeFromDeviceLink({
      baseUrl: 'https://tokenboard.example.com',
      readDeviceLink: () => ({
        serverOrigin: 'https://tokenboard.example.com',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-secret'
      }),
      writeDeviceLink: (link) => writes.push(link),
      fetcher: async () =>
        Response.json({
          installClaim: 'claim-rotated'
        })
    }),
    /Device-link reconnect response did not include a pairing code/
  )
  assert.deepEqual(writes, [
    {
      serverOrigin: 'https://tokenboard.example.com',
      deviceId: 'dev_1',
      installationId: 'inst_1',
      installClaim: 'claim-rotated'
    }
  ])
})

test('device-link reconnect fails when a rotated claim without a pairing code has no writer', async () => {
  await assert.rejects(
    createPairingCodeFromDeviceLink({
      baseUrl: 'https://tokenboard.example.com',
      readDeviceLink: () => ({
        serverOrigin: 'https://tokenboard.example.com',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-secret'
      }),
      fetcher: async () =>
        Response.json({
          installClaim: 'claim-rotated'
        })
    }),
    (error) => {
      assert(error instanceof Error)
      assert.equal(error.message, 'Failed to refresh TokenBoard device link after reconnect')
      assert.equal(error.message.includes('claim-secret'), false)
      assert.equal(error.message.includes('claim-rotated'), false)
      return true
    }
  )
})

test('device-link reconnect fails when a rotated claim without a pairing code throws during write', async () => {
  await assert.rejects(
    createPairingCodeFromDeviceLink({
      baseUrl: 'https://tokenboard.example.com',
      readDeviceLink: () => ({
        serverOrigin: 'https://tokenboard.example.com',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-secret'
      }),
      writeDeviceLink: () => {
        throw new Error('permission denied')
      },
      fetcher: async () =>
        Response.json({
          installClaim: 'claim-rotated'
        })
    }),
    (error) => {
      assert(error instanceof Error)
      assert.equal(error.message, 'Failed to refresh TokenBoard device link after reconnect')
      assert.equal(error.message.includes('claim-secret'), false)
      assert.equal(error.message.includes('claim-rotated'), false)
      return true
    }
  )
})

test('device-link reconnect fails when a rotated claim without a pairing code rejects during async write', async () => {
  await assert.rejects(
    createPairingCodeFromDeviceLink({
      baseUrl: 'https://tokenboard.example.com',
      readDeviceLink: () => ({
        serverOrigin: 'https://tokenboard.example.com',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-secret'
      }),
      writeDeviceLink: async () => {
        throw new Error('permission denied')
      },
      fetcher: async () =>
        Response.json({
          installClaim: 'claim-rotated'
        })
    }),
    (error) => {
      assert(error instanceof Error)
      assert.equal(error.message, 'Failed to refresh TokenBoard device link after reconnect')
      assert.equal(error.message.includes('claim-secret'), false)
      assert.equal(error.message.includes('claim-rotated'), false)
      return true
    }
  )
})

test('device-link reconnect rejects a different server origin before sending the claim', async () => {
  const requests = []
  await assert.rejects(
    createPairingCodeFromDeviceLink({
      baseUrl: 'https://tokenboard.example.com',
      readDeviceLink: () => ({
        serverOrigin: 'https://private-tokenboard.example.com',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-secret'
      }),
      fetcher: async (url, init) => {
        requests.push({ url, init })
        return Response.json({ pairingCode: 'pairing-code' })
      }
    }),
    /TokenBoard device link belongs to a different server/
  )
  assert.equal(requests.length, 0)
})

test('device-link reconnect accepts matching origin with a path-like base url', async () => {
  const requests = []
  const pairingCode = await createPairingCodeFromDeviceLink({
    baseUrl: 'https://tokenboard.example.com/install/',
    readDeviceLink: () => ({
      serverOrigin: 'https://tokenboard.example.com',
      deviceId: 'dev_1',
      installationId: 'inst_1',
      installClaim: 'claim-secret'
    }),
    fetcher: async (url, init) => {
      requests.push({ url, init })
      return Response.json({ pairingCode: 'pairing-code' })
    }
  })

  assert.equal(pairingCode, 'pairing-code')
  assert.equal(requests[0].url, 'https://tokenboard.example.com/api/v1/device/reconnect-pairing-codes')
})

test('device-link reconnect fails visibly without leaking the claim', async () => {
  await assert.rejects(
    createPairingCodeFromDeviceLink({
      baseUrl: 'https://tokenboard.example.com',
      readDeviceLink: () => ({
        serverOrigin: 'https://tokenboard.example.com',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-secret'
      }),
      fetcher: async () => new Response('claim-secret', { status: 401 })
    }),
    (error) => {
      assert.equal(error.message, 'Device-link reconnect failed with status 401')
      assert.equal(error.message.includes('claim-secret'), false)
      return true
    }
  )
})

test('setup passes repo-url override to install collector', () => {
  assert.deepEqual(
    buildInstallCollectorArgs({
      flags: {
        'repo-url': 'https://github.com/example/TokenBoard.git',
        'repo-ref': 'research/agy-token-support-plan'
      },
      installCollectorScript: '/repo/scripts/install-collector.mjs'
    }),
    [
      '/repo/scripts/install-collector.mjs',
      '--repo-url',
      'https://github.com/example/TokenBoard.git',
      '--repo-ref',
      'research/agy-token-support-plan'
    ]
  )
})

// A release flag the user actually typed must reach the installer even when its value
// is empty: an empty source is how a stored feed override is cleared, and dropping the
// flag would silently keep the previous mirror. A bare flag is forwarded so the
// installer rejects it instead of setup treating it as absent.
test('setup forwards explicit and empty release flags to the installer', () => {
  assert.deepEqual(
    buildInstallCollectorArgs({
      flags: { 'release-base-url': '', 'release-repo': 'other/TokenBoard' },
      clientType: 'binary',
      installCollectorScript: '/repo/i.mjs'
    }),
    ['/repo/i.mjs', '--client', 'binary', '--release-repo', 'other/TokenBoard', '--release-base-url=']
  )

  assert.deepEqual(
    buildInstallCollectorArgs({
      flags: { 'release-repo': true },
      clientType: 'binary',
      installCollectorScript: '/repo/i.mjs'
    }),
    ['/repo/i.mjs', '--client', 'binary', '--release-repo']
  )

  // Absent flags stay absent, so a plain setup leaves the stored feed alone.
  assert.deepEqual(
    buildInstallCollectorArgs({ flags: {}, clientType: 'binary', installCollectorScript: '/repo/i.mjs' }),
    ['/repo/i.mjs', '--client', 'binary']
  )
})

test('setup forwards the binary client choice to the collector installer', () => {
  assert.deepEqual(
    buildInstallCollectorArgs({ flags: {}, clientType: 'binary', installCollectorScript: '/repo/i.mjs' }),
    ['/repo/i.mjs', '--client', 'binary']
  )
  assert.deepEqual(buildInstallCollectorArgs({ flags: {}, clientType: 'git', installCollectorScript: '/repo/i.mjs' }), [
    '/repo/i.mjs',
    '--client',
    'git'
  ])
  // Omitted clientType leaves the flag off, so install-collector falls back to
  // its own default (binary) rather than receiving an empty value.
  assert.deepEqual(buildInstallCollectorArgs({ flags: {}, installCollectorScript: '/repo/i.mjs' }), ['/repo/i.mjs'])
})

// `setup.mjs --release-repo` is how a machine installs from a mirror. The flag
// was never forwarded to the installer, so the install silently used the
// default feed and the recorded source was the default one.
test('setup forwards the release source flags to the collector installer', () => {
  assert.deepEqual(
    buildInstallCollectorArgs({
      flags: {
        client: 'binary',
        'release-repo': 'other/TokenBoard',
        'release-tag': 'v9.9.9',
        'release-base-url': 'https://github.example'
      },
      clientType: 'binary',
      installCollectorScript: '/repo/i.mjs'
    }),
    [
      '/repo/i.mjs',
      '--client',
      'binary',
      '--release-repo',
      'other/TokenBoard',
      '--release-tag',
      'v9.9.9',
      '--release-base-url',
      'https://github.example'
    ]
  )
})

test('setup forwards the inline empty form so a recorded feed can be cleared', () => {
  // Forwarded as `--name=` rather than a bare `--name ''` pair: the latter
  // parses as a missing value, and the empty inline form is what the
  // installer reads as "explicitly use the default".
  assert.deepEqual(
    buildInstallCollectorArgs({
      flags: { client: 'binary', 'release-repo': '', 'release-base-url': '' },
      clientType: 'binary',
      installCollectorScript: '/repo/i.mjs'
    }),
    ['/repo/i.mjs', '--client', 'binary', '--release-repo=', '--release-base-url=']
  )
})

test('setup persists the gateway routing switch from flag, environment or profile', () => {
  assert.equal(
    resolveSetupInstallOptions({ flags: { 'gateway-routing': 'on' }, env: {}, profile: {} }).gatewayRouting,
    'on'
  )
  assert.equal(
    resolveSetupInstallOptions({ flags: {}, env: { TOKENBOARD_ROUTING: 'on' }, profile: {} }).gatewayRouting,
    'on'
  )
  assert.equal(
    resolveSetupInstallOptions({ flags: {}, env: {}, profile: { gatewayRouting: 'off' } }).gatewayRouting,
    'off'
  )
  assert.equal(resolveSetupInstallOptions({ flags: {}, env: {}, profile: {} }).gatewayRouting, undefined)
})

test('setup gateway routing precedence is the flag, then the environment, then the profile', () => {
  assert.equal(
    resolveSetupInstallOptions({
      flags: { 'gateway-routing': 'off' },
      env: { TOKENBOARD_ROUTING: 'on' },
      profile: { gatewayRouting: 'on' }
    }).gatewayRouting,
    'off'
  )
  assert.equal(
    resolveSetupInstallOptions({
      flags: {},
      env: { TOKENBOARD_ROUTING: 'on' },
      profile: { gatewayRouting: 'off' }
    }).gatewayRouting,
    'on'
  )
})

test('setup normalizes a recorded gateway routing spelling and refuses a misspelled one', () => {
  assert.equal(
    resolveSetupInstallOptions({ flags: {}, env: {}, profile: { gatewayRouting: ' ON ' } }).gatewayRouting,
    'on'
  )
  assert.throws(
    () => resolveSetupInstallOptions({ flags: { 'gateway-routing': 'yes' }, env: {}, profile: {} }),
    /gatewayRouting|gateway-routing/
  )
  assert.throws(
    () => resolveSetupInstallOptions({ flags: {}, env: { TOKENBOARD_ROUTING: 'true' }, profile: {} }),
    /TOKENBOARD_ROUTING|gateway routing/
  )
  assert.throws(
    () => resolveSetupInstallOptions({ flags: {}, env: {}, profile: { gatewayRouting: 1 } }),
    /gatewayRouting/
  )
})

test('setup reads a blank TOKENBOARD_ROUTING environment as unset and keeps the profile value', () => {
  assert.equal(
    resolveSetupInstallOptions({
      flags: {},
      env: { TOKENBOARD_ROUTING: '' },
      profile: { gatewayRouting: 'on' }
    }).gatewayRouting,
    'on'
  )
  assert.equal(
    resolveSetupInstallOptions({
      flags: {},
      env: { TOKENBOARD_ROUTING: '   ' },
      profile: { gatewayRouting: 'off' }
    }).gatewayRouting,
    'off'
  )
  assert.equal(
    resolveSetupInstallOptions({ flags: {}, env: { TOKENBOARD_ROUTING: '' }, profile: {} }).gatewayRouting,
    undefined
  )
})

// K1a-4: the reconnect flow reads the link without the lock, spends up to 15s
// on the network round-trip, then writes back. A rotate-token that finished
// inside that window (simulated in the fetcher) has published a new device
// identity; the write-back rotates only the installClaim the response
// returned, so the rotated identity must survive. Red on the old code: the
// pre-network snapshot overwrote `dev_rotated`/`inst_rotated`.
test('reconnect write-back keeps a rotated identity from the network window', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tokenboard-setup-options-rotate-window-'))
  const previousConfigDir = process.env.TOKENBOARD_CONFIG_DIR
  process.env.TOKENBOARD_CONFIG_DIR = root
  try {
    writeDeviceLink({
      serverOrigin: 'https://tokenboard.example.com',
      deviceId: 'dev_1',
      installationId: 'inst_1',
      installClaim: 'claim-old'
    })

    const pairingCode = await createPairingCodeFromDeviceLink({
      baseUrl: 'https://tokenboard.example.com',
      readDeviceLink: () => ({
        serverOrigin: 'https://tokenboard.example.com',
        deviceId: 'dev_1',
        installationId: 'inst_1',
        installClaim: 'claim-old'
      }),
      writeDeviceLink,
      fetcher: async () => {
        writeDeviceLink({
          serverOrigin: 'https://tokenboard.example.com',
          deviceId: 'dev_rotated',
          installationId: 'inst_rotated',
          installClaim: 'claim_rotated'
        })
        return Response.json({ pairingCode: 'pairing-code', installClaim: 'claim_refreshed' })
      }
    })

    assert.equal(pairingCode, 'pairing-code')
    const stored = readDeviceLink({ serverOrigin: 'https://tokenboard.example.com' })
    assert.equal(stored.deviceId, 'dev_rotated', 'the write-back may not stomp a rotated deviceId with its snapshot')
    assert.equal(
      stored.installationId,
      'inst_rotated',
      'the write-back may not stomp a rotated installationId with its snapshot'
    )
    assert.equal(stored.installClaim, 'claim_refreshed')
  } finally {
    if (previousConfigDir === undefined) delete process.env.TOKENBOARD_CONFIG_DIR
    else process.env.TOKENBOARD_CONFIG_DIR = previousConfigDir
    await rm(root, { recursive: true, force: true })
  }
})
