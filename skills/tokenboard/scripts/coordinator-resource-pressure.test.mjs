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
  assert.equal(seen[0].lastSuccessMs, pressureNowMs - 5 * pressureHourMs)
})
