import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { coordinatedSync } from './coordinator.mjs'
import { fakeProcess, memoryRuntime } from './coordinator-test-helpers.mjs'
import { buildStatus } from './status.mjs'
import { knownSkipReasons as skipReasonsValues, skipReasons } from './skip-reasons.mjs'

// `collectRecentRunSummary` joins its directory with `path.join`, so on Windows the paths handed to
// `readFile` look like `\state\runs\<name>.json`. Splitting on '/' alone yields the whole path as the
// "name", the lookup misses, and a test that expects `undefined` passes for the wrong reason — the
// failure this file actually shipped with. Split on both separators.
function byName(files) {
  return (path) => files[String(path).split(/[\\/]/).pop()]
}

// The skip-reason names used to exist twice: as literals at each `coordinator.mjs` producer and as
// a hand-copied `Set` in `status.mjs`, with a text scan standing in for the link between them. A
// text scan only sees the one spelling it knows, so a reason added as `skippedReason: reason` or as
// a local const slipped past it while the report silently bucketed it as `other`. These tests pin
// the structural version: one module owns the names, both sides import it, and nothing about the
// answer depends on how the source happens to be typed.

function readScript(name) {
  return readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8')
}

function withoutComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n')
}

// The scan the guard depends on, factored out so its own failure modes are testable: a guard that
// reds on a documentation comment is worse than no guard, because the next maintainer deletes the
// guard rather than the comment.
function scanProducers(source) {
  const producers = new Set()
  for (const line of withoutComments(source).split('\n')) {
    for (const match of line.matchAll(/skippedReason:\s*([^,\n}]+)/g)) {
      const before = line.slice(0, match.index)
      // Inside a string literal, the text names nothing.
      if ((before.match(/'/g) || []).length % 2 === 1) continue
      producers.add(match[1].trim())
    }
  }
  return [...producers]
}

test('the reason names live in one module that both sides import', async () => {
  const module = await import('./skip-reasons.mjs').catch(() => null)
  assert.ok(module, 'skip-reasons.mjs must exist as the single owner of the skip-reason names')
  assert.ok(module.skipReasons, 'it must export the name map')
  assert.equal(typeof module.isKnownSkipReason, 'function', 'it must export a predicate, not a live Set')
  assert.deepEqual(
    Object.values(module.skipReasons).sort(),
    [...module.knownSkipReasons].sort(),
    'the map and the list must agree'
  )
})

test('coordinator never spells a skip reason as a raw literal', async () => {
  const producers = scanProducers(readScript('coordinator.mjs'))
  // Exact set, not a floor: a lower bound stays green while producers multiply beyond what the
  // guard has actually looked at.
  assert.deepEqual(
    producers.filter((value) => value !== 'result.skippedReason').sort(),
    Object.keys(skipReasons)
      .map((key) => `skipReasons.${key}`)
      .sort(),
    'the producer sites and the declared names must be the same set, in each direction'
  )
  const raw = producers.filter((value) => /^'[^']+'$/.test(value))
  assert.deepEqual(
    raw,
    [],
    'every producer must name the shared module: a literal here drifts from the report whitelist ' +
      `without any test seeing it (${raw.join(', ')})`
  )
  assert.equal(
    producers.every((value) => /^skipReasons\.[A-Za-z]+$/.test(value) || value === 'result.skippedReason'),
    true,
    `producers are module references plus the run-log passthrough, got ${producers.join(', ')}`
  )
})

test('the producer scan survives comments and a repeated spelling', () => {
  // The two shapes that made the old scan a liability rather than a guard.
  const fixture = [
    "// if the host is busy we set skippedReason: 'not-a-producer' in the log",
    "/* block note: skippedReason: 'also-not-a-producer' */",
    "  const link = 'https://example.com/skippedReason: NotAReason'",
    '  return { skippedSync: true, skippedReason: skipReasons.cooldown } // trailing skipReasons.noise',
    '  second({ skippedReason: skipReasons.cooldown })'
  ].join('\n')
  assert.deepEqual(scanProducers(fixture), ['skipReasons.cooldown'])
})

test('an importer cannot widen the report whitelist through the shared names', async () => {
  const module = await import('./skip-reasons.mjs')
  const statusModule = await import('./status.mjs')
  assert.equal(
    statusModule.knownSkipReasons,
    undefined,
    'status.mjs must not export a mutable Set that callers could .add() to defeat the redaction'
  )
  assert.throws(() => {
    module.skipReasons.invented = 'invented'
  }, TypeError)
  assert.throws(() => {
    module.knownSkipReasons.push('invented')
  }, TypeError)
  assert.equal(module.isKnownSkipReason('invented'), false)
  assert.equal(module.isKnownSkipReason('resource-pressure'), true)
  // A non-string must not pass either: run-log values are attacker-controlled.
  assert.equal(module.isKnownSkipReason({ toString: () => 'cooldown' }), false)
})

test('the report still names each shared reason and buckets the rest', async () => {
  const module = await import('./skip-reasons.mjs')
  const files = {}
  const known = [...module.knownSkipReasons]
  known.forEach((reason, index) => {
    files[`2026-10-13T09-${String(index).padStart(2, '0')}-00.000Z.json`] = JSON.stringify({
      status: 'skipped',
      coordination: { skippedReason: reason }
    })
  })
  const { collectRecentRunSummary } = await import('./status.mjs')
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date('2026-10-14T00:00:00.000Z'),
    readdir: () => Object.keys(files),
    readFile: byName(files)
  })
  assert.equal(
    Object.values(summary.skippedReasons).reduce((a, b) => a + b, 0),
    known.length,
    'every record must have been read on this platform before names are judged'
  )
  for (const reason of known) assert.equal(summary.skippedReasons[reason], 1, `${reason} keeps its name`)
})

test('the waited-and-empty skip records its reason in the run log', () => {
  // Driven through the same two seams `coordinator.test.mjs` already uses for a busy lock:
  // `process.kill` clears the holder on the second probe so the wait ends in an acquire, and
  // `readdir: () => []` covers the state-directory scan the signal read performs. With both the
  // branch is reached on the first attempt; the assertion goes all the way to the file on disk,
  // because a name that exists only in memory is not the contract the report reads.
  const fs = memoryRuntime({
    '/state/sync.lock': JSON.stringify({ pid: 200, startedAt: '2026-05-22T10:00:00.000Z' })
  })
  let lockChecks = 0
  const process = {
    pid: 201,
    kill: (pid) => {
      if (pid !== 200) return true
      lockChecks += 1
      if (lockChecks >= 2) {
        fs.unlink('/state/sync.lock')
        const error = new Error('ESRCH')
        error.code = 'ESRCH'
        throw error
      }
      return true
    }
  }
  let runs = 0
  const result = coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      process,
      sleep: () => {},
      readdir: () => [],
      executeSync: (trigger) => {
        runs += 1
        return { source: trigger.source }
      }
    }
  )
  assert.equal(result.waitedForLock, true)
  assert.equal(result.skippedSync, true)
  assert.equal(runs, 0, 'the waited-and-empty path must not start a scan')
  assert.equal(result.skippedReason, skipReasons.noPendingSignal)
  const lastRun = JSON.parse(fs.files.get('/state/last-run.json'))
  assert.equal(lastRun.status, 'skipped')
  assert.equal(
    lastRun.coordination.skippedReason,
    skipReasons.noPendingSignal,
    'the reason has to survive into the on-disk record the status report reads'
  )
})

test('the starvation notice never renders an empty reason group', async () => {
  const { collectRecentRunSummary } = await import('./status.mjs')
  const files = {}
  for (let index = 0; index < 6; index += 1) {
    files[`2026-10-13T2${index}-00-00.000Z.json`] = JSON.stringify({
      status: 'skipped',
      // Six skips, none of them nameable: the reason group must collapse, not print empty brackets.
      coordination: { skippedReason: `unlisted-${index}` }
    })
  }
  const summary = collectRecentRunSummary('/state/runs', {
    now: new Date('2026-10-14T00:00:00.000Z'),
    readdir: () => Object.keys(files),
    readFile: byName(files)
  })
  assert.equal(summary.skipped, Object.keys(files).length, 'the fixture has to be readable first')
  assert.equal(summary.starved, true)
  assert.equal(summary.notice.includes('（）'), false, `notice rendered ${summary.notice}`)
})

test('every skipReasons reference names a key that exists', () => {
  // The guard used to check only the spelling of a producer site. Writing
  // `skippedReason: skipReasons.noPendingSignl` passes a spelling check, evaluates to
  // `undefined`, and the reason silently disappears from the run record the report reads.
  const references = new Set()
  for (const file of ['coordinator.mjs', 'status.mjs', 'skip-reasons.mjs']) {
    for (const match of withoutComments(readScript(file)).matchAll(/skipReasons\.([A-Za-z0-9_]+)/g)) {
      references.add(match[1])
    }
  }
  assert.ok(references.size >= 7, `expected the module's own keys plus every producer, saw ${references.size}`)
  const missing = [...references].filter((key) => !(key in skipReasons))
  assert.deepEqual(missing, [], `references that resolve to undefined: ${missing.join(', ')}`)
})

test('no declared reason is left unproduced', () => {
  // A name in the map that nothing writes is a report whitelist entry with no producer behind it:
  // it reads as "this reason is handled" while the corresponding branch has been deleted or renamed.
  const coordinator = withoutComments(readScript('coordinator.mjs'))
  const orphans = Object.keys(skipReasons).filter((key) => !coordinator.includes(`skipReasons.${key}`))
  assert.deepEqual(orphans, [], `declared but never produced: ${orphans.join(', ')}`)
})

test('the reason names on disk are a declared contract', () => {
  // These strings are written into `runs/*.json` and read back by `status.mjs`, so renaming one is
  // a change to an on-disk format, not a refactor. Pinning the exact set turns that into a red test.
  assert.deepEqual(
    [...skipReasonsValues].sort(),
    [
      'cooldown',
      'failure-backoff',
      'lock-timeout',
      'hard-signals-unreadable',
      'no-pending-signal',
      'resource-pressure',
      'scheduled-covered',
      'scheduled-window',
      'waiver-unavailable'
    ].sort()
  )
})

test('the two round-5 waiver-safety reasons are part of the contract', () => {
  // Both were added because a failure that used to be invisible is now a distinct deferral the
  // report can count: an unreadable hard signal, and a waiver budget that cannot be written.
  assert.equal(skipReasons.hardSignalsUnreadable, 'hard-signals-unreadable')
  assert.equal(skipReasons.waiverUnavailable, 'waiver-unavailable')
})

// ---------------------------------------------------------------------------
// G6 closure items 5/11/14. `PartialCategoryWords` in Go, `partialCategoryWords` in sync.mjs and
// `partialSourceReasons` in scheduled-sync-state.mjs are three spellings of one contract. If the
// client adds a word that the state file's closed set does not accept, the whole line is dropped and
// the round reads `complete: true` - the exact failure mode this wave exists to remove. Pin the
// three copies against each other from the Go source rather than by duplicating the words here.
// ---------------------------------------------------------------------------

test('the partial category vocabulary agrees across Go, the watch parser and the state reader', async () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url))
  const goSource = readFileSync(join(root, 'clients/go/internal/collect/sessionscan/sessionscan.go'), 'utf8')
  const wordsMatch = /var PartialCategoryWords = \[\]string\{([^}]*)\}/.exec(goSource)
  assert.ok(wordsMatch, 'Go must declare PartialCategoryWords in one place')
  const goWords = wordsMatch[1]
    .split(',')
    .map((word) => word.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)

  const { partialCategoryWords } = await import('./sync.mjs')
  const { partialSourceReasons } = await import('./scheduled-sync-state.mjs')
  assert.deepEqual(partialCategoryWords, goWords, 'sync.mjs must parse every word Go emits')

  // The read-side closed set is exactly the canonical joins of those words in order.
  const expected = new Set()
  for (let mask = 1; mask < 1 << goWords.length; mask += 1) {
    expected.add(goWords.filter((unused, index) => (mask & (1 << index)) !== 0).join('|'))
  }
  assert.deepEqual([...partialSourceReasons].sort(), [...expected].sort(), 'state reader closed set drifted')
})

// ---------------------------------------------------------------------------
// G6 round-2: the partial line's *shape* is a two-language contract with nothing shared - Go renders
// it with fmt.Sprintf, `sync.mjs` matches it with a hand-written regular expression. Both sides
// describe the same string only in prose, so a rename of the unit word, one extra space, or an
// un-glued `pruned:` keeps `go test ./internal/collect/...` and the skill suites green on their own:
// each side's expectations are hand-copied literals, and the failure is silent - `partialSources`
// stays empty, `partialOther` never grows and the round reads `complete: true` again. That is the
// exact hole the item(s) rename went through un-noticed.
//
// The guard therefore takes the format string out of the Go source, instantiates a real line from it,
// and requires the shipped parser to attribute that line. No expected string is written here.
// ---------------------------------------------------------------------------

test('the watch parses a line instantiated from the Go format string', async () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url))
  const goSource = readFileSync(join(root, 'clients/go/internal/collect/sessionscan/sessionscan.go'), 'utf8')

  const format = /fmt\.Sprintf\("(Partial %s source:[^"]*)"/.exec(goSource)
  assert.ok(format, 'Go must build the partial line from a single Sprintf literal starting with "Partial %s source:"')
  const template = format[1]
  assert.equal(
    (template.match(/%[sd]/g) || []).length,
    3,
    `the line carries exactly slug, count and categories - got ${template}`
  )

  const words = /var PartialCategoryWords = \[\]string\{([^}]*)\}/.exec(goSource)
  assert.ok(words, 'Go must declare PartialCategoryWords')
  const goWords = words[1]
    .split(',')
    .map((word) => word.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)

  // Instantiate the way Go will: slug, then the count, then the canonical join.
  const line = template.replace('%s', 'codex').replace('%d', '7').replace('%s', goWords.join('|'))
  assert.ok(!line.includes('%'), `the instantiated line still holds a placeholder: ${line}`)
  assert.ok(!/[\\/]/.test(line), `the partial line must never carry a path: ${line}`)

  const { createCollectorWatch } = await import('./sync.mjs')
  const watch = createCollectorWatch()
  watch.observeStderr(line)
  const result = watch.result()
  assert.deepEqual(
    result.partialSources,
    [{ source: 'codex', reason: goWords.join('|'), count: 7 }],
    `the shipped parser does not accept what the client renders (${line})`
  )
  assert.equal(
    result.partialOther,
    undefined,
    'a line in the released shape must be attributed, not dumped into the unattributable count'
  )
})

// The parser stays anchored on the whole prefix, not on the first word. An unrelated client line that
// begins with the same word must not be counted as a pruning signal, and the anchor has to keep
// matching the real line (the previous case) - so the two directions are pinned together.
test('an unrelated line starting with Partial is neither recorded nor counted', async () => {
  const { createCollectorWatch } = await import('./sync.mjs')
  const watch = createCollectorWatch()
  watch.observeStderr('Partial upgrades available for unrelated tooling')
  // The same word plus a parenthesis: the shell pattern must still refuse it, because only the
  // `source: scan gap (` anchor makes a line a pruning signal.
  watch.observeStderr('Partial upgrades (details suppressed)')
  const result = watch.result()
  assert.deepEqual(result.partialSources, [])
  assert.equal(result.partialOther, undefined)
})

// ---------------------------------------------------------------------------
// G6 contract round, the stronger half: a golden generated by the Go renderer itself. The assertion
// above reads the format string out of the source, which still depends on my reading of `Sprintf`.
// Here the committed file is produced by `cmd/gen-partial-golden` calling
// `sessionscan.RenderPartialLine`, so the JavaScript side is tested against the bytes the client
// actually emits. Attribution is required per line - a shell fallback would only turn silence into a
// count, and the source would still be lost.
// ---------------------------------------------------------------------------

test('every golden partial line is attributed by the watch', async () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url))
  const golden = readFileSync(
    join(root, 'clients/go/internal/collect/sessionscan/testdata/partial-line-golden.txt'),
    'utf8'
  )
  const lines = golden
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
  assert.ok(lines.length >= 12, `the golden should cover the whole category lattice, got ${lines.length} lines`)

  const { createCollectorWatch } = await import('./sync.mjs')
  const { usageSources } = await import('./usage-sources.mjs')
  const { partialSourceReasons } = await import('./scheduled-sync-state.mjs')
  for (const line of lines) {
    const watch = createCollectorWatch()
    watch.observeStderr(line)
    const result = watch.result()
    assert.equal(result.partialOther, undefined, `the watch could not attribute a line the client renders: ${line}`)
    assert.equal(result.partialSources.length, 1, `expected exactly one entry for: ${line}`)
    const [entry] = result.partialSources
    assert.ok(usageSources.includes(entry.source), `source outside the usage enum: ${line}`)
    assert.ok(partialSourceReasons.has(entry.reason), `reason outside the closed set: ${line}`)
    assert.ok(Number.isSafeInteger(entry.count) && entry.count > 0, `count must stay positive: ${line}`)
    assert.ok(!/[\\/]/.test(JSON.stringify(result)), `a path reached the report from: ${line}`)
  }
})
