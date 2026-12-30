import assert from 'node:assert/strict'
import test from 'node:test'
import { coordinatedSync } from './coordinator.mjs'
import { fakeProcess, memoryRuntime } from './coordinator-test-helpers.mjs'
import { appendSignal } from './coordinator-signal.mjs'
import { createResourcePressureProbe } from './resource-pressure.mjs'

// Everything a G5 test needs to stand up the real probe without touching the host: the load
// numbers are injected, so a busy CI box cannot flip these verdicts.
const pressureNowMs = Date.parse('2026-12-30T12:00:00.000Z')
const pressureHourMs = 60 * 60_000

function saturatedRoute(options = {}) {
  return createResourcePressureProbe({
    platform: 'darwin',
    env: options.env || {},
    runCommand: (command) => {
      if (command === '/usr/bin/memory_pressure') {
        return { stdout: `System-wide memory free percentage: ${options.memoryFreePercent ?? 62}%\n` }
      }
      return { stdout: 'total = 2048.00M  used = 512.00M  free = 1536.00M  (encrypted)\n' }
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

test('a waived run that loses the collector lock schedules no trailing retries', () => {
  const fs = memoryRuntime()
  const trailing = []
  const result = runStarvedHook(fs, {
    pid: 803,
    scheduleTrailing: (trigger) => {
      trailing.push(trigger)
      return true
    },
    executeSync: () => {
      throw Object.assign(new Error('TokenBoard collector lock busy'), { transient: true })
    }
  })
  assert.deepEqual(trailing, [], 'a waiver buys one attempt, not a 60s chain behind it')
  assert.equal(result.transientRetriesSkipped, true)
})

test('a failed waiver is paced, so the next hook defers instead of scanning again', () => {
  const fs = memoryRuntime()
  // Round one: waived, and it fails.
  const first = runStarvedHook(fs, {
    pid: 804,
    scheduleTrailing: () => true,
    executeSync: () => {
      throw Object.assign(new Error('TokenBoard collector lock busy'), { transient: true })
    }
  })
  assert.equal(first.starvationWaiver, true)
  assert.ok(fs.files.get('/state/last-failure.json'), 'the failed waiver left a checkpoint')

  // Round two: same readings, still starved. It must not spend another scan.
  const runs = []
  const second = runStarvedHook(fs, {
    pid: 805,
    executeSync: (trigger) => {
      runs.push(trigger.source)
      return { source: trigger.source }
    }
  })
  assert.deepEqual(runs, [], 'waived attempts are bounded by the failure backoff')
  assert.equal(second.skippedReason, 'failure-backoff')
})

test('consecutive starved hooks cost one scan per backoff window, not one per hook', () => {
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
  assert.equal(waivers, 6, 'one waiver per ten-minute window, not one per hook')
  assert.equal(runs, 6, `sixty starved hooks must not buy sixty scans (got ${runs})`)
  assert.ok(heldLockSeconds <= 6 * 60, `held-lock budget exceeded: ${heldLockSeconds}s`)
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
      resourcePressure: saturatedRoute({ loadAverage: [151, 148, 120], cpuCount: 16, env: { TOKENBOARD_RESOURCE_STALE_AFTER_MS: String(7 * 24 * 60 * 60 * 1000) } }),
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
