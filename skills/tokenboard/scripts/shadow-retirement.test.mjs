import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const scriptsDir = fileURLToPath(new URL('.', import.meta.url))

// The dual-run harness was retired with the TypeScript collector (issue #59,
// v0.7.0). Its log is no longer written by anything, so status must not keep
// reporting a block derived from it — an operator reading a stale trend would
// believe a comparison still runs.
test('the dual-run harness is gone and status no longer reports it', () => {
  assert.equal(existsSync(join(scriptsDir, 'shadow-dual-run.mjs')), false)

  const status = readFileSync(join(scriptsDir, 'status.mjs'), 'utf8')
  assert.doesNotMatch(status, /shadow-dual-run/)
  assert.doesNotMatch(status, /shadowDualRun/)
})
