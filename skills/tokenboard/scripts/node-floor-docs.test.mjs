import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { minimumNodeRange } from './node-version.mjs'

const scriptPath = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url))
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const declaredPackages = [
  'package.json',
  'apps/web/package.json',
  'packages/collector/package.json',
  'packages/usage-core/package.json'
]

// The engine range lives in four manifests, a .npmrc, a runtime warning and two
// docs. Drift between them is silent: a manifest that still says 22.18 would
// describe a floor the docs no longer state, and the warning text would quote a
// different range than the one users are told to install.
test('every workspace manifest declares the same Node floor', () => {
  for (const manifest of declaredPackages) {
    const { engines } = JSON.parse(readFileSync(join(repoRoot, manifest), 'utf8'))
    assert.equal(engines?.node, minimumNodeRange, `${manifest} must declare engines.node as ${minimumNodeRange}`)
  }
})

test('the repository leaves engines advisory so an older Node still installs', () => {
  const npmrc = readFileSync(join(repoRoot, '.npmrc'), 'utf8')
  assert.doesNotMatch(
    npmrc,
    /^engine-strict=true$/m,
    'engine-strict turns an engine mismatch into a hard install failure; the floor warns instead of blocking'
  )
})

// The floor warns instead of refusing: a machine pinned to an older Node still
// syncs, and binary clients run no Node-specific collector APIs at all. The
// warning must reach stderr and the entry point must keep going past the check.
for (const name of ['setup.mjs', 'sync.mjs', 'install-collector.mjs']) {
  test(`${name} warns but keeps running on an unsupported Node`, () => {
    const root = mkdtempSync(join(tmpdir(), 'tokenboard-node-floor-'))
    const preload = join(root, 'pretend-old-node.mjs')
    const stateDir = join(root, 'state')
    const collectorDir = join(root, 'collector')
    // Every command the entry point could shell out to (a clone, corepack, the
    // collector itself) resolves to a shim that records the call and fails. A
    // recorded call proves the entry point ran past the version check instead of
    // refusing before any side effect.
    const shimDir = join(root, 'bin')
    const markerPath = join(root, 'spawned-commands.log')
    mkdirSync(shimDir, { recursive: true })
    for (const command of ['git', 'corepack', 'pnpm', 'npm', 'bun']) {
      writeFileSync(join(shimDir, command), `#!/bin/sh\necho "$0" >> '${markerPath}'\nexit 1\n`, { mode: 0o755 })
    }
    // process.versions.node is non-writable but configurable, so a preload can
    // replace it before the entry point reads the floor.
    writeFileSync(
      preload,
      "Object.defineProperty(process.versions, 'node', { value: '22.18.0', configurable: true, writable: true, enumerable: true })\n"
    )
    try {
      // Windows rejects a bare drive path as an ESM specifier ("C:" reads as a
      // protocol), so the preload has to be passed as a file:// URL there.
      const args = ['--import', pathToFileURL(preload).href, scriptPath(name)]
      // Pin the git install path so the run reaches a shimmed `git` spawn; the
      // default binary install would go straight to a release download instead.
      if (name === 'install-collector.mjs') args.push('--client', 'git')
      const result = spawnSync(process.execPath, args, {
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          PATH: `${shimDir}:/usr/bin:/bin`,
          HOME: root,
          TMPDIR: process.env.TMPDIR || tmpdir(),
          TOKENBOARD_CONFIG_DIR: stateDir,
          TOKENBOARD_COLLECTOR_DIR: collectorDir,
          TOKENBOARD_LOG_DIR: join(stateDir, 'logs'),
          TOKENBOARD_BASE_URL: 'http://127.0.0.1:1',
          TOKENBOARD_REPO_URL: 'http://127.0.0.1:1/tokenboard.git',
          TOKENBOARD_TRIGGER: 'MCP_TOOL'
        }
      })

      assert.match(result.stderr, /Node\.js 22\.18\.0/, 'the warning must name the version actually running')
      assert.match(result.stderr, /\^22\.23\.4/, 'the warning must state the supported floor')
      assert.match(result.stderr, /continuing/i, 'the warning must say the run continues')
      assert.doesNotMatch(result.stderr, /and run the command again/, 'the old refusal must be gone')
      if (name === 'install-collector.mjs') {
        assert.equal(existsSync(markerPath), true, `${name} must keep running past the version check`)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

// The floors also live in README.md and SKILL.md's troubleshooting text; no script reads
// either, so a bump that skips them leaves the docs telling users to install a release with
// the TLS bypasses. Derive the expected strings from minimumNodeRange instead of repeating
// them here, so this test follows the range wherever it moves.
test('README and SKILL.md name every supported Node floor', () => {
  const versions = minimumNodeRange.match(/\d+\.\d+\.\d+/g) ?? []
  assert.ok(versions.length >= 3, `unexpected minimumNodeRange: ${minimumNodeRange}`)
  const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8')
  const skill = readFileSync(join(repoRoot, 'skills/tokenboard/SKILL.md'), 'utf8')
  assert.ok(readme.includes(minimumNodeRange), 'README must quote the exact engines range')
  for (const version of versions) {
    assert.ok(skill.includes(`${version} (`), `SKILL.md troubleshooting must name ${version}`)
  }
})
