import assert from 'node:assert/strict'
import test from 'node:test'
import { coordinatedSync } from './coordinator.mjs'
import { fakeProcess, memoryRuntime } from './coordinator-test-helpers.mjs'
import { appendSignal } from './coordinator-signal.mjs'
import { createResourcePressureProbe } from './resource-pressure.mjs'
import { skipReasons } from './skip-reasons.mjs'
import { collectRecentRunSummary } from './status.mjs'

// Everything a G5 test needs to stand up the real probe without touching the host: the load
// numbers are injected, so a busy CI box cannot flip these verdicts.
const pressureNowMs = Date.parse('2026-12-30T12:00:00.000Z')
const pressureHourMs = 60 * 60_000

function saturatedRoute(options = {}) {
  return createResourcePressureProbe({
    platform: 'darwin',
    env: options.env || {},
    runCommand: (command, args) => {
      if (String(command).endsWith('/memory_pressure')) {
        return { stdout: `System-wide memory free percentage: ${options.memoryFreePercent ?? 62}%\n` }
      }
      if (Array.isArray(args) && args.includes('vm.swapusage')) {
        // 'error' models the probe answering with nothing at all; 'none' models a host that
        // answered clearly: this Mac has no swap.
        if (options.swap === 'error') return { error: 'ENOENT', stdout: undefined }
        if (options.swap === 'none') return { stdout: 'total = 0.00M  used = 0.00M  free = 0.00M' }
        return { stdout: 'total = 2048.00M  used = 512.00M  free = 1536.00M  (encrypted)\n' }
      }
      return { stdout: '' }
    },
    loadAverage: () => options.loadAverage || [151, 148, 120],
    cpuCount: options.cpuCount || 16
  })
}

function successfulAt(ms) {
  return new Date(ms).toISOString()
}

// The hook path is the one place a sync is optional: the scheduled run collects the same
// usage. On a machine that is out of memory or swapping, starting a scan that costs
// 4.6-7.6 GB only makes the host worse and the upload slower — a 26.4-minute hook run on
// 2026-11-24 still ended in a TLS handshake timeout. A skipped trigger must leave its
// source queued, the way the cooldown and schedule-window skips do, so nothing is lost.
test('coordinator defers a hook run while the machine is under pressure', () => {
  const fs = memoryRuntime()
  let runs = 0
  const result = coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      process: fakeProcess(601),
      resourcePressure: () => ({ pressured: true, reason: 'memory', detail: 'memory free 3% < 10%' }),
      executeSync: () => {
        runs += 1
        return {}
      }
    }
  )

  assert.equal(runs, 0, 'a pressured machine must not start a scan')
  assert.equal(result.skippedSync, true)
  assert.equal(result.skippedReason, 'resource-pressure')
  assert.equal(result.resourcePressure, 'memory free 3% < 10%')
  assert.equal(result.error, undefined, 'a deferral is not a failure')
  assert.deepEqual(fs.readdir('/state/notify.signal.d'), ['codex.json'], 'the source stays queued')
})

test('coordinator still runs when the probe reports no pressure', () => {
  const fs = memoryRuntime()
  const runs = []
  const result = coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      process: fakeProcess(602),
      resourcePressure: () => ({ pressured: false }),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    }
  )

  assert.deepEqual(runs, ['codex'])
  assert.equal(result.skippedSync, false)
  assert.equal(result.cycles?.[0]?.source, 'codex')
})

// A queued signal from an earlier run has to survive a pressured skip and then be picked up
// by the next unpressured trigger — otherwise a busy afternoon would silently drop sources.
test('a pressured skip keeps earlier queued sources for the next run', () => {
  const fs = memoryRuntime()
  appendSignal({ ...memorySignalRuntime(fs) }, { kind: 'notify', source: 'claude-code' })
  const skipped = coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      process: fakeProcess(603),
      resourcePressure: () => ({ pressured: true, reason: 'load', detail: 'load 80 (5/cpu, 1m) > 2/cpu' }),
      executeSync: () => {
        throw new Error('should not run')
      }
    }
  )
  assert.equal(skipped.skippedReason, 'resource-pressure')

  const runs = []
  coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      process: fakeProcess(604),
      resourcePressure: () => ({ pressured: false }),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    }
  )
  // The skip re-queued codex; the next run collects both, queued source first.
  assert.deepEqual(runs, ['claude-code', 'codex'])
})

function memorySignalRuntime(fs) {
  return {
    stateDir: '/state',
    mkdir: fs.mkdir,
    readFile: fs.readFile,
    writeFile: fs.writeFile,
    unlink: fs.unlink,
    rename: fs.rename,
    link: fs.link,
    readdir: fs.readdir,
    now: () => Date.parse('2026-05-22T10:00:00.000Z'),
    process: fakeProcess(600),
    platform: 'linux',
    nodeVersion: '22.16.0'
  }
}

// ---------------------------------------------------------------------------
// G5-1 through the real probe: the coordinator owns the state directory, so it is
// the one that can say how long it has been since anything was collected. These
// tests wire the production probe rather than a stub so a broken hand-off
// (forgetting to pass the checkpoint, or reading the wrong file) shows up here.
// ---------------------------------------------------------------------------

test('a starved hook run goes ahead when only the load signal is talking', () => {
  const fs = memoryRuntime({ '/state/last-success.json': successfulAt(pressureNowMs - 49 * pressureHourMs) })
  const runs = []
  const result = coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      now: () => pressureNowMs,
      process: fakeProcess(711),
      resourcePressure: saturatedRoute(),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    }
  )

  assert.deepEqual(runs, ['codex'], '48 hours without a collection must outrank a load reading')
  assert.equal(result.skippedSync, false)
  assert.equal(result.skippedReason, undefined)
})

test('a recently-collected hook run still defers under the same load', () => {
  const fs = memoryRuntime({ '/state/last-success.json': successfulAt(pressureNowMs - pressureHourMs) })
  const runs = []
  const result = coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      now: () => pressureNowMs,
      process: fakeProcess(712),
      resourcePressure: saturatedRoute(),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    }
  )

  assert.deepEqual(runs, [])
  assert.equal(result.skippedReason, 'resource-pressure')
  assert.match(result.resourcePressure, /load 148 \(9\.3\/cpu, 5m\) > 2\/cpu/)
})

test('starvation never waives a memory breach', () => {
  const fs = memoryRuntime({ '/state/last-success.json': successfulAt(pressureNowMs - 30 * 24 * pressureHourMs) })
  const runs = []
  const result = coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      now: () => pressureNowMs,
      process: fakeProcess(713),
      resourcePressure: saturatedRoute({ memoryFreePercent: 4 }),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    }
  )

  assert.deepEqual(runs, [], 'the 2026-11-24 shape must stay blocked however stale the run is')
  assert.equal(result.skippedReason, 'resource-pressure')
  assert.match(result.resourcePressure, /memory free 4% < 10%/)
})

test('a machine with no success checkpoint is treated as starved', () => {
  const fs = memoryRuntime()
  const runs = []
  coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      now: () => pressureNowMs,
      process: fakeProcess(714),
      resourcePressure: saturatedRoute(),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    }
  )
  assert.deepEqual(runs, ['codex'])
})

test('a damaged success checkpoint must not fail the hook nor claim freshness', () => {
  // The cooldown treats an unparseable checkpoint as absent for the same reason: refusing to
  // run leaves the damaged file in place forever. Here it must also not be read as "recently
  // collected", which would put the starvation path back to sleep.
  const fs = memoryRuntime({ '/state/last-success.json': 'this is not a timestamp\n' })
  const runs = []
  const result = coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      now: () => pressureNowMs,
      process: fakeProcess(715),
      resourcePressure: saturatedRoute(),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    }
  )
  assert.equal(result.error, undefined, 'reading the checkpoint is best-effort bookkeeping')
  assert.deepEqual(runs, ['codex'])
})

test('the coordinator hands the probe its own clock and success checkpoint', () => {
  const fs = memoryRuntime({ '/state/last-success.json': successfulAt(pressureNowMs - 5 * pressureHourMs) })
  const seen = []
  let scans = 0
  coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      now: () => pressureNowMs,
      process: fakeProcess(716),
      resourcePressure: (context) => {
        seen.push(context)
        return { pressured: false }
      },
      executeSync: (trigger) => ({ source: trigger.source })
    }
  )
  assert.ok(seen.length > 0, 'the gate must be able to ask the probe with context')
  assert.equal(seen[0].nowMs, pressureNowMs)
  assert.equal(seen[0].lastCollectionMs, pressureNowMs - 5 * pressureHourMs)
})

// ---------------------------------------------------------------------------
// N1: the staleness signal must not feed on itself. Measuring it from the hook
// checkpoint alone means a waived run that fails never moves it, so the next hook
// reads just as starved, and the machine swaps "never collects" for "always scans,
// never finishes" — on a host with 367 lock-timeouts in ten days that is the worse
// half of the trade. Two things close it: count a verified scheduled collection,
// and make each waiver cost a bounded attempt.
// ---------------------------------------------------------------------------

function scheduledRow({ completedAtMs, degraded = null, status = 'success', source = 'all' }) {
  return JSON.stringify({
    schemaVersion: 'tokenboard-scheduled-sync/v1',
    source,
    status,
    startedAt: new Date(completedAtMs - 60_000).toISOString(),
    updatedAt: new Date(completedAtMs).toISOString(),
    completedAt: new Date(completedAtMs).toISOString(),
    exitCode: 0,
    ...(degraded ? { degradedSources: degraded } : {})
  })
}

function starvedLoad() {
  return saturatedRoute({ loadAverage: [151, 148, 120], cpuCount: 16 })
}

function runStarvedHook(fs, { pid, executeSync, scheduleTrailing }) {
  return coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      // The bound under test is the failure backoff, which notify.mjs sets to ten minutes and the
      // coordinator defaults to off; without it nothing paces a failed waiver at all.
      failureBackoffMs: 10 * 60 * 1000,
      now: () => pressureNowMs,
      process: fakeProcess(pid),
      resourcePressure: starvedLoad(),
      scheduleTrailing,
      executeSync
    }
  )
}

test('a finished scheduled collection disarms the waiver', () => {
  // Nothing was ever collected through the hook path, but the nightly run finished an hour ago and
  // lost no source. The data exists; a waived scan would only duplicate it and burn the lock.
  const fs = memoryRuntime({
    '/state/scheduled-sync-state.json': scheduledRow({ completedAtMs: pressureNowMs - pressureHourMs })
  })
  const runs = []
  const result = runStarvedHook(fs, {
    pid: 801,
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, [], 'a fresh scheduled collection is a collection')
  assert.equal(result.skippedReason, 'resource-pressure')
})

test('a scheduled round that skipped the source does not count as collected', () => {
  const fs = memoryRuntime({
    '/state/scheduled-sync-state.json': scheduledRow({
      completedAtMs: pressureNowMs - pressureHourMs,
      degraded: [{ source: 'codex', reason: 'scan-timeout' }]
    })
  })
  const runs = []
  const result = runStarvedHook(fs, {
    pid: 802,
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, ['codex'], 'a degraded round never collected codex')
  assert.equal(result.starvationWaiver, true)
})

test('an expired or failed scheduled row does not count as collected', () => {
  for (const [label, row] of [
    ['older than the 48h starvation window', scheduledRow({ completedAtMs: pressureNowMs - 49 * pressureHourMs })],
    ['failed', scheduledRow({ completedAtMs: pressureNowMs - pressureHourMs, status: 'failed' })],
    ['still running', scheduledRow({ completedAtMs: pressureNowMs - pressureHourMs, status: 'running' })]
  ]) {
    const fs = memoryRuntime({ '/state/scheduled-sync-state.json': row })
    const runs = []
    runStarvedHook(fs, {
      pid: 813,
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    })
    assert.deepEqual(runs, ['codex'], label)
  }
})

test('a failed waiver is paced by its own budget, not by a failure backoff', () => {
  const fs = memoryRuntime()
  const first = starvedHook({
    fs,
    pid: 804,
    clock: () => pressureNowMs,
    pressure: alwaysBusyLoad(),
    executeSync: () => {
      throw Object.assign(new Error('TokenBoard collector lock busy'), { transient: true })
    }
  })
  assert.equal(first.starvationWaiver, true)
  assert.ok(fs.files.has('/state/starvation-attempt.json'), 'the granted waiver left its own record')
  assert.equal(fs.files.has('/state/last-failure.json'), false, 'and it is not a failure to back off from')

  // Round two, five minutes later: still starved, but the budget is spent, so no second scan.
  const runs = []
  const second = starvedHook({
    fs,
    pid: 805,
    clock: () => pressureNowMs + 5 * 60 * 1000,
    pressure: alwaysBusyLoad(),
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, [], 'a waived attempt costs one scan per gap, not one per hook')
  assert.equal(second.skippedReason, skipReasons.resourcePressure)
  assert.equal(second.starvationWaiver, undefined)

  // And once the gap has elapsed the budget refills: the bound is a rate, not a permanent lockout.
  const later = []
  starvedHook({
    fs,
    pid: 806,
    clock: () => pressureNowMs + 31 * 60 * 1000,
    pressure: alwaysBusyLoad(),
    executeSync: (trigger) => {
      later.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(later, ['codex'], 'the budget refills after the gap')
})

test('consecutive starved hooks cost one scan per waiver gap, not one per hook', () => {
  // The bound the review asked for. Sixty hooks in an hour on a permanently loaded, never-collected
  // machine: unbounded waivers would run all 60 and hold the lock 60 times 60 seconds. Paced by the
  // ten-minute failure backoff, exactly six attempts fit (minutes 1, 11, 21, 31, 41, 51) and every
  // other trigger defers.
  const fs = memoryRuntime()
  let clock = pressureNowMs
  let runs = 0
  let waivers = 0
  let heldLockSeconds = 0
  for (let minute = 1; minute <= 60; minute += 1) {
    clock = pressureNowMs + minute * 60 * 1000
    const result = coordinatedSync(
      { kind: 'notify', source: 'codex' },
      {
        ...fs,
        stateDir: '/state',
        cooldownMs: 0,
        failureBackoffMs: 10 * 60 * 1000,
        now: () => clock,
        process: fakeProcess(900 + minute),
        resourcePressure: starvedLoad(),
        scheduleTrailing: () => true,
        executeSync: () => {
          runs += 1
          heldLockSeconds += 60 // the waived attempt holds the lock for its 60s collector wait
          throw Object.assign(new Error('TokenBoard collector lock busy'), { transient: true })
        }
      }
    )
    if (result.starvationWaiver === true) waivers += 1
  }
  assert.equal(waivers, 2, 'one waiver per 30-minute gap, not one per hook')
  assert.equal(runs, 2, `sixty starved hooks must not buy sixty scans (got ${runs})`)
  assert.ok(heldLockSeconds <= 2 * 60, `held-lock budget exceeded: ${heldLockSeconds}s`)
})

// ---------------------------------------------------------------------------
// N1-B: the scheduled witness reused the coverage gate's 24-hour evidence bound.
// Two different questions were being answered with one constant: "did this round
// cover that signal" (24h is right, the file is overwritten every run) and "is this
// collection recent enough to count against a 48h starvation window" (24h is wrong —
// it silently halves the documented window and no env knob can raise it back).
// ---------------------------------------------------------------------------

test('a scheduled collection inside the starvation window still counts past 24h', () => {
  // 25 hours old: inside the 48h starvation window, outside the coverage gate's 24h.
  const fs = memoryRuntime({
    '/state/scheduled-sync-state.json': scheduledRow({ completedAtMs: pressureNowMs - 25 * pressureHourMs })
  })
  const runs = []
  const result = runStarvedHook(fs, {
    pid: 830,
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, [], 'a 25h-old collection is still a collection against a 48h window')
  assert.equal(result.skippedReason, 'resource-pressure')
})

test('raising the starvation window also extends how far back a collection is seen', () => {
  // The knob has to move both halves of the judgement. Under the shared 24h bound this
  // was the inversion the review measured: 23h blocked and 25h waived, with 7d configured.
  const fs = memoryRuntime({
    '/state/scheduled-sync-state.json': scheduledRow({ completedAtMs: pressureNowMs - 6 * 24 * pressureHourMs })
  })
  const runs = []
  const result = coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      failureBackoffMs: 10 * 60 * 1000,
      env: { TOKENBOARD_RESOURCE_STALE_AFTER_MS: String(7 * 24 * 60 * 60 * 1000) },
      now: () => pressureNowMs,
      process: fakeProcess(831),
      resourcePressure: saturatedRoute({
        loadAverage: [151, 148, 120],
        cpuCount: 16,
        env: { TOKENBOARD_RESOURCE_STALE_AFTER_MS: String(7 * 24 * 60 * 60 * 1000) }
      }),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    }
  )
  assert.deepEqual(runs, [], 'a 6-day-old collection counts when the window is 7 days')
  assert.equal(result.skippedReason, 'resource-pressure')
})

test('a collection older than the starvation window does not count', () => {
  const fs = memoryRuntime({
    '/state/scheduled-sync-state.json': scheduledRow({ completedAtMs: pressureNowMs - 49 * pressureHourMs })
  })
  const runs = []
  runStarvedHook(fs, {
    pid: 832,
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, ['codex'], 'past the window it is not evidence, and the hook is starved')
})

// ---------------------------------------------------------------------------
// N1-A: pacing a waiver through `last-failure.json` was the wrong instrument.
// The bound then disappeared entirely whenever the operator set the documented
// `TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS=0`, and a purely contended lock wrote a
// failure checkpoint that held back the *next* hook even after the machine went
// quiet — which contradicts `coordinator.mjs`'s own rule that lock contention
// never triggers a backoff.
// ---------------------------------------------------------------------------

function starvedHook({ fs, pid, clock, env, pressure, executeSync, scheduleTrailing }) {
  return coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      failureBackoffMs: 10 * 60 * 1000,
      env: env || {},
      now: clock,
      process: fakeProcess(pid),
      resourcePressure: pressure,
      scheduleTrailing: scheduleTrailing || (() => true),
      executeSync
    }
  )
}

const alwaysBusyLoad = () => saturatedRoute({ loadAverage: [151, 148, 120], cpuCount: 16 })

test('the waiver bound holds with the failure backoff switched off', () => {
  // README and SKILL.md both document 0 as a legal setting; the bound must not depend on it.
  const fs = memoryRuntime()
  let clockMs = pressureNowMs
  let runs = 0
  let waivers = 0
  for (let minute = 1; minute <= 60; minute += 1) {
    clockMs = pressureNowMs + minute * 60 * 1000
    const result = starvedHook({
      fs,
      pid: 840 + minute,
      clock: () => clockMs,
      env: { TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS: '0' },
      pressure: alwaysBusyLoad(),
      executeSync: () => {
        runs += 1
        throw Object.assign(new Error('TokenBoard collector lock busy'), { transient: true })
      }
    })
    if (result.starvationWaiver === true) waivers += 1
    if (minute === 1) {
      // coordinator failure-backoff is configured off here; the waiver budget is its own knob.
      assert.ok(fs.files.has('/state/starvation-attempt.json'), 'a granted waiver is recorded')
    }
  }
  // Default 30-minute gap over a 60-minute hour: minutes 1 and 31.
  assert.equal(waivers, 2, `waivers should be paced by their own gap, got ${waivers}`)
  assert.equal(runs, 2, `scans should match waivers, got ${runs}`)
})

test('a waiver that lost the lock does not create a failure backoff', () => {
  // Pure contention must not poison `last-failure.json`: the next hook on a machine that has
  // gone quiet should run immediately, not wait out ten minutes.
  const fs = memoryRuntime()
  starvedHook({
    fs,
    pid: 841,
    clock: () => pressureNowMs,
    pressure: alwaysBusyLoad(),
    executeSync: () => {
      throw Object.assign(new Error('TokenBoard collector lock busy'), { transient: true })
    }
  })
  assert.equal(fs.files.has('/state/last-failure.json'), false, 'contention is not a failure to back off')

  // Quiet machine, one minute later: the hook runs rather than being held back.
  const runs = []
  const quiet = saturatedRoute({ loadAverage: [1, 1, 1], cpuCount: 16 })
  const result = starvedHook({
    fs,
    pid: 842,
    clock: () => pressureNowMs + 60 * 1000,
    pressure: quiet,
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, ['codex'])
  assert.equal(result.skippedSync, false)
})

test('a waived run keeps the ordinary transient retry chain', () => {
  // The bound lives in the waiver budget, so the retry chain for every source in the run is
  // left alone; suppressing it wholesale cost the other merged sources their documented retry.
  const fs = memoryRuntime()
  const trailing = []
  const result = starvedHook({
    fs,
    pid: 843,
    clock: () => pressureNowMs,
    pressure: alwaysBusyLoad(),
    scheduleTrailing: (trigger) => {
      trailing.push(trigger.source)
      return true
    },
    executeSync: () => {
      throw Object.assign(new Error('TokenBoard collector lock busy'), { transient: true })
    }
  })
  assert.deepEqual(trailing, ['codex'], 'the transient retry is still scheduled')
  assert.equal(result.starvationWaiver, true, 'the run was a waiver, not an ordinary deferral')
  assert.ok(fs.files.has('/state/starvation-attempt.json'), 'and the spend is on disk, not only in memory')
})

test('two hooks in the same minute do not both spend a waiver', () => {
  const fs = memoryRuntime()
  const runs = []
  for (const pid of [844, 845]) {
    const result = starvedHook({
      fs,
      pid,
      clock: () => pressureNowMs,
      pressure: alwaysBusyLoad(),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    })
    if (result.starvationWaiver === true) runs.push(`waived-${pid}`)
  }
  assert.deepEqual(runs, ['codex', 'waived-844'], 'the second hook sees the budget already spent')
})

test('the waiver gap boundary is the gap itself, not a minute off it', () => {
  // 29:59 the budget is still spent; 30:00 exactly it refills. The count assertions above are
  // sampled a minute apart, so they stay green when `>=` is narrowed to `>`.
  for (const [label, offsetMs, expectWaived] of [
    ['29:59', 30 * 60 * 1000 - 60_000, false],
    ['30:00', 30 * 60 * 1000, true]
  ]) {
    const fs = memoryRuntime({
      '/state/starvation-attempt.json': new Date(pressureNowMs - offsetMs).toISOString()
    })
    const runs = []
    const result = starvedHook({
      fs,
      pid: 860 + (expectWaived ? 1 : 0),
      clock: () => pressureNowMs,
      pressure: alwaysBusyLoad(),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    })
    assert.equal(result.starvationWaiver === true, expectWaived, `a waiver recorded ${label} ago`)
    assert.deepEqual(runs, expectWaived ? ['codex'] : [], `a waiver recorded ${label} ago`)
  }
})

test('a damaged waiver record reads as no recent waiver, and never fails the hook', () => {
  // Same shape as the cooldown's rule: refusing to run over a damaged checkpoint would strand the
  // machine with no way out but deleting the file by hand, while the cost of the fail-open direction
  // is one extra scan.
  for (const [label, value] of [
    ['not a timestamp', 'this is not a date\n'],
    ['empty', ''],
    ['a future instant', new Date(pressureNowMs + 24 * pressureHourMs).toISOString()]
  ]) {
    const fs = memoryRuntime({ '/state/starvation-attempt.json': value })
    const runs = []
    const result = starvedHook({
      fs,
      pid: 870,
      clock: () => pressureNowMs,
      pressure: alwaysBusyLoad(),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    })
    assert.equal(result.error, undefined, `${label}: reading the budget is best-effort`)
    assert.deepEqual(runs, ['codex'], `${label}: an unusable record must not block the waiver forever`)
  }
})

test('a waiver deferred by the failure backoff does not spend the budget', () => {
  // The attempt used to be recorded before the backoff gate, so an endpoint outage — during which
  // nothing scans at all — consumed a 30-minute waiver budget on every hook.
  const fs = memoryRuntime({
    '/state/last-failure.json': new Date(pressureNowMs - 60_000).toISOString(),
    '/state/starvation-attempt.json': new Date(pressureNowMs - 40 * 60 * 1000).toISOString()
  })
  const runs = []
  const result = starvedHook({
    fs,
    pid: 880,
    clock: () => pressureNowMs,
    pressure: alwaysBusyLoad(),
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, [])
  assert.equal(result.skippedReason, skipReasons.failureBackoff)
  assert.equal(
    fs.files.get('/state/starvation-attempt.json'),
    new Date(pressureNowMs - 40 * 60 * 1000).toISOString(),
    'the record must be untouched: no scan ran, so nothing was spent'
  )
})

// ---------------------------------------------------------------------------
// Round 5: two new skip reasons, both of which mean "the waiver could not be
// verified as safe", and neither of which was previously visible anywhere.
// ---------------------------------------------------------------------------

test('unverified hard signals defer without starting a scan', () => {
  const fs = memoryRuntime()
  const runs = []
  const result = coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      now: () => pressureNowMs,
      process: fakeProcess(910),
      // Driven by the real probe, not by a hand-copied object: the round-5 version spelled
      // `hardEvidenceMissing: ['swap']` here, so renaming that field in the module reddened
      // nothing in this file and the deferral quietly fell back to `resource-pressure` — "cannot
      // tell" wearing "machine busy", which is the one distinction this reason exists to make.
      resourcePressure: saturatedRoute({ swap: 'error' }),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    }
  )
  assert.deepEqual(runs, [], 'a multi-GB scan must not start on an unverified floor')
  assert.equal(result.skippedReason, skipReasons.hardSignalsUnreadable)
  const lastRun = JSON.parse(fs.files.get('/state/last-run.json'))
  assert.equal(lastRun.coordination.skippedReason, skipReasons.hardSignalsUnreadable)
  assert.deepEqual(lastRun.coordination.hardEvidenceMissing, ['swap'])
  // Cross-layer on purpose: the field name is an agreement between `coordinator.mjs` (writer) and
  // `status.mjs` (reader), and no other test in this repo drives both ends. Renaming it at the probe
  // therefore has to redden here, not just in the probe's own file.
  const asReadByStatus = collectRecentRunSummary('/state/runs', {
    now: new Date(pressureNowMs),
    readdir: () => ['2026-12-30T11-59-00.000Z-a.json'],
    readFile: () => fs.files.get('/state/last-run.json')
  })
  assert.deepEqual(asReadByStatus.hardEvidenceMissing, ['swap'], 'status must see what the run log holds')
})

test('a swapless Mac still gets its waiver through the coordinator', () => {
  // R4-2 end to end. `total = 0.00M` is an answer, so the floor on this host is complete as far as
  // it goes; refusing the waiver here would starve every hook on a machine that merely disabled swap
  // — the failure this wave was opened to remove.
  const fs = memoryRuntime()
  const runs = []
  const result = starvedHook({
    fs,
    pid: 913,
    clock: () => pressureNowMs,
    pressure: saturatedRoute({ swap: 'none' }),
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, ['codex'], 'the scan has to run')
  assert.notEqual(result.skippedReason, skipReasons.hardSignalsUnreadable)
  assert.notEqual(result.skippedReason, skipReasons.resourcePressure)
  const lastRun = JSON.parse(fs.files.get('/state/last-run.json'))
  assert.equal(lastRun.coordination.starvationWaiver, true)
  assert.equal(lastRun.coordination.hardEvidenceMissing, undefined, 'nothing was unreadable')
})

test('an idle machine with unreadable hard evidence collects, and says so', () => {
  // The other half of the R4-2 split: being blind is not being busy, so this must scan — and the
  // blindness has to reach the run log, because "this machine's floor is not working" is only
  // fixable if someone can see it after the deferral stopped being the outcome.
  const fs = memoryRuntime()
  const runs = []
  const result = starvedHook({
    fs,
    pid: 914,
    clock: () => pressureNowMs,
    pressure: saturatedRoute({ swap: 'error', loadAverage: [0.4, 0.4, 0.4] }),
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, ['codex'])
  assert.equal(result.skippedReason, undefined)
  const lastRun = JSON.parse(fs.files.get('/state/last-run.json'))
  assert.deepEqual(lastRun.coordination.hardEvidenceMissing, ['swap'])
  const asReadByStatus = collectRecentRunSummary('/state/runs', {
    now: new Date(pressureNowMs),
    readdir: () => ['2026-12-30T11-59-00.000Z-a.json'],
    readFile: () => fs.files.get('/state/last-run.json')
  })
  assert.deepEqual(asReadByStatus.hardEvidenceMissing, ['swap'], 'a scan on a blind floor is still reported')
})

test('a waiver whose budget cannot be recorded is not granted', () => {
  // P2-W: the bound depended on a writable file. With the write failing the gate silently
  // degenerated to "waive on every hook" — 60 hooks, 60 scans — which is the shape this whole
  // wave exists to remove, and the only trace was a field nobody reads.
  const fs = memoryRuntime()
  const writeFile = fs.writeFile
  fs.writeFile = (path, value, options) => {
    // The writer goes through a temp file plus rename, so every path in that pair has to fail —
    // blocking only the final name would let the temp write succeed and the rename still land.
    if (String(path).includes('starvation-attempt.json')) {
      throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' })
    }
    return writeFile(path, value, options)
  }
  const runs = []
  const result = starvedHook({
    fs: { ...fs, writeFile: fs.writeFile },
    pid: 911,
    clock: () => pressureNowMs,
    pressure: alwaysBusyLoad(),
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, [], 'no budget record, no waiver')
  assert.equal(result.skippedReason, skipReasons.waiverUnavailable)
  const lastRun = JSON.parse(fs.files.get('/state/last-run.json'))
  assert.equal(lastRun.coordination.skippedReason, skipReasons.waiverUnavailable)
  assert.match(lastRun.coordination.starvationAttemptError, /EROFS/, 'and the cause is on the record')
})

test('TOKENBOARD_RESOURCE_WAIVER_GAP_MS actually sets the gap', () => {
  // The knob is documented in README and SKILL.md, and the pacing tests above only exercised the
  // 30-minute default, so replacing the resolver with a constant kept every case green.
  const tenMinutes = { TOKENBOARD_RESOURCE_WAIVER_GAP_MS: String(10 * 60 * 1000) }
  const fs = memoryRuntime()
  const schedule = [
    [1, true],
    [6, false],
    [12, true]
  ]
  const seen = []
  let scans = 0
  for (const [minute, expectWaiver] of schedule) {
    const runs = []
    const result = starvedHook({
      fs,
      pid: 920 + minute,
      clock: () => pressureNowMs + minute * 60 * 1000,
      env: tenMinutes,
      pressure: saturatedRoute({
        loadAverage: [151, 148, 120],
        cpuCount: 16,
        env: tenMinutes
      }),
      // Attempts fail on purpose: a success would write `last-success.json` and refresh the very
      // staleness the later runs are meant to be judged against, which is how this case first
      // failed for the wrong reason.
      executeSync: (trigger) => {
        scans += 1
        throw Object.assign(new Error('TokenBoard collector lock busy'), { transient: true })
      }
    })
    seen.push(result.starvationWaiver === true)
    assert.equal(result.starvationWaiver === true, expectWaiver, `minute ${minute} under a 10-minute gap`)
  }
  assert.deepEqual(seen, [true, false, true], 'a 30-minute constant would have blocked minute 12')
  assert.equal(scans, 2, 'only the two in-budget runs scanned')
})

test('a run deferred for real pressure still names the signal it could not read', () => {
  // Round 9 P2. The wave accepts that an unreadable probe no longer blocks an idle machine
  // *because* the blindness stays visible. That guarantee had a hole in the most common case: when
  // a hard signal really is over the line and a second probe is dead, the coordinator takes the
  // plain `resource-pressure` branch, which did not copy the field. Forty hooks on such a host
  // reported `{"resource-pressure": 40}` and nothing about swap — the floor is half blind and the
  // operator has no way to find out.
  const fs = memoryRuntime()
  const runs = []
  const result = coordinatedSync(
    { kind: 'notify', source: 'codex' },
    {
      ...fs,
      stateDir: '/state',
      cooldownMs: 0,
      now: () => pressureNowMs,
      process: fakeProcess(940),
      // memory genuinely at 4% (a real hard breach) and the swap reader answering with nothing.
      resourcePressure: saturatedRoute({ memoryFreePercent: 4, swap: 'error' }),
      executeSync: (trigger) => {
        runs.push(trigger.source)
        return { source: trigger.source }
      }
    }
  )
  assert.deepEqual(runs, [])
  assert.equal(result.skippedReason, skipReasons.resourcePressure, 'the true cause is still pressure')
  assert.match(result.resourcePressure, /memory free 4%/, 'and the detail says so, not "unreadable"')
  const lastRun = JSON.parse(fs.files.get('/state/last-run.json'))
  assert.deepEqual(lastRun.coordination.hardEvidenceMissing, ['swap'])
  const asReadByStatus = collectRecentRunSummary('/state/runs', {
    now: new Date(pressureNowMs),
    readdir: () => fs.readdir('/state/runs').filter((name) => name.endsWith('.json')),
    readFile: (path) => fs.readFile(path, 'utf8')
  })
  assert.deepEqual(asReadByStatus.hardEvidenceMissing, ['swap'])
  assert.deepEqual(asReadByStatus.skippedReasons, { 'resource-pressure': 1 })
})

test('the waiver-unavailable refusal carries whatever the probe reported as unreadable', () => {
  // Round 10 P3-C. With the probe's own invariant in place (see
  // `a granted waiver never coexists with unreadable hard evidence`) this list is empty on every
  // reachable path, so the spread below cannot be exercised through the real probe. It is still the
  // coordinator's contract that whatever the probe named is carried into the run record, and the
  // user-facing promise in SKILL.md is stated for every refusal reason. So this case injects a
  // probe that *violates* the invariant on purpose: the subject here is the pass-through, not the
  // probe's shape (that coupling is pinned by the real-probe cases above).
  const fs = memoryRuntime()
  const writeFile = fs.writeFile
  fs.writeFile = (path, value, options) => {
    if (String(path).includes('starvation-attempt.json')) {
      throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' })
    }
    return writeFile(path, value, options)
  }
  const runs = []
  const result = starvedHook({
    fs,
    pid: 951,
    clock: () => pressureNowMs,
    pressure: () => ({
      enabled: true,
      pressured: false,
      starved: true,
      softOnly: true,
      hardEvidenceMissing: ['swap'],
      detail: 'load 148 (9.3/cpu, 5m) > 2/cpu'
    }),
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, [], 'the waiver was refused, so nothing scanned')
  assert.equal(result.skippedReason, skipReasons.waiverUnavailable)
  assert.deepEqual(result.hardEvidenceMissing, ['swap'])
  const lastRun = JSON.parse(fs.files.get('/state/last-run.json'))
  assert.deepEqual(lastRun.coordination.hardEvidenceMissing, ['swap'])
  assert.equal(lastRun.coordination.skippedReason, skipReasons.waiverUnavailable)
})
