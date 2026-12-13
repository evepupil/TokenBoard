import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const collectorRoot = join(repoRoot, 'packages', 'collector')

// The retired collector entrypoint's last job is to explain the migration.
// It must be self-contained (no import of a deleted source), exit nonzero,
// and print the two commands that actually exist.
test('the retired collector is a self-contained tombstone with migration guidance', () => {
  const cli = readFileSync(join(collectorRoot, 'src', 'cli.ts'), 'utf8')
  assert.doesNotMatch(cli, /\bfrom\s+['"]\.\//, 'the tombstone must not import deleted sources')

  // Plain node runs the tombstone: the file carries no TypeScript syntax, and
  // the Windows skill job runs this suite on a checkout with no node_modules,
  // so `--import tsx` is not available there.
  const result = spawnSync(process.execPath, ['src/cli.ts', 'sync'], {
    cwd: collectorRoot,
    encoding: 'utf8',
    timeout: 30_000
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout + result.stderr, /upgrade\.mjs --to-binary/)
  assert.match(result.stdout + result.stderr, /ts-collector-final/)
})

test('the tombstone keeps its package shape without a deleted bin target', () => {
  const pkg = JSON.parse(readFileSync(join(collectorRoot, 'package.json'), 'utf8'))
  assert.equal(pkg.bin, undefined)
  assert.deepEqual(pkg.dependencies, {
    '@tokenboard/usage-core': 'workspace:*',
    ccusage: '20.0.33'
  })
  const files = readdirSync(join(collectorRoot, 'src')).sort()
  assert.deepEqual(files, ['cli.ts'])
})
