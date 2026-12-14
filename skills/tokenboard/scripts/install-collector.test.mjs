import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildBinaryInstallConfig, resolveInstallClientType } from './install-collector.mjs'
import { defaultReleaseRepo } from './client-binary.mjs'

const collectorScript = fileURLToPath(new URL('./install-collector.mjs', import.meta.url))

function runCollector(args, configDir = '/nonexistent-tokenboard-collector-test') {
  const result = spawnSync(process.execPath, [collectorScript, ...args], {
    encoding: 'utf8',
    env: { ...process.env, TOKENBOARD_CONFIG_DIR: configDir }
  })
  return { status: result.status, stderr: result.stderr, stdout: result.stdout }
}

// A staged perSource install must not be flipped to the GA binary default by
// a bare re-run: its all-source runs would start failing the
// mapping-consistency check, and no automatic migration repairs it. The guard
// follows the map's consensus — a uniform go map keeps the binary default,
// since forcing git would break its all runs the other way around.
test('a bare re-run keeps a staged checkout perSource install on the checkout', () => {
  const saved = { perSource: { pi: 'ts' } }
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved }), 'git')
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { perSource: { pi: 'ts', codex: 'git' } } }),
    'git'
  )
  assert.equal(resolveInstallClientType({ flags: { client: 'binary' }, env: {}, saved }), 'binary')
  assert.equal(resolveInstallClientType({ flags: {}, env: { TOKENBOARD_CLIENT: 'binary' }, saved }), 'binary')
  // A uniform go map agrees with the binary default; a mixed map cannot run
  // `all` under either client, so it gives no signal and the default stands.
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved: { perSource: { pi: 'go' } } }), 'binary')
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { perSource: { pi: 'go', codex: 'ts' } } }),
    'binary'
  )
  // A recorded machine-wide client outranks the staging heuristic; the GA
  // default for everything else stays binary.
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { clientType: 'binary', perSource: { pi: 'ts' } } }),
    'binary'
  )
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved: {} }), 'binary')
})

test('a bare re-run keeps a checkout when the config pins a fork or ref', () => {
  // A recorded fork mirror (repoUrl) or pinned ref (repoRef) is an explicit
  // source choice; the GA binary default would silently drop it, so the same
  // guard that protects staged perSource installs covers these too.
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { repoUrl: 'https://github.com/someone/TokenBoard.git' } }),
    'git'
  )
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved: { repoRef: 'release-branch' } }), 'git')
  // A pin carried by this invocation's flags or environment is the same
  // explicit choice as a recorded one.
  assert.equal(resolveInstallClientType({ flags: { 'repo-ref': 'release-branch' }, env: {}, saved: {} }), 'git')
  assert.equal(
    resolveInstallClientType({ flags: {}, env: { TOKENBOARD_REPO_REF: 'release-branch' }, saved: {} }),
    'git'
  )
  assert.equal(
    resolveInstallClientType({
      flags: { 'repo-url': 'https://github.com/someone/TokenBoard.git' },
      env: {},
      saved: {}
    }),
    'git'
  )
  // An explicit client flag still wins over the pin.
  assert.equal(
    resolveInstallClientType({ flags: { client: 'binary', 'repo-ref': 'release-branch' }, env: {}, saved: {} }),
    'binary'
  )
  // The project-default repoUrl alone is not a pin.
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { repoUrl: 'https://github.com/evepupil/TokenBoard.git' } }),
    'binary'
  )
  // Explicit choices still outrank the pin.
  assert.equal(
    resolveInstallClientType({
      flags: { client: 'binary' },
      env: {},
      saved: { repoUrl: 'https://github.com/someone/TokenBoard.git' }
    }),
    'binary'
  )
  assert.equal(
    resolveInstallClientType({ flags: {}, env: { TOKENBOARD_CLIENT: 'binary' }, saved: { repoRef: 'main' } }),
    'binary'
  )
  assert.equal(
    resolveInstallClientType({ flags: {}, env: {}, saved: { clientType: 'binary', repoRef: 'main' } }),
    'binary'
  )
  // A ref naming the default branch is not a pin: the deployed install page
  // passes --repo-ref master to every official install prompt, and treating
  // it as an explicit choice would keep those installs off the binary client.
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved: { repoRef: 'master' } }), 'binary')
  assert.equal(resolveInstallClientType({ flags: {}, env: {}, saved: { repoRef: 'main' } }), 'binary')
  assert.equal(resolveInstallClientType({ flags: { 'repo-ref': 'master' }, env: {}, saved: {} }), 'binary')
  assert.equal(resolveInstallClientType({ flags: {}, env: { TOKENBOARD_REPO_REF: 'main' }, saved: {} }), 'binary')
})

test('a bare --release-repo fails with one line instead of a stack', () => {
  const result = runCollector(['--client', 'binary', '--release-repo'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--release-repo requires a value/)
  assert.equal(result.stderr.includes('at Object'), false)
  assert.equal(result.stderr.trim().split('\n').length, 1)
})

test('a bare --release-tag fails with one line instead of installing latest', () => {
  const result = runCollector(['--client', 'binary', '--release-tag'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--release-tag requires a value/)
  assert.equal(result.stderr.trim().split('\n').length, 1)
})

// A config that exists but cannot be parsed must stop the install before anything is
// downloaded; the message names the file and the parse position, never its contents.
test('a malformed saved config stops the install instead of using defaults', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-installer-config-'))
  try {
    // The unquoted value makes V8 echo source text ("...tb_supersec...") in its
    // parse message; a value-less syntax error would make the leak assertion
    // vacuous. The short fragment keeps the check meaningful under V8's truncation.
    writeFileSync(join(directory, 'config.json'), '{"uploadToken": tb_supersecret_XYZ}')
    const result = runCollector(['--client', 'binary'], directory)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /not valid JSON/)
    assert.equal(result.stderr.includes('supersec'), false, 'the parse message must not echo config content')
    assert.equal(result.stderr.trim().split('\n').length, 1)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the retired git install plan is gone', async () => {
  const module = await import('./install-collector.mjs')
  assert.equal(module.buildInstallCollectorPlan, undefined)
  assert.equal(module.resolveGitInstallOptions, undefined)
})

test('a binary install records a non-default release source', () => {
  assert.deepEqual(
    buildBinaryInstallConfig({ repo: 'other/TokenBoard', baseUrl: 'https://github.example', updatedAt: 'now' }),
    {
      clientType: 'binary',
      updatedAt: 'now',
      releaseRepo: 'other/TokenBoard',
      releaseBaseUrl: 'https://github.example'
    }
  )
})

test('a default-source binary install records only the switch', () => {
  assert.deepEqual(buildBinaryInstallConfig({ repo: defaultReleaseRepo, updatedAt: 'now' }), {
    clientType: 'binary',
    updatedAt: 'now'
  })
})

// A machine recorded a non-default feed and now asks for the default one. The
// record must be cleared, not left behind: every later self-update resolves
// the feed on its own, and a surviving override would keep following the old
// (possibly retired) feed and refuse to move.
test('an explicit default feed clears a recorded override', () => {
  assert.deepEqual(
    buildBinaryInstallConfig({ repo: defaultReleaseRepo, explicitRepo: true, explicitBase: true, updatedAt: 'now' }),
    { clientType: 'binary', updatedAt: 'now', releaseRepo: null, releaseBaseUrl: null }
  )
})

// The empty inline form is the documented way to clear a recorded base URL.
test('an explicit empty base URL clears a recorded base URL', () => {
  assert.deepEqual(
    buildBinaryInstallConfig({
      repo: 'other/TokenBoard',
      baseUrl: undefined,
      explicitBase: true,
      updatedAt: 'now'
    }),
    { clientType: 'binary', updatedAt: 'now', releaseRepo: 'other/TokenBoard', releaseBaseUrl: null }
  )
})

// The git client is retired (issue #59): the installer refuses it before any
// clone, with the migration steps. The refusal covers both the explicit flag
// and a recorded clientType, since a recorded 'git' is the shape a v0.5.x
// rollback leaves behind.
test('the installer refuses the retired git client', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-install-git-retired-'))
  try {
    const result = runCollector(['--client', 'git'], directory)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /retired in v0\.6\.0/)
    assert.match(result.stderr, /--to-binary/)
    // Refusal precedes the clone: the collector checkout was never created.
    assert.equal(existsSync(join(directory, 'TokenBoard')), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the installer refuses a recorded git clientType and names it', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tokenboard-install-git-recorded-'))
  try {
    writeFileSync(join(directory, 'config.json'), JSON.stringify({ clientType: 'git' }))
    const result = runCollector([], directory)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /recorded clientType/)
    assert.match(result.stderr, /--to-binary/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
