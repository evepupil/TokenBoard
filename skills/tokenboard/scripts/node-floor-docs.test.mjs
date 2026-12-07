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
  // A bare `engine-strict` key on its own line parses as true, so match that too.
  assert.doesNotMatch(
    npmrc,
    /^\s*engine-strict\s*(?:=|$)/m,
    'engine-strict (any spelling, including a bare key) turns an engine mismatch into a hard install failure; the floor warns instead of blocking'
  )
})

// The floor warns instead of refusing: a machine pinned to an older Node still
// syncs, and binary clients run no Node-specific collector APIs at all. The
// warning must reach stderr and the entry point must keep going. An invalid
// config makes each entry fail *after* the version check — seeing that error
// proves the check did not refuse, and it needs no child process, so the proof
// holds on every platform (a shimmed `git` on PATH does not execute on Windows).
for (const name of ['setup.mjs', 'sync.mjs', 'install-collector.mjs']) {
  test(`${name} warns but keeps running on an unsupported Node`, () => {
    const root = mkdtempSync(join(tmpdir(), 'tokenboard-node-floor-'))
    const preload = join(root, 'pretend-old-node.mjs')
    const stateDir = join(root, 'state')
    mkdirSync(stateDir, { recursive: true })
    // The config parser reports this without quoting the file contents (the
    // config holds the upload token), and it runs after the version check.
    writeFileSync(join(stateDir, 'config.json'), '{bad')
    // process.versions.node is non-writable but configurable, so a preload can
    // replace it before the entry point reads the floor.
    writeFileSync(
      preload,
      "Object.defineProperty(process.versions, 'node', { value: '22.18.0', configurable: true, writable: true, enumerable: true })\n"
    )
    try {
      // Windows rejects a bare drive path as an ESM specifier ("C:" reads as a
      // protocol), so the preload has to be passed as a file:// URL there.
      // Windows Task Scheduler discards the task's stderr, so a scheduled sync
      // must also mirror the warning into the log; run the sync case in
      // scheduled mode and assert the file.
      const scheduledEnv = name === 'sync.mjs' ? { TOKENBOARD_SCHEDULED_SYNC: '1' } : {}
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, scriptPath(name)], {
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          HOME: root,
          TMPDIR: process.env.TMPDIR || tmpdir(),
          TOKENBOARD_CONFIG_DIR: stateDir,
          TOKENBOARD_COLLECTOR_DIR: join(root, 'collector'),
          TOKENBOARD_LOG_DIR: join(stateDir, 'logs'),
          TOKENBOARD_BASE_URL: 'http://127.0.0.1:1',
          TOKENBOARD_REPO_URL: 'http://127.0.0.1:1/tokenboard.git',
          TOKENBOARD_TRIGGER: 'MCP_TOOL',
          ...scheduledEnv
        }
      })

      assert.match(result.stderr, /Node\.js 22\.18\.0/, 'the warning must name the version actually running')
      assert.match(result.stderr, /\^22\.23\.4/, 'the warning must state the supported floor')
      assert.match(result.stderr, /continuing/i, 'the warning must say the run continues')
      assert.doesNotMatch(result.stderr, /and run the command again/, 'the old refusal must be gone')
      assert.match(result.stderr, /config is not valid JSON/, `${name} must keep running past the version check`)
      if (name === 'sync.mjs') {
        const errLog = join(stateDir, 'logs', 'daily-sync.err.log')
        if (process.platform === 'darwin') {
          // launchd already redirects the job's stderr into this file, so the mirror is
          // skipped on macOS; the spawn here has no launchd, so the file must not exist.
          assert.equal(existsSync(errLog), false, 'macOS relies on the launchd stderr capture, not the mirror')
        } else {
          assert.ok(existsSync(errLog), 'a scheduled sync must mirror the warning into the error log')
          assert.match(readFileSync(errLog, 'utf8'), /outside the supported range/)
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

// upgrade.mjs is the fourth entry and the one whose refusal would strand old
// machines with no upgrade path at all, but it cannot be spawned like the
// others (a real run would download a release), so its wiring is pinned in the
// source: the warning and the --help short-circuit must stay in the entry block.
test('upgrade.mjs wires the version warning in its entry block', () => {
  const source = readFileSync(scriptPath('upgrade.mjs'), 'utf8')
  const entry = source.slice(source.indexOf('if (isMainModule(import.meta.url))'))
  assert.match(entry, /warnUnsupportedNodeVersion\(process\.versions\.node\)/)
  assert.match(entry, /hasHelpFlag/)
})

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
