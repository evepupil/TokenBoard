import assert from 'node:assert/strict'
import test from 'node:test'
import { isSupportedNodeVersion, minimumNodeRange, warnUnsupportedNodeVersion } from './node-version.mjs'

// The floor is the security floor, not the functional one: `node:sqlite` and
// `zstdDecompress` only need 22.15, but Node 22 below 22.23.4 and Node 24 below
// 24.22.1 carry the Brotli out-of-bounds write (CVE-2026-111497) and the TLS
// hostname-verification bypasses, and the collector sends the upload token over
// TLS. Node 23 and 25 are EOL and are excluded by the range rather than by a
// separate list. The floor warns rather than refuses: machines pinned to an
// older Node still sync, and the warning carries the security rationale.
test('accepts the first patched release of each supported line and anything newer', () => {
  for (const version of ['22.23.4', '22.24.0', '24.22.1', '24.99.0', '26.12.1', '26.13.0', '27.0.0']) {
    assert.equal(isSupportedNodeVersion(version), true, `${version} should be supported`)
  }
})

test('rejects unpatched and end-of-life lines', () => {
  for (const version of ['20.20.2', '22.18.0', '22.23.3', '23.11.1', '24.22.0', '25.9.0', '26.12.0']) {
    assert.equal(isSupportedNodeVersion(version), false, `${version} should be rejected`)
  }
})

test('rejects input that is not a Node version', () => {
  for (const version of ['', 'v', 'latest', '22', '22.23', '22.23.4-rc.1', undefined, null]) {
    assert.equal(isSupportedNodeVersion(version), false, `${String(version)} should be rejected`)
  }
})

test('accepts the process.versions.node shape that Node itself reports', () => {
  // process.versions.node never carries the `v` prefix, but `node --version` does.
  assert.equal(isSupportedNodeVersion('v24.22.1'), true)
  assert.equal(isSupportedNodeVersion('v22.18.0'), false)
})

test('the warning names the current version, the requirement, and the fix without refusing', () => {
  const output = []
  const warned = warnUnsupportedNodeVersion('22.18.0', { write: (text) => output.push(text) })
  assert.equal(warned, true, 'an unsupported Node must report that it warned')
  const text = output.join('')
  assert.match(text, /22\.18\.0/, 'the message must name the version actually running')
  assert.match(text, /\^22\.23\.4/, 'the message must state the requirement')
  assert.match(text, /upgrade Node/i)
  assert.match(text, /continuing/i, 'the message must say the command keeps running')
})

test('a supported Node produces no warning at all', () => {
  const output = []
  const warned = warnUnsupportedNodeVersion('24.22.1', { write: (text) => output.push(text) })
  assert.equal(warned, false)
  assert.equal(output.length, 0)
})

test('the supported floor is stated once so every caller and the docs agree', () => {
  assert.equal(minimumNodeRange, '^22.23.4 || ^24.22.1 || >=26.12.1')
})
