import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { normalizeMemoryPath } from './coordinator-test-helpers.mjs'
import {
  clearServerDeferral,
  listServerDeferrals,
  maxServerDeferralWaitMs,
  readServerDeferral,
  uploadDeferralFileName
} from './upload-deferral.mjs'

const now = () => Date.parse('2026-11-29T10:00:00.000Z')

function readerFor(content) {
  const calls = []
  const readFile = (path) => {
    calls.push(path)
    if (content === undefined) {
      const error = new Error('no such file')
      error.code = 'ENOENT'
      throw error
    }
    return content
  }
  return { calls, readFile }
}

test('reads the floor recorded under the exact source', () => {
  const { calls, readFile } = readerFor(
    JSON.stringify({ version: 1, sources: { codex: { resumeNotBefore: '2026-11-29T10:02:00.000Z', reason: '429' } } })
  )
  const wait = readServerDeferral({ stateDir: '/state', source: 'codex', now, readFile })
  assert.deepEqual(wait, {
    resumeNotBefore: '2026-11-29T10:02:00.000Z',
    remainingMs: 120_000,
    reason: '429'
  })
  // Memory-path normalization keeps the assertion stable under path.win32 (`\state\...`),
  // which is how CI's skill-windows job joins the same paths.
  assert.equal(calls.length, 1)
  assert.equal(normalizeMemoryPath(calls[0]), `/state/${uploadDeferralFileName}`)
})

test('falls back to the all-source record and keeps the later of the two', () => {
  const content = JSON.stringify({
    version: 1,
    sources: {
      all: { resumeNotBefore: '2026-11-29T10:05:00.000Z', reason: 'all' },
      codex: { resumeNotBefore: '2026-11-29T10:01:00.000Z', reason: 'codex' }
    }
  })
  const { readFile } = readerFor(content)
  const wait = readServerDeferral({ stateDir: '/state', source: 'codex', now, readFile })
  assert.equal(wait.resumeNotBefore, '2026-11-29T10:05:00.000Z')
  assert.equal(wait.remainingMs, 300_000)
})

test('ignores expired and unparseable instants, and a missing file', () => {
  const expired = JSON.stringify({
    version: 1,
    sources: {
      all: { resumeNotBefore: '2026-11-29T09:00:00.000Z', reason: 'old' },
      codex: { resumeNotBefore: 'not-a-date', reason: 'broken' }
    }
  })
  assert.equal(
    readServerDeferral({ stateDir: '/state', source: 'all', now, readFile: readerFor(expired).readFile }),
    null
  )
  assert.equal(
    readServerDeferral({ stateDir: '/state', source: 'codex', now, readFile: readerFor(expired).readFile }),
    null
  )
  assert.equal(
    readServerDeferral({ stateDir: '/state', source: 'all', now, readFile: readerFor(undefined).readFile }),
    null
  )
})

test('treats malformed JSON and unexpected shapes as no floor', () => {
  for (const content of ['{"version":1,"sources":', '[]', 'null', '{"version":1}', '{"sources":{"all":null}}']) {
    assert.equal(
      readServerDeferral({ stateDir: '/state', source: 'all', now, readFile: readerFor(content).readFile }),
      null
    )
  }
})

test('a per-source chain ignores another source’s floor', () => {
  const content = JSON.stringify({
    version: 1,
    sources: { claude: { resumeNotBefore: '2026-11-29T11:00:00.000Z', reason: '429' } }
  })
  assert.equal(
    readServerDeferral({ stateDir: '/state', source: 'codex', now, readFile: readerFor(content).readFile }),
    null
  )
})

test('lists active floors for status and omits expired ones', () => {
  const content = JSON.stringify({
    version: 1,
    sources: {
      all: { resumeNotBefore: '2026-11-29T10:05:00.000Z', reason: 'rate limited' },
      codex: { resumeNotBefore: '2026-11-29T09:00:00.000Z', reason: 'expired' }
    }
  })
  const listed = listServerDeferrals({ stateDir: '/state', now, readFile: readerFor(content).readFile })
  // status never carries the recorded reason text (collector error text), only the instant.
  assert.deepEqual(listed, { all: { resumeNotBefore: '2026-11-29T10:05:00.000Z' } })
  const empty = JSON.stringify({ version: 1, sources: { codex: { resumeNotBefore: '2026-11-29T09:00:00.000Z' } } })
  assert.equal(listServerDeferrals({ stateDir: '/state', now, readFile: readerFor(empty).readFile }), null)
  assert.equal(listServerDeferrals({ stateDir: '/state', now, readFile: readerFor(undefined).readFile }), null)
})

test('a floor beyond the read horizon is treated as absent', () => {
  const content = JSON.stringify({
    version: 1,
    sources: { all: { resumeNotBefore: '2026-11-30T12:00:01.000Z', reason: 'clock skewed' } }
  })
  // 26 hours out: a collector writing itself would cap at one day; anything later is a
  // corrupt file or a backwards clock, and must not disable the retry chain.
  assert.equal(
    readServerDeferral({ stateDir: '/state', source: 'all', now, readFile: readerFor(content).readFile }),
    null
  )
  assert.equal(listServerDeferrals({ stateDir: '/state', now, readFile: readerFor(content).readFile }), null)
})

test('the chain wait cap is a documented constant', () => {
  assert.equal(maxServerDeferralWaitMs, 300_000)
})

// The implementation keys files through path.join, so on Windows-hosted CI the paths are
// `\state\...`; the fixture must join the same way or the reader sees "no such file".
const deferralPath = () => join('/state', uploadDeferralFileName)

function writerFor(content) {
  const files = new Map()
  const target = deferralPath()
  if (content !== undefined) files.set(target, content)
  const calls = []
  const writer = {
    readFile: (path) => {
      if (!files.has(path)) {
        const error = new Error('no such file')
        error.code = 'ENOENT'
        throw error
      }
      return files.get(path)
    },
    writeFile: (path, value, options) => {
      calls.push(['write', path, options])
      files.set(path, String(value))
    },
    rename: (from, to) => {
      calls.push(['rename', from, to])
      files.set(to, files.get(from))
      files.delete(from)
    },
    unlink: (path) => {
      calls.push(['unlink', path])
      if (!files.has(path)) {
        const error = new Error('no such file')
        error.code = 'ENOENT'
        throw error
      }
      files.delete(path)
    }
  }
  return { files, calls, writer }
}

function deferredFile(sources) {
  return JSON.stringify({ version: 1, sources })
}

test('clearing a per-source floor keeps the other sources and writes atomically', () => {
  const { files, calls, writer } = writerFor(
    deferredFile({
      codex: { resumeNotBefore: '2026-11-29T10:30:00.000Z', reason: '429' },
      all: { resumeNotBefore: '2026-11-29T10:20:00.000Z', reason: '429' }
    })
  )
  const cleared = clearServerDeferral({ stateDir: '/state', source: 'codex', now, ...writer })
  assert.equal(cleared, true)
  const remaining = JSON.parse(files.get(deferralPath()))
  assert.deepEqual(Object.keys(remaining.sources), ['all'])
  assert.deepEqual(
    calls.map(([kind]) => kind),
    ['write', 'rename']
  )
  // The temp file was renamed away, not left behind.
  assert.deepEqual(
    [...files.keys()].filter((path) => path.includes('.tmp-')),
    []
  )
})

test('an all-source success removes every recorded floor and the file', () => {
  const { files, writer } = writerFor(
    deferredFile({
      codex: { resumeNotBefore: '2026-11-29T10:30:00.000Z', reason: '429' },
      all: { resumeNotBefore: '2026-11-29T10:20:00.000Z', reason: '429' }
    })
  )
  assert.equal(clearServerDeferral({ stateDir: '/state', source: 'all', now, ...writer }), true)
  assert.equal(files.has(deferralPath()), false)
})

test('clearing a per-source floor leaves an all-source floor in place', () => {
  const { files, writer } = writerFor(
    deferredFile({ all: { resumeNotBefore: '2026-11-29T10:20:00.000Z', reason: '429' } })
  )
  assert.equal(clearServerDeferral({ stateDir: '/state', source: 'codex', now, ...writer }), false)
  assert.ok(files.has(deferralPath()))
})

test('clearing reports nothing to do for a missing or malformed file', () => {
  for (const content of [undefined, '{"version":1,"sources":']) {
    const { writer } = writerFor(content)
    assert.equal(clearServerDeferral({ stateDir: '/state', source: 'all', now, ...writer }), false)
  }
})

test('clearing reports nothing to do when the source has no floor', () => {
  const { files, calls, writer } = writerFor(
    deferredFile({ all: { resumeNotBefore: '2026-11-29T10:20:00.000Z', reason: '429' } })
  )
  assert.equal(clearServerDeferral({ stateDir: '/state', source: 'codex', now, ...writer }), false)
  assert.deepEqual(calls, [])
  assert.ok(files.has(deferralPath()))
})
