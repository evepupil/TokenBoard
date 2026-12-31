import assert from 'node:assert/strict'
import test from 'node:test'
import { lastVerifiedScheduledCollectMs, sourceCoveredByScheduledRun } from './scheduled-coverage.mjs'
import { writeScheduledSyncState } from './scheduled-sync-state.mjs'
import { memoryRuntime, normalizeMemoryPath } from './coordinator-test-helpers.mjs'

const stateDir = '/state'
const source = 'codex'
const requestedAt = '2026-11-27T12:05:00.000Z'
const now = '2026-11-27T12:31:00.000Z'

function stateFs(overrides = {}) {
  const fs = { ...memoryRuntime(), chmod: () => {}, lstat: () => null }
  writeScheduledSyncState(
    {
      stateDir,
      source: 'all',
      status: 'success',
      // Coverage requires the run to have *started after* the request (12:05).
      startedAt: '2026-11-27T12:06:00.000Z',
      updatedAt: now,
      completedAt: now,
      exitCode: 0,
      ...overrides
    },
    fs
  )
  return fs
}

function covered(fs, overrides = {}) {
  return sourceCoveredByScheduledRun({
    stateDir,
    source,
    requestedAt,
    now: () => Date.parse(now),
    readFile: fs.readFile,
    ...overrides
  })
}

test('a successful all-source run finished after the signal covers it', () => {
  assert.equal(covered(stateFs()), true)
})

test('a run that finished before the signal does not cover it', () => {
  assert.equal(
    covered(
      stateFs({
        startedAt: '2026-11-27T12:00:00.000Z',
        completedAt: '2026-11-27T12:04:30.000Z',
        updatedAt: '2026-11-27T12:04:30.000Z'
      })
    ),
    false
  )
})

// The run may have scanned the source before the signal arrived: a request that lands while
// the scheduled run is in flight is not guaranteed to be inside that run's scan, so it is
// not covered (the conservative direction — a duplicate scan, never a missed signal).
test('a run that was already scanning when the signal arrived does not cover it', () => {
  assert.equal(
    covered(
      stateFs({
        startedAt: '2026-11-27T12:03:00.000Z',
        completedAt: now,
        updatedAt: now
      })
    ),
    false
  )
})

test('a failed run does not cover a signal, whatever its exit code', () => {
  assert.equal(covered(stateFs({ status: 'failed', exitCode: 0 })), false)
})

test('a deferred hand-off and a still-running run do not cover a signal', () => {
  assert.equal(covered(stateFs({ status: 'deferred' })), false)
  assert.equal(covered(stateFs({ status: 'running' })), false)
})

test('a partial-source run does not cover a different source', () => {
  const fs = stateFs({ source: 'claude-code' })
  assert.equal(covered(fs), false, 'claude-code run has nothing to say about codex')
  assert.equal(covered(fs, { source: 'claude-code' }), true)
})

test('a per-source success covers that source even when the all-source state is older', () => {
  const fs = stateFs({
    startedAt: '2026-11-27T12:00:00.000Z',
    completedAt: '2026-11-27T12:04:30.000Z',
    updatedAt: '2026-11-27T12:04:30.000Z'
  })
  writeScheduledSyncState(
    {
      stateDir,
      source,
      status: 'success',
      startedAt: '2026-11-27T12:05:30.000Z',
      updatedAt: now,
      completedAt: now
    },
    fs
  )
  assert.equal(covered(fs), true)
})

test('no state or a corrupt state means not covered', () => {
  assert.equal(covered(memoryRuntime()), false)
  const broken = stateFs()
  broken.writeFile(`${stateDir}/scheduled-sync-state.json`, '{')
  assert.equal(covered(broken), false)
})

// A success row without an explicit completion is not evidence of a finished scan: the
// shape check allows the field to be absent (a `running` row has none), so coverage must
// not borrow `updatedAt` to fill it in.
test('a success state without completedAt is not covered', () => {
  const fs = stateFs()
  fs.writeFile(
    `${stateDir}/scheduled-sync-state.json`,
    '{"schemaVersion":"tokenboard-scheduled-sync/v1","source":"all","status":"success",' +
      '"startedAt":"2026-11-27T12:06:00.000Z","updatedAt":"2026-11-27T12:30:00.000Z"}\n'
  )
  assert.equal(covered(fs), false)
})

// An unreadable state file is a bookkeeping problem, not a reason to abort the hook: the
// candidate is simply not covered and the run proceeds.
test('an unreadable state file means not covered instead of failing the hook', () => {
  const fs = stateFs()
  const eacces = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
  assert.equal(
    covered(fs, {
      readFile: (path) => {
        if (String(path).endsWith('scheduled-sync-state.json')) throw eacces
        return fs.readFile(path)
      }
    }),
    false
  )
})

test('a state file whose own source does not match the file it lives in is not covered', () => {
  const fs = stateFs()
  // The all-source file claiming to be a claude-code-only run: the file name the gate
  // trusts and the content it reads must agree.
  fs.writeFile(
    `${stateDir}/scheduled-sync-state.json`,
    '{"schemaVersion":"tokenboard-scheduled-sync/v1","source":"claude-code","status":"success",' +
      '"startedAt":"2026-11-27T12:06:00.000Z","updatedAt":"2026-11-27T12:31:00.000Z",' +
      '"completedAt":"2026-11-27T12:31:00.000Z"}\n'
  )
  assert.equal(covered(fs, { source: 'claude-code' }), false)
})

test('a completion before the run start is a corrupt file, not coverage', () => {
  assert.equal(
    covered(
      stateFs({
        startedAt: '2026-11-27T12:10:00.000Z',
        completedAt: '2026-11-27T12:08:00.000Z',
        updatedAt: '2026-11-27T12:08:00.000Z'
      })
    ),
    false
  )
})

test('an unknown request age never counts as covered', () => {
  assert.equal(covered(stateFs(), { requestedAt: 'not-a-date' }), false)
  assert.equal(covered(stateFs(), { requestedAt: undefined }), false)
})

test('a completion in the future does not cover a signal', () => {
  assert.equal(
    covered(stateFs({ completedAt: '2026-11-27T13:00:00.000Z', updatedAt: '2026-11-27T13:00:00.000Z' })),
    false
  )
})

// The one-day age cap on its own: a request two days ago, a run that started after it and
// finished 25 hours before now — every timestamp order is valid, so only the cap rejects it.
test('a completion older than a day does not cover a signal even though it is after the request', () => {
  const fs = stateFs({
    startedAt: '2026-11-26T11:00:00.000Z',
    completedAt: '2026-11-26T11:30:00.000Z',
    updatedAt: '2026-11-26T11:30:00.000Z'
  })
  assert.equal(covered(fs, { requestedAt: '2026-11-26T10:00:00.000Z' }), false)
  const recent = stateFs({
    startedAt: '2026-11-26T13:00:00.000Z',
    completedAt: '2026-11-26T13:30:00.000Z',
    updatedAt: '2026-11-26T13:30:00.000Z'
  })
  assert.equal(covered(recent, { requestedAt: '2026-11-26T10:00:00.000Z' }), true)
})

// Wave G3-A: a round that skipped the very source the signal asks about did not scan it, so it
// cannot be the run that covers the request — that is the difference between a nightly
// claude-code timeout and a completed collection. The cost of answering "not covered" is one
// duplicate scan, which is the direction this gate is written to prefer; the other direction
// drops the queued retry and loses the data.
test('a run that skipped the requested source does not cover it', () => {
  assert.equal(
    covered(
      stateFs({
        degradedSources: [{ source: 'codex', reason: 'scan-timeout' }]
      })
    ),
    false
  )
})

// The marker is per-source, not a verdict on the whole round: the other twenty sources were
// collected, and refusing them too would turn one slow provider into a nightly duplicate scan
// of everything.
test('a run that skipped another source still covers this one', () => {
  assert.equal(
    covered(
      stateFs({
        degradedSources: [{ source: 'claude-code', reason: 'scan-timeout' }]
      })
    ),
    true
  )
  assert.equal(covered(stateFs({ degradedSources: [] })), true)
})

// Files written by an older client carry no marker at all. Absence is "nothing recorded", not
// "nothing failed", and the pre-existing behaviour (a successful all-source run covers it) must
// not change on the day the skill upgrades.
test('a state file without the degraded marker keeps its old verdict', () => {
  assert.equal(covered(stateFs()), true)
})

// ---------------------------------------------------------------------------
// N1-B regression gate. `lastVerifiedScheduledCollectMs` refusing to answer without an
// explicit `maxAgeMs` is the only thing keeping the starvation window and the coverage
// window from collapsing back onto one constant: if it defaulted, the documented 48h
// would silently behave as 24h again, and every existing case would still pass because
// they all sample inside both bounds.
// ---------------------------------------------------------------------------

test('the scheduled collector refuses to answer without its own age bound', () => {
  // Two hours old, not one minute: a sample that small is rejected by *any* fallback a maintainer
  // might reintroduce (`maxAgeMs = 1`, `= 30_000`), which would make this assertion pass for the
  // wrong reason. Hour-scale plus the explicit pair below is what separates "no bound supplied"
  // from "bound happened to be tiny".
  const completedMs = Date.parse('2026-11-27T10:00:00.000Z')
  const current = Date.parse('2026-11-27T12:31:00.000Z')
  const files = {
    '/state/scheduled-sync-state.json': JSON.stringify({
      schemaVersion: 'tokenboard-scheduled-sync/v1',
      source: 'all',
      status: 'success',
      startedAt: new Date(completedMs - 60_000).toISOString(),
      updatedAt: new Date(completedMs).toISOString(),
      completedAt: new Date(completedMs).toISOString()
    })
  }
  // The implementation builds this path with `path.join(stateDir, name)`, which on Windows arrives as
  // `\state\scheduled-sync-state.json`. A fixture keyed by the POSIX literal silently misses, and
  // because three of the four assertions below expect `undefined`, that miss reads as four passes —
  // so the key is normalised, and the positive case is asserted first to fail loudly if it ever
  // breaks again.
  const readFile = (path) => {
    const key = normalizeMemoryPath(path)
    if (!(key in files)) throw Object.assign(new Error('ENOENT: ' + key), { code: 'ENOENT' })
    return files[key]
  }
  const clock = () => current
  const ask = (maxAgeMs) =>
    lastVerifiedScheduledCollectMs({ stateDir: '/state', source: 'codex', maxAgeMs, now: clock, readFile })

  assert.equal(ask(24 * 3_600_000), completedMs, 'the fixture has to be readable on this platform first')
  assert.equal(ask(undefined), undefined, 'no maxAgeMs must yield no evidence, not the coverage default')
  assert.equal(ask(0), undefined, 'a zero bound is not a bound')
  // the discriminating pair: same row, same clock, only the bound differs
  assert.equal(ask(60_000), undefined, 'a two-hour row is outside a one-minute bound')
})

// ---------------------------------------------------------------------------
// G6 step 3. A round that only *pruned* items is the shape #117 created: exit 0, nothing in
// `degradedSources`, and history the machine has never read (a whole directory, or single logs). Coverage must refuse it (that region
// is exactly what the queued hook still has to collect), while the starvation clock must still credit
// the round - otherwise a host pruned every day buys a multi-GB scan every waiver gap.
// ---------------------------------------------------------------------------

test('a run that pruned the requested source does not cover it', () => {
  assert.equal(
    covered(
      stateFs({
        partialSources: [{ source, reason: 'depth' }]
      })
    ),
    false
  )
})

test('a partial signal this skill cannot name still refuses coverage', () => {
  // G6 closure item 14: `partialOther` is a count with no source attached, so it cannot be matched
  // to the requested source. Coverage takes the uncertain answer - a queued signal loses one
  // duplicate scan, while crediting the row would drop a region nobody has ever read.
  assert.equal(covered(stateFs({ partialOther: 1 })), false)
  assert.equal(covered(stateFs({ partialOther: 0 })), true, 'a zero count is not a signal')
})

test('an unattributed partial signal still counts as a collection for the starvation clock', () => {
  // The asymmetry is the whole design (G6 step 3 ruling), so the carried field must not leak into
  // the clock's question: it ignores both partial columns and looks only at `degradedSources`.
  const fs = stateFs({ partialOther: 4 })
  assert.equal(
    lastVerifiedScheduledCollectMs({
      stateDir,
      source,
      maxAgeMs: 24 * 3600_000,
      now: () => Date.parse(now),
      readFile: fs.readFile
    }),
    Date.parse(now),
    'a pruned round delivered most of the tree, so it credits the gap'
  )
})

test('a run that pruned another source still covers this one', () => {
  assert.equal(
    covered(
      stateFs({
        partialSources: [{ source: 'claude-code', reason: 'entries|rootcut' }]
      })
    ),
    true,
    'the marker is per-source, exactly as with degraded sources'
  )
})

test('a pruned night is not coverage, but it still counts as a collection', () => {
  // The asymmetry is the design, so it is pinned as one case: same state row, three consumers,
  // two different answers. If someone "harmonises" them, this reddens.
  const fs = stateFs({ partialSources: [{ source, reason: 'depth|entries' }] })
  assert.equal(
    sourceCoveredByScheduledRun({ stateDir, source, now, requestedAt: '2026-11-27T12:00:00.000Z', ...fs }),
    false,
    'coverage: a pruned region is still owed'
  )
  assert.equal(
    lastVerifiedScheduledCollectMs({
      stateDir,
      source,
      maxAgeMs: 24 * 3600_000,
      now: () => Date.parse(now),
      readFile: fs.readFile
    }),
    Date.parse(now),
    'starvation: the round delivered, so the clock moves'
  )
})
