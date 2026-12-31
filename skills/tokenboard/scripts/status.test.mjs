import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  buildStatus,
  collectRecentRunSummary,
  readClientStatus,
  readClientVersionNotice,
  readRoutingDiagnostics,
  readUploadBackoff,
  redactPath,
  starvationNoticeAfterMs,
  tsCollectorDeprecation
} from './status.mjs'
import { coordinatedSync } from './coordinator.mjs'
import { fakeProcess, memoryRuntime } from './coordinator-test-helpers.mjs'
import { createResourcePressureProbe } from './resource-pressure.mjs'
import { clientVersionStatePath } from './client-version-state.mjs'
import { scheduledRetryLegacyStatePath, scheduledRetryStatePath } from './scheduled-retry.mjs'
import { scheduledSyncStatePath } from './scheduled-sync-state.mjs'

test('status reports health without exposing local configuration identities or paths', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {
      activeServer: 'https://tokenboard.example',
      endpoint: 'https://tokenboard.example/api/v1/ingest',
      deviceId: 'dev_123',
      installationId: 'inst_123',
      timezone: 'Asia/Shanghai',
      source: 'all',
      clientType: 'git',
      packageManager: 'bun',
      collectorDir: '/home/user/.tokenboard/TokenBoard',
      scheduleTimes: ['06:00', '09:00']
    },
    hooks: {
      notifyPath: '/home/user/.tokenboard/bin/notify.cjs',
      notifyHandler: 'installed',
      codex: 'installed',
      claudeCode: 'not-installed',
      antigravityCli: 'installed',
      antigravityIde: 'installed-local-history',
      antigravity: 'installed-local-history',
      diagnostic: { privateValue: 'secret' }
    },
    deviceLink: {
      path: '/home/user/.tokenboard/device-link.json',
      present: true
    }
  })

  assert.deepEqual(status, {
    configured: true,
    activeServerConfigured: true,
    collectorConfigured: true,
    deviceIdentityConfigured: true,
    deviceLinkPresent: true,
    timezone: 'Asia/Shanghai',
    source: 'all',
    clientType: 'git',
    tsCollectorDeprecated: {
      message:
        'the TypeScript collector (git-mode client) was retired in v0.6.0; setup, sync and install now refuse to run it — migrate to the Go client',
      migrate:
        'node skills/tokenboard/scripts/upgrade.mjs --to-binary (from the checkout root), or node scripts/upgrade.mjs --to-binary (from the skill directory)'
    },
    scheduleTimes: ['06:00', '09:00'],
    hooks: {
      notifyHandler: 'installed',
      codex: 'installed',
      claudeCode: 'not-installed',
      antigravityCli: 'installed',
      antigravityIde: 'installed-local-history',
      antigravity: 'installed-local-history'
    }
  })
  const serialized = JSON.stringify(status)
  for (const privateValue of [
    'https://tokenboard.example',
    'dev_123',
    'inst_123',
    '/home/user/.tokenboard',
    'secret'
  ]) {
    assert.equal(serialized.includes(privateValue), false)
  }
})

// The TypeScript collector is deprecated (issue #59): a machine-wide git
// client and any perSource entry still on ts/git carry the migration hint,
// while a pure-binary install must not. The migration text differs by shape —
// `--to-binary` cannot rewrite the perSource map, so a map-only install gets
// the hand-edit instruction instead of a command that would not clear it.
test('status flags the deprecated TypeScript collector with the right migration for its shape', () => {
  const git = buildStatus({
    configPath: '/home/u/.tokenboard/config.json',
    config: { clientType: 'git', timezone: 'UTC', source: 'all' },
    hooks: {},
    deviceLink: {}
  })
  assert.deepEqual(git.tsCollectorDeprecated, {
    message:
      'the TypeScript collector (git-mode client) was retired in v0.6.0; setup, sync and install now refuse to run it — migrate to the Go client',
    migrate:
      'node skills/tokenboard/scripts/upgrade.mjs --to-binary (from the checkout root), or node scripts/upgrade.mjs --to-binary (from the skill directory)'
  })

  const mixed = buildStatus({
    configPath: '/home/u/.tokenboard/config.json',
    config: { clientType: 'binary', perSource: { pi: 'go', codex: 'ts' }, timezone: 'UTC', source: 'all' },
    hooks: {},
    deviceLink: {}
  })
  assert.deepEqual(mixed.tsCollectorDeprecated, {
    message:
      'the TypeScript collector was retired in v0.6.0 (perSource entries still on ts/git); sync refuses those sources',
    migrate:
      'rewrite perSource as the map minus the ts/git entries via mergeConfig (it replaces the map wholesale; profile-scoped — a root-level hand edit is ignored on multi-server configs; no upgrade command rewrites it)'
  })

  const gitMixed = buildStatus({
    configPath: '/home/u/.tokenboard/config.json',
    config: { clientType: 'git', perSource: { codex: 'git' }, timezone: 'UTC', source: 'all' },
    hooks: {},
    deviceLink: {}
  })
  assert.deepEqual(gitMixed.tsCollectorDeprecated, {
    message:
      'the TypeScript collector was retired in v0.6.0 (git-mode client and perSource ts/git entries); setup, sync and install refuse the git client',
    migrate:
      'node skills/tokenboard/scripts/upgrade.mjs --to-binary (from the checkout root), or node scripts/upgrade.mjs --to-binary (from the skill directory); then rewrite perSource as the map minus the ts/git entries (mergeConfig replaces the map wholesale)'
  })

  const binary = buildStatus({
    configPath: '/home/u/.tokenboard/config.json',
    config: { clientType: 'binary', perSource: { pi: 'go' }, timezone: 'UTC', source: 'all' },
    hooks: {},
    deviceLink: {}
  })
  assert.equal('tsCollectorDeprecated' in binary, false)

  // The single-argument form is the exported API shape: it derives the
  // effective client type itself.
  assert.equal(tsCollectorDeprecation({ clientType: 'git' }).migrate.includes('--to-binary'), true)
  assert.equal(tsCollectorDeprecation({}, 'binary'), undefined)
  // Guards: an array is not a perSource map, and a missing config must not throw.
  assert.equal(tsCollectorDeprecation({ perSource: ['ts'] }, 'binary'), undefined)
  assert.equal(tsCollectorDeprecation(undefined, 'binary'), undefined)
})

// A legacy install records no clientType at all: sync decides from the
// checkout's .git, and status must flag the deprecation off the same probe —
// not just off a recorded field. The temp checkout exists for real so the
// wiring (effectiveClientType -> hint) is what carries the assertion.
test('buildStatus flags a legacy checkout without a recorded clientType', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-status-'))
  try {
    mkdirSync(join(dir, '.git'), { recursive: true })
    const status = buildStatus({
      configPath: join(dir, 'config.json'),
      config: { collectorDir: dir, timezone: 'UTC', source: 'all' },
      hooks: {},
      deviceLink: {}
    })
    assert.equal(status.clientType, 'git')
    // The checkout never recorded a clientType, so the wording must be the
    // git-mode one and the migrate step must be the upgrade command.
    assert.equal(
      status.tsCollectorDeprecated.message,
      'the TypeScript collector (git-mode client) was retired in v0.6.0; setup, sync and install now refuse to run it — migrate to the Go client'
    )
    assert.equal(status.tsCollectorDeprecated.migrate.includes('--to-binary'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('status exposes scheduled retry progress without the private error detail', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledRetry: {
      status: 'deferred',
      retryAttempt: 2,
      maxAttempts: 5,
      updatedAt: '2026-07-29T09:00:00.000Z',
      nextRetryAt: '2026-07-29T09:01:00.000Z',
      error: 'Timed out waiting for TokenBoard sync lock: /home/user/.tokenboard/sync.lock'
    }
  })

  assert.deepEqual(status.scheduledRetry, {
    status: 'deferred',
    retryAttempt: 2,
    maxAttempts: 5,
    updatedAt: '2026-07-29T09:00:00.000Z',
    nextRetryAt: '2026-07-29T09:01:00.000Z'
  })
  assert.equal(JSON.stringify(status).includes('/home/user/.tokenboard'), false)
})

test('status exposes scheduled sync progress without private error details', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: {
      schemaVersion: 'tokenboard-scheduled-sync/v1',
      source: 'all',
      status: 'failed',
      startedAt: '2026-09-20T01:00:00.000Z',
      updatedAt: '2026-09-20T01:05:00.000Z',
      completedAt: '2026-09-20T01:05:00.000Z',
      exitCode: 1,
      error: '/home/user/.tokenboard/private-error'
    }
  })

  assert.deepEqual(status.scheduledSync, {
    status: 'failed',
    source: 'all',
    startedAt: '2026-09-20T01:00:00.000Z',
    updatedAt: '2026-09-20T01:05:00.000Z',
    completedAt: '2026-09-20T01:05:00.000Z',
    exitCode: 1
  })
  assert.equal(JSON.stringify(status).includes('private-error'), false)
})

test('status reads the source-specific scheduled sync state file', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-scheduled-source-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'codex' }))
    writeFileSync(
      scheduledSyncStatePath(root, 'codex'),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync/v1',
        source: 'codex',
        status: 'success',
        startedAt: '2026-09-20T01:00:00.000Z',
        updatedAt: '2026-09-20T01:05:00.000Z',
        completedAt: '2026-09-20T01:05:00.000Z',
        exitCode: 0
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout).scheduledSync, {
      status: 'success',
      source: 'codex',
      startedAt: '2026-09-20T01:00:00.000Z',
      updatedAt: '2026-09-20T01:05:00.000Z',
      completedAt: '2026-09-20T01:05:00.000Z',
      exitCode: 0
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status reads run logs from the state directory, not the config directory', () => {
  // The coordinator writes `runs/` under resolveStateDir (STATE_DIR ||
  // CONFIG_DIR || ~/.tokenboard). A user who only sets TOKENBOARD_STATE_DIR
  // must still see their recent runs.
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-runs-dir-'))
  const stateRoot = mkdtempSync(join(tmpdir(), 'tokenboard-status-runs-state-'))
  try {
    writeFileSync(join(root, 'config.json'), '{}\n')
    mkdirSync(join(stateRoot, 'runs'), { recursive: true })
    // Run files are named by their start time; the summary only counts the
    // last seven days, so the fixture has to be recent.
    const started = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const runId = started.replace(/:/g, '-')
    writeFileSync(
      join(stateRoot, 'runs', `${runId}.json`),
      JSON.stringify({ runId, startedAt: started, status: 'success', exitCode: 0 })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: stateRoot
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.equal(JSON.parse(result.stdout).recentRuns.total, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test('status rejects non-canonical scheduled retry timestamps instead of normalizing them', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-timestamp-'))
  try {
    writeFileSync(join(root, 'config.json'), '{}\n')
    writeFileSync(
      join(root, 'scheduled-sync-retry.json'),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync-retry/v1',
        source: 'all',
        status: 'deferred',
        retryAttempt: 1,
        maxAttempts: 3,
        updatedAt: '2026-07-29T09:00:00+08:00',
        nextRetryAt: '2026-07-29'
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout).scheduledRetry, { status: 'invalid' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status fails visibly when the scheduled retry state is not readable', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-unreadable-'))
  try {
    writeFileSync(join(root, 'config.json'), '{}\n')
    mkdirSync(join(root, 'scheduled-sync-retry.json'))

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /EISDIR|directory|read/i)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status preserves the legacy all-source retry state regardless of its stored source', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-all-legacy-source-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'all' }))
    writeFileSync(
      scheduledRetryLegacyStatePath(root),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync-retry/v1',
        source: 'codex',
        status: 'deferred',
        retryAttempt: 1,
        maxAttempts: 3,
        updatedAt: '2026-07-29T09:00:00.000Z',
        nextRetryAt: '2026-07-29T09:01:00.000Z'
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.equal(JSON.parse(result.stdout).scheduledRetry.status, 'deferred')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status reads the retry state for the configured source', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-source-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'codex' }))
    writeFileSync(
      scheduledRetryStatePath(root, 'codex'),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync-retry/v1',
        source: 'codex',
        status: 'deferred',
        retryAttempt: 1,
        maxAttempts: 3,
        updatedAt: '2026-07-29T09:00:00.000Z',
        nextRetryAt: '2026-07-29T09:01:00.000Z'
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.equal(JSON.parse(result.stdout).scheduledRetry.status, 'deferred')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status falls back to a legacy retry state only when its source matches', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-legacy-source-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'codex' }))
    writeFileSync(
      scheduledRetryLegacyStatePath(root),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync-retry/v1',
        source: 'codex',
        status: 'deferred',
        retryAttempt: 1,
        maxAttempts: 3,
        updatedAt: '2026-07-29T09:00:00.000Z',
        nextRetryAt: '2026-07-29T09:01:00.000Z'
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.equal(JSON.parse(result.stdout).scheduledRetry.status, 'deferred')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// The unsuffixed state file is written by a `--source all` install, so a per-source
// configuration has to fall back to it. The previous comparison required the stored
// source to equal the configured one, which a file that always says 'all' can never
// satisfy — the fallback was unreachable and the sync state simply went missing.
test('status exposes a legacy all-source sync state for a configured source', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-sync-legacy-all-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'codex' }))
    writeFileSync(
      scheduledSyncStatePath(root),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync/v1',
        source: 'all',
        status: 'success',
        startedAt: '2026-07-29T09:00:00.000Z',
        updatedAt: '2026-07-29T09:01:00.000Z',
        completedAt: '2026-07-29T09:01:00.000Z',
        exitCode: 0
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: { ...process.env, TOKENBOARD_CONFIG_DIR: root, TOKENBOARD_STATE_DIR: root },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout).scheduledSync, {
      status: 'success',
      source: 'all',
      startedAt: '2026-07-29T09:00:00.000Z',
      updatedAt: '2026-07-29T09:01:00.000Z',
      completedAt: '2026-07-29T09:01:00.000Z',
      exitCode: 0
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A per-source file still wins, and a legacy file for a *different* named source is not
// silently adopted — only the 'all' fallback is shared.
test('status prefers a per-source sync state over the legacy all-source one', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-sync-source-wins-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'codex' }))
    writeFileSync(
      scheduledSyncStatePath(root),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync/v1',
        source: 'all',
        status: 'failed',
        startedAt: '2026-07-29T08:00:00.000Z',
        updatedAt: '2026-07-29T08:01:00.000Z',
        exitCode: 1
      })
    )
    writeFileSync(
      scheduledSyncStatePath(root, 'codex'),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync/v1',
        source: 'codex',
        status: 'success',
        startedAt: '2026-07-29T09:00:00.000Z',
        updatedAt: '2026-07-29T09:01:00.000Z',
        completedAt: '2026-07-29T09:01:00.000Z',
        exitCode: 0
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: { ...process.env, TOKENBOARD_CONFIG_DIR: root, TOKENBOARD_STATE_DIR: root },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.equal(JSON.parse(result.stdout).scheduledSync.source, 'codex')
    assert.equal(JSON.parse(result.stdout).scheduledSync.status, 'success')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status exposes a legacy all-source retry state for a configured source', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-legacy-all-source-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'codex' }))
    writeFileSync(
      scheduledRetryLegacyStatePath(root),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync-retry/v1',
        source: 'all',
        status: 'retrying',
        retryAttempt: 2,
        maxAttempts: 5,
        updatedAt: '2026-07-29T09:00:00.000Z'
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout).scheduledRetry, {
      status: 'retrying',
      retryAttempt: 2,
      maxAttempts: 5,
      updatedAt: '2026-07-29T09:00:00.000Z'
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status prefers the newer legacy all-source retry state when source state is older', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-newer-legacy-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'codex' }))
    writeFileSync(
      scheduledRetryStatePath(root, 'codex'),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync-retry/v1',
        source: 'codex',
        status: 'completed',
        retryAttempt: 1,
        maxAttempts: 5,
        updatedAt: '2026-07-29T09:00:00.000Z'
      })
    )
    writeFileSync(
      scheduledRetryLegacyStatePath(root),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync-retry/v1',
        source: 'all',
        status: 'retrying',
        retryAttempt: 2,
        maxAttempts: 5,
        updatedAt: '2026-07-29T09:05:00.000Z'
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout).scheduledRetry, {
      status: 'retrying',
      retryAttempt: 2,
      maxAttempts: 5,
      updatedAt: '2026-07-29T09:05:00.000Z'
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status preserves an invalid legacy retry state for a configured source', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-legacy-invalid-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'codex' }))
    writeFileSync(scheduledRetryLegacyStatePath(root), '{ invalid json\n')

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout).scheduledRetry, { status: 'invalid' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status keeps an invalid source retry state authoritative over a valid legacy fallback', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-source-invalid-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'codex' }))
    writeFileSync(scheduledRetryStatePath(root, 'codex'), '{ invalid json\n')
    writeFileSync(
      scheduledRetryLegacyStatePath(root),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync-retry/v1',
        source: 'all',
        status: 'retrying',
        retryAttempt: 1,
        maxAttempts: 3,
        updatedAt: '2026-07-29T09:00:00.000Z'
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout).scheduledRetry, { status: 'invalid' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status ignores a source retry state whose payload belongs to another source', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-source-mismatch-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'codex' }))
    writeFileSync(
      scheduledRetryStatePath(root, 'codex'),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync-retry/v1',
        source: 'claude-code',
        status: 'deferred',
        retryAttempt: 1,
        maxAttempts: 3,
        updatedAt: '2026-07-29T09:00:00.000Z',
        nextRetryAt: '2026-07-29T09:01:00.000Z'
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.equal('scheduledRetry' in JSON.parse(result.stdout), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status does not expose a legacy retry state belonging to another source', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-legacy-mismatch-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'codex' }))
    writeFileSync(
      scheduledRetryLegacyStatePath(root),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync-retry/v1',
        source: 'claude-code',
        status: 'deferred',
        retryAttempt: 1,
        maxAttempts: 3,
        updatedAt: '2026-07-29T09:00:00.000Z',
        nextRetryAt: '2026-07-29T09:01:00.000Z'
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.equal('scheduledRetry' in JSON.parse(result.stdout), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status surfaces the upgraded commit only when the config records one', () => {
  const base = {
    activeServer: 'https://tokenboard.example',
    timezone: 'Asia/Shanghai',
    source: 'all'
  }
  const withoutCommit = buildStatus({ configPath: '/home/user/.tokenboard/config.json', config: base })
  assert.equal('lastUpgradedCommit' in withoutCommit, false)
  assert.equal('upgradedAt' in withoutCommit, false)

  const withCommit = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: { ...base, upgradedCommit: 'a'.repeat(40), upgradedAt: '2026-10-14T01:00:00.000Z' }
  })
  assert.equal(withCommit.lastUpgradedCommit, 'a'.repeat(40))
  assert.equal(withCommit.upgradedAt, '2026-10-14T01:00:00.000Z')
})

test('aggregates the last 7 days of run logs by filename prefix', () => {
  const files = {
    '2026-10-08T09-00-00.000Z-aaa111.json': JSON.stringify({ status: 'success' }),
    '2026-10-12T09-00-00.000Z-bbb222.json': JSON.stringify({ status: 'success' }),
    '2026-10-13T09-00-00.000Z-ccc333.json': JSON.stringify({ status: 'error' }),
    '2026-10-13T10-00-00.000Z-ddd444.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedSync: true, skippedReason: 'cooldown' }
    }),
    '2026-10-06T09-00-00.000Z-eee555.json': JSON.stringify({ status: 'error' })
  }
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date('2026-10-14T00:00:00.000Z'),
    readdir: () => Object.keys(files),
    readFile: (path) => {
      const name = basename(path)
      if (!(name in files)) throw new Error('unexpected ' + name)
      return files[name]
    }
  })
  assert.deepEqual(summary, {
    windowDays: 7,
    total: 4,
    success: 2,
    error: 1,
    skipped: 1,
    skippedReasons: { cooldown: 1 },
    invalid: 0,
    lastErrorAt: '2026-10-13T09:00:00.000Z'
  })
})

// Skips outweigh successes in a normal week, so the totals alone cannot tell an operator
// whether the collector is throttled by design or starved by a broken host or endpoint.
test('breaks skipped runs down by reason', () => {
  const files = {
    '2026-10-13T09-00-00.000Z-a.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: 'resource-pressure' }
    }),
    '2026-10-13T09-10-00.000Z-b.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: 'resource-pressure' }
    }),
    '2026-10-13T09-20-00.000Z-c.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: 'failure-backoff' }
    }),
    '2026-10-13T09-30-00.000Z-d.json': JSON.stringify({ status: 'skipped' })
  }
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date('2026-10-14T00:00:00.000Z'),
    readdir: () => Object.keys(files),
    readFile: (path) => files[basename(path)]
  })
  assert.equal(summary.skipped, 4)
  assert.deepEqual(summary.skippedReasons, { 'resource-pressure': 2, 'failure-backoff': 1 })
})

test('half-written run files count as invalid and never surface content', () => {
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date('2026-10-14T00:00:00.000Z'),
    readdir: () => ['2026-10-13T09-00-00.000Z-ccc333.json'],
    readFile: () => '{"status": "err' // truncated write
  })
  assert.equal(summary.invalid, 1)
  assert.equal(summary.total, 1)
  const serialized = JSON.stringify(summary)
  assert.equal(serialized.includes('"status"'), false)
  assert.equal(serialized.includes('status":"err'), false)
})

test('an absent runs directory omits the block', () => {
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date('2026-10-14T00:00:00.000Z'),
    readdir: () => {
      const error = new Error('no such dir')
      error.code = 'ENOENT'
      throw error
    },
    readFile: () => {
      throw new Error('unreachable')
    }
  })
  assert.equal(summary, null)
})

test('status surfaces an active upload pause and omits an absent one', () => {
  const base = { activeServer: 'https://tokenboard.example', timezone: 'Asia/Shanghai', source: 'all' }
  const withoutBackoff = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: base,
    uploadBackoff: null
  })
  assert.equal('uploadBackoff' in withoutBackoff, false)

  const paused = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: base,
    uploadBackoff: { pausedUntil: '2026-10-15T00:00:00.000Z', consecutiveFailures: 5 }
  })
  assert.deepEqual(paused.uploadBackoff, { pausedUntil: '2026-10-15T00:00:00.000Z', consecutiveFailures: 5 })
})

test('status surfaces an active server retry floor and omits an absent one', () => {
  const base = { activeServer: 'https://tokenboard.example', timezone: 'Asia/Shanghai', source: 'all' }
  const withoutDeferral = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: base,
    uploadDeferral: null
  })
  assert.equal('uploadDeferral' in withoutDeferral, false)

  const deferred = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: base,
    uploadDeferral: { all: { resumeNotBefore: '2026-11-29T10:05:00.000Z' } }
  })
  assert.deepEqual(deferred.uploadDeferral, {
    all: { resumeNotBefore: '2026-11-29T10:05:00.000Z' }
  })
})

// The notify worker runs detached with stdio ignored; a fatal error there used
// to be invisible. Status reports the recorded messages so an operator can see
// why hooks stopped dispatching.
test('status surfaces fatal notify-worker errors and omits an empty list', () => {
  const base = { activeServer: 'https://tokenboard.example', timezone: 'Asia/Shanghai', source: 'all' }
  assert.equal(
    'notifyWorkerErrors' in buildStatus({ configPath: '/c.json', config: base, notifyWorkerErrors: [] }),
    false
  )
  const reported = buildStatus({
    configPath: '/c.json',
    config: base,
    notifyWorkerErrors: [{ message: 'TokenBoard config is not valid JSON: /c.json', at: '2026-10-30T00:00:00.000Z' }]
  })
  assert.deepEqual(reported.notifyWorkerErrors, [
    { message: 'TokenBoard config is not valid JSON: /c.json', at: '2026-10-30T00:00:00.000Z' }
  ])
})

// A binary install's health is not visible from clientType alone: the client
// can be missing. A ccusage copy is still reported when one sits beside it —
// an earlier release may have left one — but it is informational only.
test('status reports the installed binary and any ccusage left beside it', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: { clientType: 'binary', timezone: 'UTC', source: 'all' },
    client: {
      present: true,
      version: '1.2.3',
      ccusagePresent: true,
      ccusageVersion: '20.0.33'
    }
  })
  assert.equal(status.client.present, true)
  assert.equal(status.client.version, '1.2.3')
  assert.equal(status.client.ccusagePresent, true)
  assert.equal(status.client.ccusageVersion, '20.0.33')
})

test('status reports a missing binary instead of implying a healthy install', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: { clientType: 'binary', timezone: 'UTC', source: 'all' },
    client: { present: false, version: null, ccusagePresent: false, ccusageVersion: null }
  })
  assert.equal(status.client.present, false)
  assert.equal(status.client.version, null)
  assert.equal(status.client.ccusagePresent, false)
})

// A recorded non-default feed explains a client that never moves (its feed's
// latest may sit below the installed version): report it, with the base URL
// redacted because a private mirror's URL can carry userinfo.
test('status reports a recorded release feed for a binary install, redacted', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {
      clientType: 'binary',
      timezone: 'UTC',
      source: 'all',
      releaseRepo: 'MisonL/TokenBoard',
      releaseBaseUrl: 'https://user:token@mirror.example'
    }
  })
  assert.deepEqual(status.releaseFeed, { repo: 'MisonL/TokenBoard', baseUrl: 'https://mirror.example' })
})

// The redactor only recognizes userinfo after `scheme://`. A stored value in
// another spelling (a hand-edited config bypasses the install-time check) must
// not reach the report, so the feed line reports the origin only, or nothing
// recognizable at all.
test('status never echoes an unparseable release base URL', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {
      clientType: 'binary',
      timezone: 'UTC',
      source: 'all',
      releaseRepo: 'MisonL/TokenBoard',
      releaseBaseUrl: 'glpat-s3cr3t:x@mirror.example'
    }
  })
  assert.deepEqual(status.releaseFeed, { repo: 'MisonL/TokenBoard', baseUrl: '(invalid)' })
})

test('status reports an unrecognizable release repo as invalid', () => {
  // The repo field is a owner/name slug; anything else is not a feed the
  // client could use, and echoing a pasted credential would leak it.
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {
      clientType: 'binary',
      timezone: 'UTC',
      source: 'all',
      releaseBaseUrl: 'https://mirror.example',
      releaseRepo: 'glpat-s3cr3t:x@mirror.example'
    }
  })
  assert.deepEqual(status.releaseFeed, { repo: '(invalid)', baseUrl: 'https://mirror.example' })
})

// A git install has no released binary to report.
test('status omits the client block for a git install', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: { clientType: 'git', timezone: 'UTC', source: 'all' }
  })
  assert.equal(status.client, undefined)
})

// The probe reports what is on disk, not what the config claims: a deleted
// binary or an unreadable one must not look like a healthy install.
test('readClientStatus reports a real installed client and any ccusage beside it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-status-'))
  try {
    mkdirSync(join(dir, 'bin'), { recursive: true })
    const spawn = (path, args) => {
      // Each binary answers its own flag; asserting it here is what catches a
      // probe that runs the wrong one and reads a usage line as a version.
      assert.deepEqual(args, path.endsWith('ccusage') ? ['--version'] : ['version'])
      const printed = path.endsWith('ccusage') ? 'ccusage 20.0.33' : 'tokenboard (go) 1.2.3'
      return { status: 0, stdout: printed + '\n', stderr: '' }
    }
    const status = readClientStatus({ configDir: dir, platform: 'darwin', spawn, exists: () => true })
    assert.deepEqual(status, {
      present: true,
      version: '1.2.3',
      ccusagePresent: true,
      ccusageVersion: '20.0.33'
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readClientStatus reports missing files without running them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-status-'))
  try {
    const status = readClientStatus({
      configDir: dir,
      platform: 'darwin',
      spawn: () => assert.fail('a missing binary must not be executed'),
      exists: (path) => path.endsWith('ccusage')
    })
    assert.equal(status.present, false)
    assert.equal(status.version, null)
    assert.equal(status.ccusagePresent, true)
    assert.equal(status.ccusageVersion, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The per-source rollout map is reported as written, and only when present,
// so an operator can see which sources have moved to the binary client.
test('status reports the perSource rollout map', () => {
  const base = {
    configPath: '/home/user/.tokenboard/config.json',
    config: {
      timezone: 'UTC',
      source: 'all',
      perSource: { pi: 'go', codex: 'ts' }
    },
    hooks: {}
  }
  assert.deepEqual(buildStatus(base).perSource, { pi: 'go', codex: 'ts' })
  delete base.config.perSource
  assert.equal('perSource' in buildStatus(base), false)
})

// status must surface the recorded client version change: it is the only place
// an operator can see when the version changed relative to the sync results.
test('buildStatus reports the recorded client version and when it changed', () => {
  const status = buildStatus({
    configPath: '/home/u/.tokenboard/config.json',
    config: { timezone: 'UTC', source: 'all', clientType: 'binary' },
    hooks: { claudeCode: 'not-installed', codex: 'not-installed', antigravity: 'not-installed' },
    deviceLink: { present: false },
    clientVersion: { version: '0.2.1', since: '2026-11-18T00:00:00.000Z', previous: '0.2.0' }
  })

  assert.deepEqual(status.clientVersion, {
    version: '0.2.1',
    since: '2026-11-18T00:00:00.000Z',
    previous: '0.2.0'
  })
})

test('buildStatus omits the clientVersion field when nothing is recorded', () => {
  const status = buildStatus({
    configPath: '/home/u/.tokenboard/config.json',
    config: { timezone: 'UTC', source: 'all', clientType: 'git' },
    hooks: { claudeCode: 'not-installed', codex: 'not-installed', antigravity: 'not-installed' },
    deviceLink: { present: false }
  })

  assert.equal('clientVersion' in status, false)
})

// A file system error names the absolute path it failed on, and status output
// is pasted into issues. The reason has to survive; the account name in the
// path does not.
test('an unreadable version record reports the reason without the path', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenboard-status-path-'))
  const file = clientVersionStatePath(dir)
  writeFileSync(file, '{"schemaVersion":"tokenboard-client-version/v1"}', { mode: 0o000 })
  try {
    const notice = readClientVersionNotice(dir)
    assert.match(notice.error, /EACCES/)
    assert.doesNotMatch(notice.error, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  } finally {
    chmodSync(file, 0o600)
    rmSync(dir, { recursive: true, force: true })
  }
})

// The redaction itself, independent of how a platform reports permissions.
test('the recorded read error never carries a path', () => {
  const shapes = [
    "EACCES: permission denied, open '/home/alice/.tokenboard/client-version-state.json'",
    'open C:\\Users\\alice\\.tokenboard\\client-version-state.json: Access is denied.',
    // Spaces and parentheses are legal in a home directory, and splitting the
    // path on them left the account name behind.
    'open /Users/Alice Bob Smith/.tokenboard/client-version-state.json',
    'open /home/alice(work)/.tokenboard/client-version-state.json'
  ]
  for (const message of shapes) {
    const redacted = redactPath(message)
    assert.doesNotMatch(redacted, /alice|Alice|Smith|Bob|work/i, `a path survived redaction: ${redacted}`)
    assert.doesNotMatch(redacted, /[\\/]/, `a separator survived redaction: ${redacted}`)
  }
})

test('redaction leaves a reason without a path and a bare timestamp alone', () => {
  assert.equal(
    redactPath('EISDIR: illegal operation on a directory, read'),
    'EISDIR: illegal operation on a directory, read'
  )
  assert.equal(redactPath('2026-11-18T00:00:00.000Z'), '2026-11-18T00:00:00.000Z')
})

// A URL is not a path: redacting its slashes as one left "https:<path>", which
// is neither the reason nor a useful trace.
test('redaction replaces a URL as a whole', () => {
  assert.equal(redactPath('failed at https://example.com/releases/tag/v1.2.3'), 'failed at <url>')
})

test('status reads a legacy v1 upload pause without a sources map', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'status-backoff-v1-'))
  try {
    writeFileSync(
      join(stateDir, 'upload-backoff.json'),
      JSON.stringify({
        consecutiveFailures: 5,
        lastErrorSummary: 'Upload failed with status 400',
        pausedUntil: new Date(Date.now() + 3_600_000).toISOString()
      })
    )
    const backoff = readUploadBackoff(stateDir)
    assert.equal(typeof backoff.pausedUntil, 'string')
    assert.equal(backoff.consecutiveFailures, 5)
    assert.equal('sources' in backoff, false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// v2 keys the pause by source: the machine's operator needs to see which
// source is stuck, and only active pauses belong in the status output.
test('status reads a v2 upload pause per source and lists only active ones', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'status-backoff-v2-'))
  try {
    const active = new Date(Date.now() + 3_600_000).toISOString()
    writeFileSync(
      join(stateDir, 'upload-backoff.json'),
      JSON.stringify({
        version: 2,
        sources: {
          codex: { consecutiveFailures: 5, lastErrorSummary: 'status 400', pausedUntil: active },
          'claude-code': { consecutiveFailures: 1, lastErrorSummary: 'status 400' }
        }
      })
    )
    const backoff = readUploadBackoff(stateDir)
    assert.equal(typeof backoff.pausedUntil, 'string')
    assert.deepEqual(Object.keys(backoff.sources), ['codex'])
    assert.equal(backoff.sources.codex.consecutiveFailures, 5)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('status reports no upload pause when every entry expired', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'status-backoff-expired-'))
  try {
    writeFileSync(
      join(stateDir, 'upload-backoff.json'),
      JSON.stringify({
        version: 2,
        sources: {
          codex: { consecutiveFailures: 5, lastErrorSummary: 'status 400', pausedUntil: '2020-01-01T00:00:00.000Z' }
        }
      })
    )
    assert.equal(readUploadBackoff(stateDir), null)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('status reports a legacy checkout as git, matching what sync runs', async () => {
  const { effectiveClientType } = await import('./status.mjs')
  const fakeExists = (path) => path === join('/home/user/.tokenboard/TokenBoard', '.git')
  assert.equal(effectiveClientType({ collectorDir: '/home/user/.tokenboard/TokenBoard' }, fakeExists), 'git')
  assert.equal(effectiveClientType({}, fakeExists), 'binary')
  assert.equal(effectiveClientType({ clientType: 'binary', collectorDir: '/x' }, fakeExists), 'binary')
  assert.equal(effectiveClientType({ clientType: 'git' }, fakeExists), 'git')
  // No recorded collectorDir: the default install location decides.
  const defaultCheckout = join('/home/user/.tokenboard', 'TokenBoard')
  assert.equal(
    effectiveClientType(
      {},
      (path) => path === join(defaultCheckout, '.git'),
      () => defaultCheckout
    ),
    'git'
  )
})

// The routing diagnostics file is optional: a machine that never ran the
// stage-1 detection has no file, and status must say so without creating any
// directory or triggering a collection.
test('status prints 未检测 without creating a directory when routing diagnostics is absent', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-routing-absent-'))
  const stateRoot = join(root, 'missing-state')
  try {
    writeFileSync(join(root, 'config.json'), '{}\n')
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: stateRoot
      },
      encoding: 'utf8'
    })
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout)
    assert.equal(output.routing.status, '未检测')
    assert.equal(existsSync(stateRoot), false)
    assert.equal(readRoutingDiagnostics(stateRoot).status, '未检测')
    assert.equal(existsSync(stateRoot), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// The diagnostics file is pasted into issues: the reader passes only the
// whitelisted fields, keeps the newest day bucket with data, and never turns a
// free-text field (or a model-shaped path) into output. The two flag notices
// have fixed Chinese wording so an operator sees what the state means.
test('status whitelists routing diagnostics and drops paths from free text', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-routing-whitelist-'))
  try {
    writeFileSync(join(root, 'config.json'), '{}\n')
    const secret = '/Users/alice/private/.cc-switch/cc-switch.db'
    writeFileSync(
      join(root, 'routing-diagnostics.json'),
      JSON.stringify({
        version: 1,
        lastWriteAt: '2026-12-20T12:00:00.000Z',
        endpoints: {
          'https://tokenboard.example': {
            '2026-12-19': { updatedAt: '2026-12-19T12:00:00.000Z', counts: { scanned: 1 } },
            '2026-12-20': {
              updatedAt: '2026-12-20T12:00:00.000Z',
              counts: { scanned: 4120, 'would-rename': 7, 'bad-counter': 2 },
              presence: { magpie: 'ok', 'cc-switch': 'unreadable', bogus: 'nope' },
              flags: { 'state-full': true, boundsReconstructed: true, bogusFlag: true },
              topModels: [secret, 'deepseek-v4.1-flash'],
              errors: [secret, 'permission', 'parse', 'bogus-category'],
              note: secret,
              agent: 'claude',
              roots: 'xdg-config',
              ids: 123
            }
          }
        }
      })
    )
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: {
        ...process.env,
        TOKENBOARD_CONFIG_DIR: root,
        TOKENBOARD_STATE_DIR: root
      },
      encoding: 'utf8'
    })
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout)
    assert.equal(output.routing.date, '2026-12-20')
    assert.equal(output.routing.counts.scanned, 4120)
    assert.equal('would-rename' in output.routing.counts, false)
    assert.equal('bad-counter' in output.routing.counts, false)
    assert.equal(output.routing.presence.magpie, 'ok')
    assert.equal(output.routing.presence['cc-switch'], 'unreadable')
    assert.equal('bogus' in output.routing.presence, false)
    assert.equal(output.routing.flags['state-full'], true)
    assert.equal(output.routing.flags.boundsReconstructed, true)
    assert.equal('bogusFlag' in output.routing.flags, false)
    assert.deepEqual(output.routing.errors, ['permission', 'parse'])
    assert.deepEqual(output.routing.topModels, ['deepseek-v4.1-flash'])
    assert.ok(output.routing.notices.includes('改名已因状态触顶停止'))
    assert.ok(output.routing.notices.includes('下界是重建的'))
    assert.equal('note' in output.routing, false)
    const serialized = JSON.stringify(output)
    assert.equal(serialized.includes(secret), false)
    assert.equal(serialized.includes('alice'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status reports the recorded gateway routing switch and omits an unconfigured one', () => {
  const on = buildStatus({
    configPath: join(tmpdir(), 'tokenboard-status-absent-config.json'),
    config: { timezone: 'UTC', source: 'all', clientType: 'binary', gatewayRouting: 'on' },
    hooks: {},
    deviceLink: {}
  })
  assert.equal(on.gatewayRouting, 'on')

  const absent = buildStatus({
    configPath: join(tmpdir(), 'tokenboard-status-absent-config.json'),
    config: { timezone: 'UTC', source: 'all', clientType: 'binary' },
    hooks: {},
    deviceLink: {}
  })
  assert.equal(absent.gatewayRouting, undefined)
})

test('status normalizes a recorded gateway routing spelling and flags an invalid one', () => {
  const spaced = buildStatus({
    configPath: join(tmpdir(), 'tokenboard-status-spaced-routing.json'),
    config: { timezone: 'UTC', source: 'all', clientType: 'binary', gatewayRouting: ' ON ' },
    hooks: {},
    deviceLink: {}
  })
  assert.equal(spaced.gatewayRouting, 'on')

  // A value every sync round will fail on must be visible in status, not omitted as
  // if the switch were unconfigured.
  const invalid = buildStatus({
    configPath: join(tmpdir(), 'tokenboard-status-invalid-routing.json'),
    config: { timezone: 'UTC', source: 'all', clientType: 'binary', gatewayRouting: 'maybe' },
    hooks: {},
    deviceLink: {}
  })
  assert.equal(invalid.gatewayRouting, 'invalid')

  const budget = buildStatus({
    configPath: join(tmpdir(), 'tokenboard-status-budget-routing.json'),
    config: {
      timezone: 'UTC',
      source: 'all',
      clientType: 'binary',
      gatewayRouting: 'on',
      gatewayRoutingBudgetMs: 30000
    },
    hooks: {},
    deviceLink: {}
  })
  assert.equal(budget.gatewayRoutingBudgetMs, 30000)

  const badBudget = buildStatus({
    configPath: join(tmpdir(), 'tokenboard-status-badbudget-routing.json'),
    config: {
      timezone: 'UTC',
      source: 'all',
      clientType: 'binary',
      gatewayRoutingBudgetMs: 'slow'
    },
    hooks: {},
    deviceLink: {}
  })
  assert.equal(badBudget.gatewayRoutingBudgetMs, 'invalid')
})

// Wave G3-A: a scheduled round can exit 0 while the collector skipped a source for the whole
// night. `status: "success"` alone sent the operator and the README-facing status report to the
// wrong conclusion, so the markers have to reach the report — as source names and a reason
// category only, never the collector's own message (which carries absolute paths).
test('status marks a scheduled round that did not collect every source', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: {
      schemaVersion: 'tokenboard-scheduled-sync/v1',
      source: 'all',
      status: 'success',
      startedAt: '2026-12-23T16:00:00.000Z',
      updatedAt: '2026-12-23T16:41:00.000Z',
      completedAt: '2026-12-23T16:41:00.000Z',
      exitCode: 0,
      degradedSources: [
        { source: 'claude-code', reason: 'scan-timeout' },
        { source: 'qwen', reason: 'source-error' }
      ],
      collection: { upserted: 4, skipped: 231 }
    }
  })

  assert.equal(status.scheduledSync.status, 'success')
  assert.equal(status.scheduledSync.complete, false)
  assert.deepEqual(status.scheduledSync.degradedSources, [
    { source: 'claude-code', reason: 'scan-timeout' },
    { source: 'qwen', reason: 'source-error' }
  ])
  assert.deepEqual(status.scheduledSync.collection, { upserted: 4, skipped: 231 })
  assert.match(status.scheduledSync.notice, /claude-code/)
  assert.match(status.scheduledSync.notice, /qwen/)
  assert.match(status.scheduledSync.notice, /未采完/)
})

// A round that was watched and lost nothing says so, and it is not described as incomplete.
test('status reports a complete scheduled round without a notice', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: {
      schemaVersion: 'tokenboard-scheduled-sync/v1',
      source: 'all',
      status: 'success',
      startedAt: '2026-12-26T16:00:00.000Z',
      updatedAt: '2026-12-26T16:41:00.000Z',
      exitCode: 0,
      degradedSources: [],
      collection: { upserted: 77, skipped: 226 }
    }
  })

  assert.equal(status.scheduledSync.complete, true)
  assert.deepEqual(status.scheduledSync.degradedSources, [])
  assert.equal('notice' in status.scheduledSync, false)
})

// State files written before the field exists are the normal case the day an install upgrades.
// The report must look exactly as it did before, and a private `error` value must stay out of it.
test('status leaves an older scheduled sync row untouched', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: {
      schemaVersion: 'tokenboard-scheduled-sync/v1',
      source: 'all',
      status: 'success',
      startedAt: '2026-12-20T16:00:00.000Z',
      updatedAt: '2026-12-20T16:41:00.000Z',
      exitCode: 0,
      error: '/home/user/.tokenboard/private-error'
    }
  })

  assert.deepEqual(status.scheduledSync, {
    status: 'success',
    source: 'all',
    startedAt: '2026-12-20T16:00:00.000Z',
    updatedAt: '2026-12-20T16:41:00.000Z',
    exitCode: 0
  })
  assert.equal(JSON.stringify(status).includes('private-error'), false)
})

// End to end through the CLI, because the report an operator pastes into an issue is this
// process's stdout: no absolute path from the state file may appear in it.
test('status CLI surfaces the degraded round and never the private error text', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-degraded-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'all' }))
    writeFileSync(
      scheduledSyncStatePath(root),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync/v1',
        source: 'all',
        status: 'success',
        startedAt: '2026-12-23T16:00:00.000Z',
        updatedAt: '2026-12-23T16:41:00.000Z',
        completedAt: '2026-12-23T16:41:00.000Z',
        exitCode: 0,
        error: 'claude-code scan timed out reading /home/dev/.claude/projects/x.jsonl',
        degradedSources: [{ source: 'claude-code', reason: 'scan-timeout' }],
        collection: { upserted: 4, skipped: 231 }
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: { ...process.env, TOKENBOARD_CONFIG_DIR: root, TOKENBOARD_STATE_DIR: root },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    const reported = JSON.parse(result.stdout).scheduledSync
    assert.equal(reported.complete, false)
    assert.deepEqual(reported.degradedSources, [{ source: 'claude-code', reason: 'scan-timeout' }])
    assert.match(reported.notice, /claude-code 未采完/)
    assert.equal(result.stdout.includes('/home/dev'), false)
    assert.equal(result.stdout.includes('.jsonl'), false)
    assert.equal(result.stdout.includes('private-error'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// The report is the artifact that gets pasted into an issue, and its desensitisation rests on the
// reader refusing anything the writer could not produce. Pin that through the CLI rather than only
// at the module: a state file naming a source that is not in the usage set, or carrying a reason
// that is free text, must come back as `invalid` with nothing echoed.
test('status never echoes a degraded marker outside the closed sets', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-degraded-hostile-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'all' }))
    const statePath = scheduledSyncStatePath(root)
    const base = {
      schemaVersion: 'tokenboard-scheduled-sync/v1',
      source: 'all',
      status: 'success',
      startedAt: '2026-12-23T16:00:00.000Z',
      updatedAt: '2026-12-23T16:41:00.000Z'
    }
    const run = () =>
      spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
        env: { ...process.env, TOKENBOARD_CONFIG_DIR: root, TOKENBOARD_STATE_DIR: root },
        encoding: 'utf8'
      })

    for (const degradedSources of [
      [{ source: 'evil', reason: 'boom' }],
      [{ source: '/Users/dev/.claude/projects/x.jsonl', reason: 'scan-timeout' }],
      [{ source: 'claude-code', reason: 'scan timed out reading /Users/dev/x.jsonl' }]
    ]) {
      writeFileSync(statePath, JSON.stringify({ ...base, degradedSources }))
      const result = run()
      assert.equal(result.status, 0)
      assert.deepEqual(JSON.parse(result.stdout).scheduledSync, { status: 'invalid' })
      assert.equal(result.stdout.includes('evil'), false)
      assert.equal(result.stdout.includes('.jsonl'), false)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A list longer than one entry per usage source cannot come from the writer, and accepting it would
// let a corrupted file size the report: the array is echoed and its names joined into the notice, so
// an unbounded list grows both without limit.
test('status keeps the degraded report bounded against a blown-up state file', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-degraded-blowup-'))
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ source: 'all' }))
    writeFileSync(
      scheduledSyncStatePath(root),
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync/v1',
        source: 'all',
        status: 'success',
        startedAt: '2026-12-23T16:00:00.000Z',
        updatedAt: '2026-12-23T16:41:00.000Z',
        degradedSources: Array.from({ length: 5000 }, () => ({ source: 'claude-code', reason: 'scan-timeout' }))
      })
    )

    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: { ...process.env, TOKENBOARD_CONFIG_DIR: root, TOKENBOARD_STATE_DIR: root },
      encoding: 'utf8'
    })

    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout).scheduledSync, { status: 'invalid' })
    // A well-formed report of this shape is under a kilobyte (685 characters measured here). Before
    // the reader capped the list, the same fixture printed 485,897 characters with a 60,011-character
    // notice line.
    assert.ok(result.stdout.length < 20_000, `status output grew to ${result.stdout.length} characters`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// G5-4: starvation must be visible. `resource-pressure` and `lock-timeout` skips
// already land in the 7-day totals, but a week that reads "success 2 / skipped
// 379" does not tell an operator that nothing has been collected for four days.
// The block is added only when there is something to say, so a normally throttled
// week serialises exactly as it did before.
// ---------------------------------------------------------------------------

const starvationNow = new Date('2026-10-14T00:00:00.000Z')

function skipRuns({ count, startHour, reason, stepMinutes = 10 }) {
  const files = {}
  for (let index = 0; index < count; index += 1) {
    const hour = startHour + Math.floor((index * stepMinutes) / 60)
    const minute = (startHour * 60 + index * stepMinutes) % 60
    const name = `2026-10-13T${String(hour).padStart(2, '0')}-${String(minute).padStart(2, '0')}-00.000Z-s${index}.json`
    files[name] = JSON.stringify({ status: 'skipped', coordination: { skippedReason: reason } })
  }
  return files
}

function summarize(files) {
  return collectRecentRunSummary('/state/runs', {
    now: starvationNow,
    readdir: () => Object.keys(files),
    readFile: (path) => {
      const name = basename(path)
      if (!(name in files)) throw new Error('unexpected ' + name)
      return files[name]
    }
  })
}

test('a host that has collected nothing for over a day reports the streak', () => {
  const summary = summarize({
    '2026-10-12T10-00-00.000Z-old-success.json': JSON.stringify({ status: 'success' }),
    ...skipRuns({ count: 4, startHour: 20, reason: 'resource-pressure' }),
    ...skipRuns({ count: 2, startHour: 21, reason: 'lock-timeout' })
  })
  assert.equal(summary.starved, true)
  assert.equal(summary.lastSuccessAt, '2026-10-12T10:00:00.000Z')
  assert.equal(summary.skippedSinceLastSuccess, 6)
  assert.deepEqual(summary.skippedSinceLastSuccessReasons, { 'resource-pressure': 4, 'lock-timeout': 2 })
  assert.equal(summary.lastSkippedAt, '2026-10-13T21:10:00.000Z')
  assert.equal(summary.lastSkippedReason, 'lock-timeout')
  // The round is judged starved from a *trustworthy* past success, so this absence is a real
  // statement: stamping the marker unconditionally, or laundering a future record into a past one,
  // reddens here.
  assert.equal('lastSuccessInFuture' in summary, false, 'a usable record carries no marker')
  assert.match(summary.notice, /6 次/)
  assert.match(summary.notice, /resource-pressure/)
  assert.match(summary.notice, /lock-timeout/)
})

test('a normally throttled week keeps the run summary byte-for-byte as before', () => {
  // A success two hours ago plus cooldown skips is designed throttling, not starvation, and an
  // operator comparing two reports must not see a shape difference.
  const summary = summarize({
    '2026-10-13T22-00-00.000Z-recent.json': JSON.stringify({ status: 'success' }),
    ...skipRuns({ count: 8, startHour: 22, reason: 'cooldown' })
  })
  assert.equal(summary.starved, undefined)
  assert.equal('skippedSinceLastSuccess' in summary, false)
  assert.equal('lastSuccessAt' in summary, false)
  assert.equal('notice' in summary, false)
  assert.deepEqual(Object.keys(summary), [
    'windowDays',
    'total',
    'success',
    'error',
    'skipped',
    'invalid',
    'skippedReasons'
  ])
})

test('the starvation window is the boundary: 23h is healthy, 24h is not', () => {
  const skips = skipRuns({ count: 6, startHour: 20, reason: 'resource-pressure' })
  for (const [successAt, expectStarved] of [
    ['2026-10-12T23-00-00.000Z.json', true],
    ['2026-10-13T00-30-00.000Z.json', false]
  ]) {
    const summary = summarize({ [successAt]: JSON.stringify({ status: 'success' }), ...skips })
    // Absence is the "nothing to say" signal, the way `complete` is absent for an unwatched round.
    assert.equal('starved' in summary, expectStarved, `success at ${successAt}`)
    if (expectStarved) assert.equal(summary.starved, true)
  }
})

test('a machine that has never collected reports it as never collected', () => {
  const summary = summarize(skipRuns({ count: 73, startHour: 0, reason: 'resource-pressure', stepMinutes: 5 }))
  assert.equal(summary.starved, true)
  assert.equal('lastSuccessAt' in summary, false, 'there is no success to name')
  assert.equal(summary.skippedSinceLastSuccess, 73)
  assert.match(summary.notice, /从未/)
  // N4: the run log is pruned by entry count (`defaultMaxRunLogs`), not by date, so the report may
  // not claim a seven-day span it cannot see — on the reporting machine 1024 entries is ~5.5 days.
  assert.equal(summary.notice.includes('七天'), false, summary.notice)
  assert.equal(summary.notice.includes('7 天'), false, summary.notice)
})

test('a short burst of skips is not called starvation', () => {
  // Below the floor this is indistinguishable from a machine nobody used today.
  const summary = summarize({
    ...skipRuns({ count: 4, startHour: 20, reason: 'resource-pressure' })
  })
  assert.equal(summary.starved, undefined)
})

test('an unknown skip reason is counted but never echoed', () => {
  // Run logs are user-writable and status.mjs output gets pasted into issues, so only the closed
  // set of coordinator skip reasons may appear by name.
  const injected = 'https://user:token@example.com/Users/mison/.tokenboard'
  const summary = summarize({
    ...skipRuns({ count: 5, startHour: 20, reason: 'resource-pressure' }),
    '2026-10-13T23-30-00.000Z-tampered.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: injected },
      error: '/Users/mison/.claude/projects/session.jsonl leaked'
    })
  })
  assert.equal(summary.starved, true)
  assert.equal(summary.skippedSinceLastSuccess, 6)
  assert.deepEqual(summary.skippedSinceLastSuccessReasons, { 'resource-pressure': 5 })
  assert.equal('lastSkippedReason' in summary, false, 'the newest skip has no nameable reason')
  // Every surface is bounded now: `skippedReasons` buckets unlisted names under `other` and the
  // streak fields carry the same closed-set value, so the whole summary — not just the new keys —
  // must be free of the injected text.
  const serialized = JSON.stringify(summary)
  assert.equal(serialized.includes('mison'), false, 'no local path may reach the report')
  assert.equal(serialized.includes('tb_upload_SECRET'), false, 'no credential may reach the report')
  assert.equal(serialized.includes('session.jsonl'), false, 'no run-log text may reach the report')
  assert.ok(summary.notice.length < 200, `notice grew to ${summary.notice.length} characters`)
})

test('a record whose status cannot be read stops the streak', () => {
  // Better to stay quiet than to claim a streak through a half-written file.
  const summary = summarize({
    ...skipRuns({ count: 6, startHour: 18, reason: 'resource-pressure' }),
    '2026-10-13T23-55-00.000Z-truncated.json': '{"status": "ski'
  })
  assert.equal(summary.invalid, 1)
  assert.equal(summary.starved, undefined)
})

test('the notice stays a single bounded line however many runs the log holds', () => {
  const summary = summarize(skipRuns({ count: 400, startHour: 0, reason: 'lock-timeout', stepMinutes: 1 }))
  assert.equal(summary.starved, true)
  assert.ok(summary.notice.length < 200, `notice grew to ${summary.notice.length} characters`)
  assert.deepEqual(Object.keys(summary.skippedSinceLastSuccessReasons), ['lock-timeout'])
})

test('status surfaces the starvation streak through the CLI from a temp state dir', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-status-starved-'))
  const stateRoot = mkdtempSync(join(tmpdir(), 'tokenboard-status-starved-state-'))
  try {
    writeFileSync(join(root, 'config.json'), '{}\n')
    mkdirSync(join(stateRoot, 'runs'), { recursive: true })
    // Six pressure skips and nothing else: the shape the reporting machine is in now.
    for (let index = 0; index < 6; index += 1) {
      const started = new Date(Date.now() - (index + 1) * 40 * 60 * 1000).toISOString()
      const runId = started.replace(/:/g, '-')
      writeFileSync(
        join(stateRoot, 'runs', `${runId}.json`),
        JSON.stringify({
          runId,
          startedAt: started,
          status: 'skipped',
          coordination: { skippedReason: 'resource-pressure' }
        })
      )
    }
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./status.mjs', import.meta.url))], {
      env: { ...process.env, TOKENBOARD_CONFIG_DIR: root, TOKENBOARD_STATE_DIR: stateRoot },
      encoding: 'utf8'
    })
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.recentRuns.starved, true)
    assert.equal(report.recentRuns.skippedSinceLastSuccess, 6)
    assert.match(report.recentRuns.notice, /resource-pressure/)
    assert.equal(result.stdout.includes(String(stateRoot)), false, 'the temp state path must not be echoed')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// G5 follow-up (same proposition as #116's `degradedSources` bound): the
// seven-day `skippedReasons` map took the run log's `coordination.skippedReason`
// verbatim as an object key. Run logs are user-writable and this report is pasted
// into issues, so a tampered file put arbitrary text — paths, URLs, tokens — into
// the output. Unknown values now bucket under `other`, with their count kept.
// ---------------------------------------------------------------------------

const tamperedReasonA = 'https://user:tb_upload_SECRET@example.com/Users/mison/.tokenboard'
const tamperedReasonB = '/Users/mison/.claude/projects/-x/session.jsonl leaked'

test('an unknown skip reason buckets under other and is never used as a key', () => {
  const files = {
    '2026-10-13T09-00-00.000Z-a.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: 'resource-pressure' }
    }),
    '2026-10-13T09-10-00.000Z-b.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: tamperedReasonA }
    }),
    '2026-10-13T09-20-00.000Z-c.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: tamperedReasonB }
    }),
    // A skip that recorded no reason at all is not "an unknown reason": it stays out of the map.
    '2026-10-13T09-30-00.000Z-d.json': JSON.stringify({ status: 'skipped', coordination: {} })
  }
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date('2026-10-14T00:00:00.000Z'),
    readdir: () => Object.keys(files),
    readFile: (path) => files[basename(path)]
  })
  assert.deepEqual(summary.skippedReasons, { 'resource-pressure': 1, other: 2 })
  const serialized = JSON.stringify(summary)
  assert.equal(serialized.includes('mison'), false, 'no local path may reach the report')
  assert.equal(serialized.includes('tb_upload_SECRET'), false, 'no credential may reach the report')
  assert.equal(serialized.includes(tamperedReasonB), false, 'no run-log text may reach the report')
})

test('known reasons are still counted by name, and the key set stays bounded', () => {
  const files = {}
  const reasons = [
    'scheduled-covered',
    'scheduled-window',
    'cooldown',
    'resource-pressure',
    'failure-backoff',
    'lock-timeout'
  ]
  reasons.forEach((reason, index) => {
    files[`2026-10-13T09-${String(index).padStart(2, '0')}-00.000Z-k${index}.json`] = JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: reason }
    })
  })
  // Six distinct unknown reasons must collapse into the one `other` key, not six.
  for (let index = 0; index < 6; index += 1) {
    files[`2026-10-13T10-${String(index).padStart(2, '0')}-00.000Z-u${index}.json`] = JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: `unknown-reason-${index}-${'x'.repeat(500)}` }
    })
  }
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date('2026-10-14T00:00:00.000Z'),
    readdir: () => Object.keys(files),
    readFile: (path) => files[basename(path)]
  })
  assert.deepEqual(summary.skippedReasons, {
    'scheduled-covered': 1,
    'scheduled-window': 1,
    cooldown: 1,
    'resource-pressure': 1,
    'failure-backoff': 1,
    'lock-timeout': 1,
    other: 6
  })
  assert.equal(Object.keys(summary.skippedReasons).length, 7, 'the map cannot grow past the closed set + other')
  assert.ok(JSON.stringify(summary).length < 1000, `report grew to ${JSON.stringify(summary).length} characters`)
})

test('a non-string or oversized skippedReason is bucketed, not thrown or echoed', () => {
  const files = {
    '2026-10-13T09-00-00.000Z-num.json': JSON.stringify({ status: 'skipped', coordination: { skippedReason: 42 } }),
    '2026-10-13T09-05-00.000Z-arr.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: ['a', 'b'] }
    }),
    '2026-10-13T09-10-00.000Z-big.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: 'y'.repeat(200_000) }
    })
  }
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date('2026-10-14T00:00:00.000Z'),
    readdir: () => Object.keys(files),
    readFile: (path) => files[basename(path)]
  })
  assert.equal(summary.skipped, 3)
  // A number, an array and a 200k string are all "not one of ours": counted, never rendered.
  assert.deepEqual(summary.skippedReasons, { other: 3 })
})

test('lastErrorAt is only ever a canonical ISO stamp read from the filename', () => {
  // The value comes from the run-id prefix, never from the file body, so a record claiming an
  // absurd startedAt (or an unparseable filename) cannot put free text into the report.
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date('2026-10-14T00:00:00.000Z'),
    readdir: () => ['2026-13-45T99-99-99.000Z-bad.json', '2026-10-13T11-00-00.000Z-ok.json'],
    readFile: (path) => JSON.stringify({ status: 'error', startedAt: 'not-a-date', error: '/Users/mison/private path' })
  })
  assert.equal(summary.lastErrorAt, '2026-10-13T11:00:00.000Z')
  const serialized = JSON.stringify(summary)
  assert.equal(serialized.includes('mison'), false)
  assert.equal(serialized.includes('99-99'), false, 'an unparseable run id must not become a timestamp')
})

// The whitelist that names these reasons lives in `skip-reasons.mjs`, shared by the coordinator's
// producers and this report. It used to be checked here by scanning `coordinator.mjs` for
// `skippedReason: '<literal>'` — a scan that only saw one spelling, so a reason produced through a
// variable or a hoisted const drifted past it while the report bucketed it as `other`.
// `skip-reasons.test.mjs` now guards the relationship structurally; the behavioural half lives in
// the closed-set tests below.

// ---------------------------------------------------------------------------
// G5 follow-up, third opening of the same proposition: `upload-backoff.json` and
// `upload-deferral.json` are ordinary user-writable files whose `sources` object
// keys were copied straight into the report. #116 bounded `degradedSources`, the
// previous commit bounded `skippedReasons`; these two are the same shape and are
// bounded the same way — known source by name, anything else counted as `other`.
// ---------------------------------------------------------------------------

const futureUntil = new Date(Date.now() + 3_600_000).toISOString()
const laterUntil = new Date(Date.now() + 7_200_000).toISOString()

test('an unrecognized upload-backoff source is counted, not echoed as a key', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-backoff-keys-'))
  try {
    writeFileSync(
      join(root, 'upload-backoff.json'),
      JSON.stringify({
        version: 2,
        consecutiveFailures: 4,
        sources: {
          codex: { pausedUntil: futureUntil, consecutiveFailures: 4 },
          '/Users/mison/.tokenboard/private': { pausedUntil: laterUntil, consecutiveFailures: 9 },
          'https://user:tb_upload_SECRET@host': { pausedUntil: futureUntil, consecutiveFailures: 2 }
        }
      })
    )
    const result = readUploadBackoff(root)
    assert.deepEqual(Object.keys(result.sources).sort(), ['codex', 'other'])
    assert.deepEqual(result.sources.codex, { pausedUntil: futureUntil, consecutiveFailures: 4 })
    assert.equal(result.sources.other.count, 2, 'the number of unnamed pauses is kept')
    assert.equal(result.sources.other.pausedUntil, laterUntil, 'the latest unnamed deadline is kept')
    assert.equal(result.sources.other.consecutiveFailures, null)
    // The aggregate the reader uses for "am I paused" must not shrink because names were folded.
    assert.equal(result.pausedUntil, laterUntil)
    const serialized = JSON.stringify(result)
    assert.equal(serialized.includes('mison'), false, 'no local path may reach the report')
    assert.equal(serialized.includes('tb_upload_SECRET'), false, 'no credential may reach the report')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('recognized upload-backoff sources keep their names and add no other key', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-backoff-known-'))
  try {
    writeFileSync(
      join(root, 'upload-backoff.json'),
      JSON.stringify({
        version: 2,
        sources: {
          codex: { pausedUntil: futureUntil, consecutiveFailures: 1 },
          'claude-code': { pausedUntil: laterUntil, consecutiveFailures: 2 },
          // 'all' is the whole-collector pause the client writes; it is a reportable name too.
          all: { pausedUntil: futureUntil, consecutiveFailures: 3 }
        }
      })
    )
    const result = readUploadBackoff(root)
    assert.deepEqual(Object.keys(result.sources).sort(), ['all', 'claude-code', 'codex'])
    assert.equal('other' in result.sources, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the report folds unrecognized server-deferral keys the same way', () => {
  const base = { activeServer: 'https://tokenboard.example', timezone: 'Asia/Shanghai', source: 'all' }
  const report = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: base,
    uploadDeferral: {
      codex: { resumeNotBefore: futureUntil },
      '/Users/mison/.codex/sessions': { resumeNotBefore: laterUntil },
      'https://user:tb_upload_SECRET@host': { resumeNotBefore: futureUntil }
    }
  })
  assert.deepEqual(Object.keys(report.uploadDeferral).sort(), ['codex', 'other'])
  assert.deepEqual(report.uploadDeferral.codex, { resumeNotBefore: futureUntil })
  assert.equal(report.uploadDeferral.other.count, 2)
  assert.equal(report.uploadDeferral.other.resumeNotBefore, laterUntil)
  assert.equal(JSON.stringify(report).includes('mison'), false)
  assert.equal(JSON.stringify(report).includes('tb_upload_SECRET'), false)

  const clean = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: base,
    uploadDeferral: { all: { resumeNotBefore: futureUntil } }
  })
  assert.deepEqual(clean.uploadDeferral, { all: { resumeNotBefore: futureUntil } }, 'a known map is untouched')
})

test('a waiver that could not be verified shows up in the report, not only in the run log', () => {
  // P2-W's defect was that a failed budget write was recorded in a field nobody reads. The fix has
  // to be visible where operators actually look, so both new causes get their own named count here.
  const files = {
    '2026-10-13T20-00-00.000Z-a.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: 'waiver-unavailable', starvationAttemptError: 'EROFS: read-only file system' }
    }),
    '2026-10-13T20-10-00.000Z-b.json': JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: 'hard-signals-unreadable', hardEvidenceMissing: ['swap'] }
    })
  }
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date('2026-10-14T00:00:00.000Z'),
    readdir: () => Object.keys(files),
    readFile: (path) => files[basename(path)]
  })
  assert.deepEqual(summary.skippedReasons, { 'waiver-unavailable': 1, 'hard-signals-unreadable': 1 })
  // and neither leaks the error text carried in the same record
  assert.equal(JSON.stringify(summary).includes('EROFS'), false)
})

// ---------------------------------------------------------------------------
// R4-3 / visibility (round 6). Two separate holes in the same report:
//  - a success record stamped ahead of this clock made the age negative, which read as
//    "collected recently" and silenced the whole starvation notice;
//  - the probe's "which signal could not be read" answer reached the run log but was
//    never aggregated, so `tokenboard status` could say *that* the waiver was refused
//    and *how many times*, but not what is broken — and under the R4-2 split, a blind
//    probe on an idle (or Windows) host no longer skips at all, so the reason count
//    would never show it either.
// ---------------------------------------------------------------------------

function runStamp(ms) {
  return new Date(ms).toISOString().replace(/:/g, '-')
}

test('a success record from the future does not silence the starvation notice', () => {
  const nowMs = Date.parse('2026-10-14T00:00:00.000Z')
  const files = {}
  for (let hour = 1; hour <= 6; hour += 1) {
    const name = `${runStamp(nowMs - hour * 3_600_000)}-skip${hour}.json`
    files[name] = JSON.stringify({ status: 'skipped', coordination: { skippedReason: 'resource-pressure' } })
  }
  // A checkpoint written by a clock that was ahead at the time, or restored from a snapshot.
  const futureName = `${runStamp(nowMs + 6 * 3_600_000)}-success.json`
  files[futureName] = JSON.stringify({ status: 'success' })

  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date(nowMs),
    readdir: () => Object.keys(files),
    readFile: (path) => files[basename(path)]
  })
  assert.equal(summary.starved, true, 'a timestamp ahead of this clock is not a recent collection')
  assert.match(summary.notice, /时钟/)
  assert.equal(summary.lastSuccessAt, new Date(nowMs + 6 * 3_600_000).toISOString(), 'the raw value is still shown')
  // Round 9 P3-B: the raw future instant does reach the pasteable report, so the record needs a
  // machine-readable marker rather than a reader parsing dates to learn it cannot be trusted. The
  // value itself stays untouched — consumers and existing assertions key on it verbatim.
  assert.equal(summary.lastSuccessInFuture, true)
})

test('status names which hard signals are not answering', () => {
  const nowMs = Date.parse('2026-10-14T00:00:00.000Z')
  const files = {
    [`${runStamp(nowMs - 3_600_000)}-a.json`]: JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: 'hard-signals-unreadable', hardEvidenceMissing: ['swap'] }
    }),
    [`${runStamp(nowMs - 2 * 3_600_000)}-b.json`]: JSON.stringify({
      status: 'success',
      coordination: { hardEvidenceMissing: ['memory'] }
    }),
    // anything outside the signal vocabulary is counted, never echoed: this output gets pasted
    // into issues, and the field is written by a probe whose detail can carry paths.
    [`${runStamp(nowMs - 3_600_000 - 1000)}-c.json`]: JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: 'hard-signals-unreadable', hardEvidenceMissing: ['/usr/bin/sysctl'] }
    })
  }
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date(nowMs),
    readdir: () => Object.keys(files),
    readFile: (path) => files[basename(path)]
  })
  assert.deepEqual(summary.hardEvidenceMissing, ['memory', 'swap'])
  assert.equal(summary.hardEvidenceMissingOther, 1)
  const rendered = JSON.stringify(summary)
  assert.equal(rendered.includes('sysctl'), false, 'a path must not reach the report')
  assert.equal(rendered.includes('/usr'), false)
})

test('a machine whose probes answer carries no blindness field at all', () => {
  const nowMs = Date.parse('2026-10-14T00:00:00.000Z')
  const files = {
    [`${runStamp(nowMs - 3_600_000)}-a.json`]: JSON.stringify({ status: 'success' }),
    [`${runStamp(nowMs - 2 * 3_600_000)}-b.json`]: JSON.stringify({ status: 'success' })
  }
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date(nowMs),
    readdir: () => Object.keys(files),
    readFile: (path) => files[basename(path)]
  })
  // This assertion stays here and is NOT vacuous: `hardEvidenceMissing` is written in the summary
  // layer of `collectRecentRunSummary` before `starvationFrom` can return early, so an unconditional
  // key would redden this (mutation M53: 3 cases). It is a different layer from
  // `lastSuccessInFuture`, which only exists inside the starvation notice, which is why the
  // `in summary` check in the 24-hour-floor case had to move to a notice-firing fixture.
  assert.equal('hardEvidenceMissing' in summary, false, 'a healthy week serialises as it did before')
  assert.equal('hardEvidenceMissingOther' in summary, false)
})

test('the starvation notice keeps its 24-hour floor, and a fresh success still clears it', () => {
  // R4-3 forbids silencing the defect by dropping the floor to 0. Two assertions make that
  // unfalsifiable-by-accident: the constant itself, and the fact that a recent success really does
  // clear the notice — so removing the floor turns this red instead of merely adding noise.
  assert.equal(starvationNoticeAfterMs, 24 * 60 * 60 * 1000)
  const nowMs = Date.parse('2026-10-14T00:00:00.000Z')
  const files = {}
  for (let hour = 1; hour <= 6; hour += 1) {
    files[`${runStamp(nowMs - hour * 3_600_000)}-skip${hour}.json`] = JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: 'resource-pressure' }
    })
  }
  files[`${runStamp(nowMs - 30 * 60 * 1000)}-fresh.json`] = JSON.stringify({ status: 'success' })
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date(nowMs),
    readdir: () => Object.keys(files),
    readFile: (path) => files[basename(path)]
  })
  assert.equal(summary.starved, undefined, 'a collection 30 minutes ago is not starvation')
  // No marker assertion here on purpose: this fixture returns early (`starved` is absent), so an
  // `in summary` check would be trivially true and could not catch an unconditional marker. That
  // assertion lives in `a host that has collected nothing for over a day reports the streak`,
  // where the notice actually fires.
})

// ---------------------------------------------------------------------------
// R7 P3-2. Everything above feeds `collectRecentRunSummary` hand-written fixtures, so the run-log
// field name is an agreement between `coordinator.mjs` (writer) and `status.mjs` (reader) that no
// test used to cross from one side to the other: renaming the key the coordinator writes left this
// file green, which is the same failure R4-4 described one layer up. This case drives the real
// writer and then reads what landed.
// ---------------------------------------------------------------------------

test('the record the coordinator writes is the record status aggregates', () => {
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z')
  const fs = memoryRuntime()
  const runs = []
  coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      now: () => nowMs,
      process: fakeProcess(930),
      // A real darwin probe with a dead swap reader: the coordinator decides the skip reason and
      // the record shape itself, nothing here is spelled by hand.
      resourcePressure: createResourcePressureProbe({
        platform: 'darwin',
        env: {},
        runCommand: (command, args) => {
          if (String(command).endsWith('/memory_pressure'))
            return { stdout: 'System-wide memory free percentage: 62%\n' }
          if (Array.isArray(args) && args.includes('vm.swapusage')) return { error: 'ENOENT', stdout: undefined }
          return { stdout: '' }
        },
        loadAverage: () => [151, 148, 120],
        cpuCount: 16
      }),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    }
  )
  assert.deepEqual(runs, [], 'the gate has to have deferred this run')

  // `.bounded-v1` is the run-log bound marker the writer maintains next to the records, so the
  // count is over `.json` names only — my first version asserted one file and caught the marker.
  const written = fs.readdir('/state/runs').filter((name) => name.endsWith('.json'))
  assert.equal(written.length, 1, 'the coordinator wrote exactly one run record')
  const record = JSON.parse(fs.readFile(`/state/runs/${written[0]}`, 'utf8'))
  assert.equal(record.status, 'skipped')
  assert.deepEqual(record.coordination.hardEvidenceMissing, ['swap'])

  // Second record: what a hand-edited or older-client file looks like, produced by *editing* the
  // coordinator's own output so the shape stays otherwise real. Anything off the signal vocabulary
  // must be counted and never echoed.
  record.coordination.hardEvidenceMissing = ['/usr/local/bin/sysctl']
  // A distinct reason, so the second record cannot be mistaken for a second count of the first one.
  record.coordination.skippedReason = 'resource-pressure'
  fs.writeFile('/state/runs/2026-12-30T11-45-00.000Z-foreign.json', JSON.stringify(record), { mode: 0o600 })

  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date(nowMs),
    readdir: (dir) => fs.readdir(dir),
    readFile: (path) => fs.readFile(path, 'utf8')
  })
  assert.deepEqual(summary.hardEvidenceMissing, ['swap'], 'the written key has to be the read key')
  assert.equal(summary.hardEvidenceMissingOther, 1)
  assert.equal(summary.skippedReasons['hard-signals-unreadable'], 1)
  assert.equal(summary.skippedReasons['resource-pressure'], 1)
  const rendered = JSON.stringify(summary)
  assert.equal(rendered.includes('sysctl'), false, 'no path may reach the report')
  assert.equal(rendered.includes('/usr'), false)
})

test('hardEvidenceMissing is a window union, not a claim about right now', () => {
  // R7 P3-1: the docs now state a 7-day window, so the window has to be falsifiable in both
  // directions. Reviewer fixture A reproduced here: the probe failed six days ago, the last five
  // days are clean, and the field still reports it — which is the intended semantics (narrowing to
  // the newest run would make a twice-a-day flake that self-heals invisible).
  const nowMs = Date.parse('2026-10-14T00:00:00.000Z')
  const files = {
    [`${runStamp(nowMs - 6 * 24 * 3_600_000)}-old.json`]: JSON.stringify({
      status: 'success',
      coordination: { hardEvidenceMissing: ['memory'] }
    }),
    [`${runStamp(nowMs - 3_600_000)}-clean.json`]: JSON.stringify({ status: 'success', coordination: {} }),
    // outside the documented window, so it must not appear
    [`${runStamp(nowMs - 8 * 24 * 3_600_000)}-ancient.json`]: JSON.stringify({
      status: 'success',
      coordination: { hardEvidenceMissing: ['io'] }
    })
  }
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date(nowMs),
    readdir: () => Object.keys(files),
    readFile: (path) => files[basename(path)]
  })
  assert.deepEqual(summary.hardEvidenceMissing, ['memory'], 'six days in, eight days out')
})

// ---------------------------------------------------------------------------
// G6 step 3: `complete` has to answer both columns. A round that exited 0 with an empty
// `degradedSources` but a pruned subtree is the shape #117 created, and reporting it as complete is
// the visibility regression this wave exists to close.
// ---------------------------------------------------------------------------

const partialRow = {
  schemaVersion: 'tokenboard-scheduled-sync/v1',
  source: 'all',
  status: 'success',
  startedAt: '2026-09-20T01:00:00.000Z',
  updatedAt: '2026-09-20T01:40:00.000Z',
  completedAt: '2026-09-20T01:40:00.000Z',
  exitCode: 0,
  partialSources: [{ source: 'claude-code', reason: 'depth|entries' }]
}

test('a round that only pruned a source is not complete', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: partialRow
  })
  assert.equal(status.scheduledSync.complete, false)
  assert.deepEqual(status.scheduledSync.partialSources, [{ source: 'claude-code', reason: 'depth|entries' }])
  assert.equal('degradedSources' in status.scheduledSync, false, 'the two columns stay separate')
  assert.match(status.scheduledSync.notice, /剪枝/)
})

test('a round that lost one source and pruned another says both, without merging them', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: {
      ...partialRow,
      status: 'failed',
      exitCode: 1,
      degradedSources: [{ source: 'codex', reason: 'scan-timeout' }]
    }
  })
  assert.equal(status.scheduledSync.complete, false)
  assert.deepEqual(status.scheduledSync.degradedSources, [{ source: 'codex', reason: 'scan-timeout' }])
  assert.deepEqual(status.scheduledSync.partialSources, [{ source: 'claude-code', reason: 'depth|entries' }])
  assert.match(status.scheduledSync.notice, /codex 未采完/)
  assert.match(status.scheduledSync.notice, /claude-code 被剪枝/)
})

test('a watched round with nothing skipped or pruned is complete and says nothing', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: { ...partialRow, partialSources: [], degradedSources: [] }
  })
  assert.equal(status.scheduledSync.complete, true)
  assert.equal('notice' in status.scheduledSync, false)
})

test('an unwitnessed row still carries no complete key', () => {
  const row = { ...partialRow }
  delete row.partialSources
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: row
  })
  assert.equal('complete' in status.scheduledSync, false, 'absence is unknown, not false')
})

// ---------------------------------------------------------------------------
// G6 closure items 7 / 14. Two columns naming the same source must be reported once with the
// degraded cause (not merged into `degradedSources`, and not repeated in the notice); and a
// `partialSources` reason off the closed set must not reach `status.mjs` even if a hand-edited state
// file got past the reader - it counts as `partialOther` and keeps `complete: false`.
// ---------------------------------------------------------------------------

test('a source in both degraded and partial columns is named once, with the degraded cause', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: {
      ...partialRow,
      degradedSources: [{ source: 'claude-code', reason: 'scan-timeout' }],
      // Both columns name claude-code; the degraded notice must not repeat it as pruned.
      partialSources: [
        { source: 'claude-code', reason: 'depth' },
        { source: 'codex', reason: 'entries' }
      ]
    }
  })
  assert.equal(status.scheduledSync.complete, false)
  assert.deepEqual(status.scheduledSync.degradedSources, [{ source: 'claude-code', reason: 'scan-timeout' }])
  assert.deepEqual(status.scheduledSync.partialSources, [
    { source: 'claude-code', reason: 'depth' },
    { source: 'codex', reason: 'entries' }
  ])
  assert.match(status.scheduledSync.notice, /claude-code 未采完/)
  assert.match(status.scheduledSync.notice, /codex 被剪枝/)
  assert.equal((status.scheduledSync.notice.match(/claude-code/g) || []).length, 1, 'no duplicate naming')
})

test('an unknown partial reason is counted as partialOther and never echoed', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: {
      ...partialRow,
      partialSources: [
        { source: 'claude-code', reason: 'depth' },
        { source: 'codex', reason: '/Users/dev/.codex/sessions was huge' }
      ]
    }
  })
  assert.equal(status.scheduledSync.complete, false)
  assert.deepEqual(status.scheduledSync.partialSources, [{ source: 'claude-code', reason: 'depth' }])
  assert.equal(status.scheduledSync.partialOther, 1)
  const rendered = JSON.stringify(status)
  assert.equal(rendered.includes('Users/dev'), false, 'a free-text reason must not reach the report')
  assert.equal(rendered.includes('was huge'), false)
})

test('a state row carrying its own partialOther count is reported and blocks completeness', () => {
  // This is the wiring item 14 asks for: the count the collector round recorded in the state file
  // (an unknown slug or word from a newer client) reaches `status` even when nothing survived the
  // closed set, so a rename cannot quietly read as a clean round.
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: { ...partialRow, partialSources: [], partialOther: 3 }
  })
  assert.equal(status.scheduledSync.complete, false)
  assert.equal(status.scheduledSync.partialOther, 3)
  assert.match(status.scheduledSync.notice, /3 条剪枝信号未能归类/)
})

test('a degraded round also reports its unattributed partial count', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: {
      ...partialRow,
      degradedSources: [{ source: 'qwen', reason: 'source-error' }],
      partialSources: [],
      partialOther: 2
    }
  })
  assert.equal(status.scheduledSync.complete, false)
  assert.match(status.scheduledSync.notice, /qwen 未采完/)
  assert.match(status.scheduledSync.notice, /2 条剪枝信号未能归类/)
})

test('a zero or absent partialOther is not a claim of hidden pruning', () => {
  const status = buildStatus({
    configPath: '/home/user/.tokenboard/config.json',
    config: {},
    hooks: {},
    deviceLink: {},
    scheduledSync: { ...partialRow, partialSources: [], partialOther: 0 }
  })
  assert.equal('partialOther' in status.scheduledSync, false)
  assert.equal(status.scheduledSync.complete, true, 'a watched round that lost nothing is complete')
  assert.equal('notice' in status.scheduledSync, false)
})
