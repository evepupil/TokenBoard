import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  isScheduledSyncState,
  readScheduledSyncState,
  scheduledSyncStateFileName,
  scheduledSyncStatePath,
  writeScheduledSyncState
} from './scheduled-sync-state.mjs'
import { usageSources } from './usage-sources.mjs'

test('scheduled sync state is written atomically with canonical timestamps', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-state-'))
  try {
    const state = writeScheduledSyncState({
      stateDir,
      source: 'all',
      status: 'success',
      startedAt: '2026-09-20T09:00:00+08:00',
      updatedAt: Date.parse('2026-09-20T01:05:00.000Z'),
      completedAt: new Date('2026-09-20T01:05:00.000Z'),
      exitCode: 0,
      error: 'private detail must not be exposed by status'
    })

    assert.deepEqual(state, {
      schemaVersion: 'tokenboard-scheduled-sync/v1',
      source: 'all',
      status: 'success',
      startedAt: '2026-09-20T01:00:00.000Z',
      updatedAt: '2026-09-20T01:05:00.000Z',
      completedAt: '2026-09-20T01:05:00.000Z',
      exitCode: 0,
      error: 'private detail must not be exposed by status'
    })
    assert.deepEqual(readScheduledSyncState(scheduledSyncStatePath(stateDir)), state)
    assert.doesNotMatch(readFileSync(scheduledSyncStatePath(stateDir), 'utf8'), /\.tmp-/)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// An exit code outside 0-255 cannot come from a process, so writing one would put a value
// in the state file that no reader can act on. Silently dropping it is worse: an absent
// exitCode is how a still-running or never-finished run reads. The module already throws
// for an out-of-contract `status`, and this follows that treatment.
test('scheduled sync state rejects an exit code outside the process range', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-state-'))
  try {
    for (const exitCode of [-1, 256, 1.5, Number.NaN]) {
      assert.throws(
        () =>
          writeScheduledSyncState({
            stateDir,
            source: 'all',
            status: 'failed',
            updatedAt: Date.parse('2026-09-20T01:05:00.000Z'),
            exitCode
          }),
        /Invalid TokenBoard scheduled sync exit code/
      )
    }
    // The boundary values are still accepted.
    for (const exitCode of [0, 1, 75, 255]) {
      const state = writeScheduledSyncState({
        stateDir,
        source: 'all',
        status: 'failed',
        updatedAt: Date.parse('2026-09-20T01:05:00.000Z'),
        exitCode
      })
      assert.equal(state.exitCode, exitCode)
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('scheduled sync state isolates non-all sources while preserving the all-source path', () => {
  const stateDir = join(tmpdir(), 'tokenboard-scheduled-state-paths')

  assert.equal(scheduledSyncStatePath(stateDir), join(stateDir, 'scheduled-sync-state.json'))
  assert.equal(scheduledSyncStatePath(stateDir, 'all'), join(stateDir, 'scheduled-sync-state.json'))
  assert.equal(scheduledSyncStatePath(stateDir, 'codex'), join(stateDir, 'scheduled-sync-state.codex.json'))
  assert.equal(scheduledSyncStatePath(stateDir, 'claude-code'), join(stateDir, 'scheduled-sync-state.claude-code.json'))
  assert.notEqual(scheduledSyncStatePath(stateDir, 'codex'), scheduledSyncStatePath(stateDir, 'claude-code'))
})

test('scheduled sync state rejects malformed timestamps and exposes invalid state', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-state-invalid-'))
  try {
    const path = scheduledSyncStatePath(stateDir)
    writeFileSync(
      path,
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync/v1',
        source: 'all',
        status: 'success',
        startedAt: '2026-09-20',
        updatedAt: '2026-09-20T01:05:00.000Z'
      })
    )
    assert.deepEqual(readScheduledSyncState(path), { status: 'invalid' })
    assert.equal(isScheduledSyncState({}), false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('scheduled sync state reports an unreadable state path instead of treating it as missing', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-state-unreadable-'))
  try {
    const path = scheduledSyncStatePath(stateDir)
    writeFileSync(path, '{}')
    const error = new Error('permission denied')
    error.code = 'EACCES'
    assert.throws(
      () =>
        readScheduledSyncState(path, {
          readFile: () => {
            throw error
          }
        }),
      /permission denied/
    )
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// A scheduled run writes its `running` row before the sync lock is taken, so this writer is
// the first thing that touches the state directory. With `link/` lstat followed the final
// symlink and reported the target as a plain directory, and with `link/.` the dot segment
// survived a check that only trimmed separators — either shape wrote the state file and
// chmodded the target before the sync refused the directory.
test('scheduled sync state refuses a symlinked state directory written with a trailing separator or dot', () => {
  if (process.platform === 'win32') return
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-state-link-'))
  const real = join(root, 'real')
  mkdirSync(real, { recursive: true })
  const link = join(root, 'link')
  symlinkSync(real, link)
  try {
    for (const stateDir of [`${link}/`, `${link}/.`]) {
      assert.throws(
        () => writeScheduledSyncState({ stateDir, source: 'all', status: 'running' }),
        /must not be a symbolic link/
      )
    }
    assert.deepEqual(readdirSync(real), [], 'nothing may be written through the link')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// The scheduled collector can skip a source (a scan that ran out of its budget) and still exit
// 0, so the run row alone cannot tell a complete round from a partial one. The per-source
// markers therefore have to survive the round trip: a writer that dropped them silently would
// look exactly like a run with no failures, which is the bug this field exists to remove.
// Only the source slug and a reason *category* are storable — the collector's own message
// carries absolute paths and is never written here.
test('scheduled sync state keeps degraded source markers through a write and read round trip', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-degraded-'))
  try {
    const degradedSources = [
      { source: 'claude-code', reason: 'scan-timeout' },
      { source: 'codex', reason: 'source-error' }
    ]
    const state = writeScheduledSyncState({
      stateDir,
      source: 'all',
      status: 'success',
      startedAt: '2026-12-23T16:00:00.000Z',
      updatedAt: '2026-12-23T16:41:00.000Z',
      completedAt: '2026-12-23T16:41:00.000Z',
      exitCode: 0,
      degradedSources,
      collection: { upserted: 4, skipped: 231 }
    })

    assert.deepEqual(state.degradedSources, degradedSources)
    assert.deepEqual(state.collection, { upserted: 4, skipped: 231 })
    assert.deepEqual(readScheduledSyncState(scheduledSyncStatePath(stateDir)), state)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// A run that was captured cleanly and had nothing skipped must be distinguishable from a run
// whose state file predates the field, so the writer keeps the empty array rather than
// dropping the key. Extra properties on an entry (the collector's raw message, a path) are
// reduced away instead of being persisted.
test('scheduled sync state writes an empty degraded list and strips anything but the marker', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-degraded-empty-'))
  try {
    const withEntries = writeScheduledSyncState({
      stateDir,
      source: 'all',
      status: 'success',
      updatedAt: '2026-12-23T16:41:00.000Z',
      degradedSources: [
        {
          source: 'claude-code',
          reason: 'scan-timeout',
          detail: 'claude-code scan timed out; the run stopped reading /Users/dev/.claude/projects/x.jsonl'
        }
      ]
    })
    assert.deepEqual(withEntries.degradedSources, [{ source: 'claude-code', reason: 'scan-timeout' }])
    assert.doesNotMatch(readFileSync(scheduledSyncStatePath(stateDir), 'utf8'), /Users|\bdetail\b|timed out/)

    const clean = writeScheduledSyncState({
      stateDir,
      source: 'all',
      status: 'success',
      updatedAt: '2026-12-24T16:41:00.000Z',
      degradedSources: []
    })
    assert.deepEqual(clean.degradedSources, [])
    assert.deepEqual(readScheduledSyncState(scheduledSyncStatePath(stateDir)), clean)
    assert.equal('collection' in clean, false)

    // A `running` row is written before anything is known, so it carries no claim at all.
    const running = writeScheduledSyncState({
      stateDir,
      source: 'all',
      status: 'running',
      updatedAt: '2026-12-25T16:00:00.000Z'
    })
    assert.equal('degradedSources' in running, false)
    assert.equal('collection' in running, false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// Same treatment as the existing `status` and `exitCode` guards: a value outside the contract
// throws on the write side and reads back as `invalid` on the read side. An unvalidated marker
// is worse than none — `status.mjs` prints the list, so a slug with a path in it would reach
// the issue an operator pastes the report into.
test('scheduled sync state refuses a malformed degraded marker', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-degraded-bad-'))
  try {
    const base = { stateDir, source: 'all', status: 'failed', updatedAt: '2026-12-23T16:41:00.000Z' }
    for (const degradedSources of [
      'claude-code',
      [{}],
      ['claude-code'],
      [{ source: 'claude-code' }],
      [{ source: 'claude-code', reason: 'maybe-broken' }],
      [{ source: '/Users/dev/.claude', reason: 'scan-timeout' }],
      [{ source: 'Claude-Code', reason: 'scan-timeout' }],
      [{ source: 'not-a-source', reason: 'scan-timeout' }]
    ]) {
      assert.throws(
        () => writeScheduledSyncState({ ...base, degradedSources }),
        /degraded source/,
        `expected a throw for ${JSON.stringify(degradedSources)}`
      )
    }
    for (const collection of ['4', {}, { upserted: 'many' }, { upserted: -1 }, { upserted: 1.5 }, [1, 2], null]) {
      assert.throws(
        () => writeScheduledSyncState({ ...base, collection }),
        /collection/,
        `expected a throw for ${JSON.stringify(collection)}`
      )
    }

    const path = scheduledSyncStatePath(stateDir)
    writeFileSync(
      path,
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync/v1',
        source: 'all',
        status: 'success',
        startedAt: '2026-12-23T16:00:00.000Z',
        updatedAt: '2026-12-23T16:41:00.000Z',
        degradedSources: [{ source: 'claude-code', reason: 'the whole stderr line /Users/dev/x' }]
      })
    )
    assert.deepEqual(readScheduledSyncState(path), { status: 'invalid' })
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// State files written before this field exists are the normal case right after an upgrade, and
// `status.mjs` runs against them every day. A missing marker must read as "nothing recorded",
// never as a broken file.
test('scheduled sync state still reads a file written without the degraded markers', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-degraded-legacy-'))
  try {
    const path = scheduledSyncStatePath(stateDir, 'codex')
    writeFileSync(
      path,
      JSON.stringify({
        schemaVersion: 'tokenboard-scheduled-sync/v1',
        source: 'codex',
        status: 'success',
        startedAt: '2026-12-20T16:00:00.000Z',
        updatedAt: '2026-12-20T16:05:00.000Z',
        completedAt: '2026-12-20T16:05:00.000Z',
        exitCode: 0
      })
    )
    const state = readScheduledSyncState(path)
    assert.equal(state.status, 'success')
    assert.equal('degradedSources' in state, false)
    assert.equal(isScheduledSyncState({ ...state, degradedSources: [] }), true)
    // The non-`all` suffix rule keeps holding with the new fields present.
    const written = writeScheduledSyncState({
      stateDir,
      source: 'codex',
      status: 'success',
      updatedAt: '2026-12-27T16:05:00.000Z',
      degradedSources: [{ source: 'codex', reason: 'scan-timeout' }]
    })
    assert.deepEqual(readScheduledSyncState(scheduledSyncStatePath(stateDir, 'codex')), written)
    assert.equal(readScheduledSyncState(scheduledSyncStatePath(stateDir)), null)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// The reader's closed sets are the only thing between a state file and what `status.mjs` prints,
// and that output is pasted into issues: `publicScheduledSync` forwards the entries without
// re-checking them because this reader has already refused anything else. The writer cannot produce
// an unknown slug either, so without a test here the guard could be deleted and every existing
// case would stay green — which is how a desensitisation claim stops being true in place.
test('scheduled sync state refuses a degraded entry outside the usage source and reason sets', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-degraded-set-'))
  try {
    const base = {
      schemaVersion: 'tokenboard-scheduled-sync/v1',
      source: 'all',
      status: 'success',
      startedAt: '2026-12-23T16:00:00.000Z',
      updatedAt: '2026-12-23T16:41:00.000Z'
    }
    const path = scheduledSyncStatePath(stateDir)
    // A name that is not a usage source, whatever it looks like: a path, a display name, or a
    // plausible slug nobody collected.
    for (const source of ['evil', '/Users/dev/.claude', 'Claude Code', 'claude code', 'antigravity cli']) {
      writeFileSync(path, JSON.stringify({ ...base, degradedSources: [{ source, reason: 'scan-timeout' }] }))
      assert.deepEqual(
        readScheduledSyncState(path),
        { status: 'invalid' },
        `expected an invalid read for source ${JSON.stringify(source)}`
      )
    }
    // A reason outside the two categories is free text by another name.
    for (const reason of ['boom', 'scan timeout', 'Scan-Timeout', '/Users/dev/x timed out', '']) {
      writeFileSync(path, JSON.stringify({ ...base, degradedSources: [{ source: 'claude-code', reason }] }))
      assert.deepEqual(
        readScheduledSyncState(path),
        { status: 'invalid' },
        `expected an invalid read for reason ${JSON.stringify(reason)}`
      )
    }
    // Every legitimate source still reads, so the closed set is not accidentally narrower than the
    // usage set the writer uses.
    writeFileSync(
      path,
      JSON.stringify({
        ...base,
        degradedSources: usageSources.map((source, index) => ({
          source,
          reason: index % 2 === 0 ? 'scan-timeout' : 'source-error'
        }))
      })
    )
    assert.equal(readScheduledSyncState(path).degradedSources.length, usageSources.length)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// The writer dedupes through a Map, so one entry per usage source is the longest list it can emit.
// The reader has to hold that bound too: `status.mjs` echoes the array and joins its names into a
// one-line notice, so an accepted-but-unbounded list grows the report without limit — and the
// report is the artifact an operator pastes into an issue. Fail-closed here matches what the module
// already does for every other out-of-contract value.
test('scheduled sync state refuses a degraded list longer than one entry per source', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-degraded-blowup-'))
  try {
    const base = {
      schemaVersion: 'tokenboard-scheduled-sync/v1',
      source: 'all',
      status: 'success',
      startedAt: '2026-12-23T16:00:00.000Z',
      updatedAt: '2026-12-23T16:41:00.000Z'
    }
    const path = scheduledSyncStatePath(stateDir)

    writeFileSync(
      path,
      JSON.stringify({
        ...base,
        degradedSources: Array.from({ length: 5000 }, () => ({ source: 'claude-code', reason: 'scan-timeout' }))
      })
    )
    assert.deepEqual(readScheduledSyncState(path), { status: 'invalid' })

    // One duplicate in an otherwise valid list is still not something a round can produce.
    writeFileSync(
      path,
      JSON.stringify({
        ...base,
        degradedSources: [
          { source: 'claude-code', reason: 'scan-timeout' },
          { source: 'codex', reason: 'source-error' },
          { source: 'claude-code', reason: 'source-error' }
        ]
      })
    )
    assert.deepEqual(readScheduledSyncState(path), { status: 'invalid' })

    // And the exact boundary stays readable: every source once.
    writeFileSync(
      path,
      JSON.stringify({ ...base, degradedSources: usageSources.map((source) => ({ source, reason: 'scan-timeout' })) })
    )
    assert.equal(readScheduledSyncState(path).degradedSources.length, usageSources.length)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// notify passes TOKENBOARD_STATE_DIR through verbatim, while Go's state.ResolveDir and the
// skill's resolveStateDir both trim it. Without the trim here, a value with surrounding spaces
// put the state file in a directory the sync that reads it never used.
test('scheduled sync state path trims and cleans its directory like ResolveDir', () => {
  assert.equal(scheduledSyncStatePath(' /tmp/state/ '), join('/tmp/state', scheduledSyncStateFileName))
})

// ---------------------------------------------------------------------------
// G6 step 2: the pruned-scan column. It round-trips like `degradedSources` and must not be merged
// with it (a pruned source delivered most of the tree; a degraded one delivered nothing), and the
// reason is a join over three fixed words rather than free text.
// ---------------------------------------------------------------------------

test('scheduled sync state round-trips partial source markers', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-partial-'))
  try {
    const partialSources = [
      { source: 'claude-code', reason: 'depth' },
      { source: 'codex', reason: 'entries|rootcut' }
    ]
    const written = writeScheduledSyncState({
      stateDir,
      source: 'all',
      status: 'success',
      startedAt: '2026-12-23T16:00:00.000Z',
      updatedAt: '2026-12-23T16:41:00.000Z',
      completedAt: '2026-12-23T16:41:00.000Z',
      exitCode: 0,
      partialSources
    })
    assert.deepEqual(written.partialSources, partialSources)
    const readBack = readScheduledSyncState(scheduledSyncStatePath(stateDir))
    assert.deepEqual(readBack.partialSources, partialSources)

    // Two entries for one source union rather than collide.
    const unioned = writeScheduledSyncState({
      stateDir,
      source: 'all',
      status: 'success',
      updatedAt: '2026-12-23T16:41:00.000Z',
      partialSources: [
        { source: 'codex', reason: 'entries' },
        { source: 'codex', reason: 'depth' }
      ]
    })
    assert.deepEqual(unioned.partialSources, [{ source: 'codex', reason: 'depth|entries' }])

    // `[]` is the claim "watched, nothing pruned"; an unwitnessed round writes no key.
    const clean = writeScheduledSyncState({
      stateDir,
      source: 'all',
      status: 'success',
      updatedAt: '2026-12-23T16:41:00.000Z',
      partialSources: []
    })
    assert.deepEqual(clean.partialSources, [])
    const running = writeScheduledSyncState({
      stateDir,
      source: 'all',
      status: 'running',
      updatedAt: '2026-12-23T16:41:00.000Z'
    })
    assert.equal('partialSources' in running, false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('scheduled sync state refuses a malformed partial marker', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tokenboard-scheduled-partial-bad-'))
  try {
    const base = { stateDir, source: 'all', status: 'failed', updatedAt: '2026-12-23T16:41:00.000Z' }
    for (const partialSources of [
      'codex',
      [{}],
      [{ source: 'codex' }],
      [{ source: 'codex', reason: 'symlink' }],
      [{ source: 'codex', reason: 'entries|depth' }], // wrong order is not a canonical join
      [{ source: 'codex', reason: '' }],
      [{ source: '/Users/dev/.codex', reason: 'depth' }],
      [{ source: 'not-a-source', reason: 'depth' }]
    ]) {
      assert.throws(
        () => writeScheduledSyncState({ ...base, partialSources }),
        /partial source/,
        `expected a throw for ${JSON.stringify(partialSources)}`
      )
    }
    // Unknown properties are dropped rather than rejected, exactly as the degraded column does it:
    // what matters is that no free-text value survives into the file the report reads.
    const stripped = writeScheduledSyncState({
      stateDir,
      source: 'all',
      status: 'failed',
      updatedAt: '2026-12-23T16:41:00.000Z',
      partialSources: [{ source: 'codex', reason: 'depth', message: '/Users/dev/.codex/sessions is huge' }]
    })
    assert.deepEqual(stripped.partialSources, [{ source: 'codex', reason: 'depth' }])
    assert.doesNotMatch(JSON.stringify(stripped), /Users|huge/)

    // A hand-edited file that passes JSON but not the contract reads back as invalid, so
    // `status.mjs` can never echo an unbounded list.
    const path = scheduledSyncStatePath(stateDir, 'all')
    const forged = {
      schemaVersion: 'tokenboard-scheduled-sync/v1',
      source: 'all',
      status: 'success',
      startedAt: '2026-12-23T16:00:00.000Z',
      updatedAt: '2026-12-23T16:41:00.000Z',
      completedAt: '2026-12-23T16:41:00.000Z',
      exitCode: 0,
      partialSources: Array.from({ length: 40 }, (unused, index) => ({ source: 'codex', reason: `x${index}` }))
    }
    writeFileSync(path, `${JSON.stringify(forged)}\n`)
    assert.deepEqual(readScheduledSyncState(path), { status: 'invalid' })

    // The same file without the length overflow: one entry whose reason is off the closed set.
    // Without this case the read side can drop the reason check entirely and nothing reddens,
    // because the writer's own validation hides it from every other test.
    const oneBad = { ...forged, partialSources: [{ source: 'codex', reason: 'symlink' }] }
    writeFileSync(path, `${JSON.stringify(oneBad)}\n`)
    assert.deepEqual(readScheduledSyncState(path), { status: 'invalid' }, 'a reason off the closed set is refused')

    // A wrong-order join is not the canonical form either: it would let two spellings of the same
    // fact reach the report and make `complete` depend on the writer's iteration order.
    const unsorted = { ...forged, partialSources: [{ source: 'codex', reason: 'entries|depth' }] }
    writeFileSync(path, `${JSON.stringify(unsorted)}\n`)
    assert.deepEqual(readScheduledSyncState(path), { status: 'invalid' })
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})
