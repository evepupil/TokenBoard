import assert from 'node:assert/strict'
import test from 'node:test'
import * as pressureModule from './resource-pressure.mjs'
import {
  readResourcePressure,
  parseMemoryPressureOutput,
  parseMeminfo,
  parsePsiIo,
  parseSwapUsage
} from './resource-pressure.mjs'

// Read through the namespace so a not-yet-exported constant is an assertion failure against the
// old implementation rather than a module-level SyntaxError that hides every other case in this file.
const { defaultLoadPerCpuMax, defaultStarvationStaleAfterMs, hardPressureReasons, softPressureReasons } = pressureModule

// A fixed clock so the staleness arithmetic is written as an offset, not as wall time.
const testNowMs = Date.parse('2026-12-30T12:00:00.000Z')
const hourMs = 60 * 60_000

function darwin(overrides = {}) {
  return {
    platform: 'darwin',
    env: {},
    runCommand: (command, args) => {
      if (command === '/usr/bin/memory_pressure') return { stdout: 'System-wide memory free percentage: 62%\n' }
      if (command === '/usr/bin/sysctl')
        return { stdout: 'total = 2048.00M  used = 512.00M  free = 1536.00M  (encrypted)\n' }
      return { stdout: '' }
    },
    loadAverage: () => [1, 1, 1],
    cpuCount: 8,
    // Most of these tests are about whether a breach *blocks*, which since G5-1 also depends on
    // how long it has been since anything was collected. Default to "collected an hour ago" so a
    // load breach reads as blocking, exactly as it did before that rule existed; the starvation
    // tests below pass their own `lastCollectionMs` explicitly.
    nowMs: testNowMs,
    lastCollectionMs: testNowMs - hourMs,
    ...overrides
  }
}

test('a healthy machine reports no pressure', () => {
  const result = readResourcePressure(darwin())
  assert.equal(result.enabled, true)
  assert.equal(result.pressured, false)
  assert.equal(result.metrics.memoryFreePercent, 62)
  assert.equal(result.metrics.swapUsedPercent, 25)
})

test('low free memory trips the guard', () => {
  const result = readResourcePressure(
    darwin({
      runCommand: () => ({ stdout: 'System-wide memory free percentage: 4%\n' })
    })
  )
  assert.equal(result.pressured, true)
  assert.equal(result.reason, 'memory')
  assert.match(result.detail, /memory free 4% < 10%/)
})

test('a nearly full swap trips the guard', () => {
  const result = readResourcePressure(
    darwin({
      runCommand: (command) =>
        command === '/usr/bin/memory_pressure'
          ? { stdout: 'System-wide memory free percentage: 40%\n' }
          : { stdout: 'total = 1000.00M  used = 950.00M  free = 50.00M  (encrypted)\n' }
    })
  )
  assert.equal(result.pressured, true)
  assert.equal(result.reason, 'swap')
})

test('a saturated machine trips the guard on load alone', () => {
  const result = readResourcePressure(darwin({ loadAverage: () => [80, 70, 60], cpuCount: 16 }))
  assert.equal(result.pressured, true)
  assert.equal(result.reason, 'load')
  // G5-2 moved the verdict onto the smaller of the two windows, so 70 (5m) is what blocks here
  // rather than 80 (1m); 70/16 = 4.375 per CPU against a limit of 2.
  assert.match(result.detail, /load 70 \(4\.4\/cpu, 5m\) > 2\/cpu/)
})

test('Linux reads MemAvailable, swap and I/O PSI', () => {
  const files = {
    '/proc/meminfo': [
      'MemTotal:       16000000 kB',
      'MemFree:         1000000 kB',
      'MemAvailable:    8000000 kB',
      'SwapTotal:       8000000 kB',
      'SwapFree:        4000000 kB'
    ].join('\n'),
    '/proc/pressure/io': 'some avg10=75.12 avg60=40.00 avg300=10.00 total=1234\nfull avg10=10.00\n'
  }
  const result = readResourcePressure({
    platform: 'linux',
    env: {},
    readFile: (path) => files[path],
    loadAverage: () => [2, 2, 2],
    cpuCount: 8
  })
  assert.equal(result.pressured, true)
  assert.equal(result.reason, 'io')
  assert.equal(result.metrics.memoryFreePercent, 50)
  assert.equal(result.metrics.swapUsedPercent, 50)
  assert.equal(result.metrics.ioAvg10, 75.12)
})

test('Linux without PSI falls back to the other signals instead of failing', () => {
  const result = readResourcePressure({
    platform: 'linux',
    env: {},
    readFile: (path) => {
      if (path !== '/proc/meminfo') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return 'MemTotal:       1000000 kB\nMemAvailable:    900000 kB\n'
    },
    loadAverage: () => [0, 0, 0],
    cpuCount: 4
  })
  assert.equal(result.pressured, false)
  assert.equal(result.metrics.ioAvg10, undefined)
})

test('Windows reads available physical memory from the OS', () => {
  const result = readResourcePressure({
    platform: 'win32',
    env: {},
    freemem: () => 1 * 1024 ** 3,
    totalmem: () => 16 * 1024 ** 3,
    loadAverage: () => [0, 0, 0],
    cpuCount: 8
  })
  assert.equal(result.pressured, true)
  assert.equal(result.reason, 'memory')
  assert.equal(result.metrics.load1m, undefined)
})

test('an unreadable machine fails open', () => {
  const result = readResourcePressure({
    platform: 'darwin',
    env: {},
    runCommand: () => {
      throw new Error('probe exploded')
    },
    loadAverage: () => [0, 0, 0],
    cpuCount: 8
  })
  assert.equal(result.enabled, true)
  assert.equal(result.pressured, false)
  assert.equal(result.error, 'probe exploded')
})

test('TOKENBOARD_RESOURCE_GUARD=off disables the probe entirely', () => {
  const result = readResourcePressure(darwin({ env: { TOKENBOARD_RESOURCE_GUARD: 'off' } }))
  assert.equal(result.enabled, false)
  assert.equal(result.pressured, false)
})

test('invalid guard settings are rejected rather than silently ignored', () => {
  assert.throws(
    () => readResourcePressure(darwin({ env: { TOKENBOARD_RESOURCE_GUARD: 'maybe' } })),
    /must be 'on' or 'off'/
  )
  assert.throws(
    () => readResourcePressure(darwin({ env: { TOKENBOARD_RESOURCE_MEMORY_FREE_MIN_PERCENT: 'abc' } })),
    /integer percentage/
  )
  assert.throws(
    () => readResourcePressure(darwin({ env: { TOKENBOARD_RESOURCE_MEMORY_FREE_MIN_PERCENT: '150' } })),
    /integer percentage/
  )
})

test('thresholds are configurable', () => {
  const result = readResourcePressure(darwin({ env: { TOKENBOARD_RESOURCE_MEMORY_FREE_MIN_PERCENT: '70' } }))
  assert.equal(result.pressured, true)
  assert.equal(result.reason, 'memory')
})

test('parsers handle the real command formats', () => {
  assert.equal(parseMemoryPressureOutput('Pageouts: 656596\n\nSystem-wide memory free percentage: 80%\n'), 80)
  assert.equal(parseMemoryPressureOutput(''), undefined)
  assert.deepEqual(parseSwapUsage('total = 14.00G  used = 7.00G  free = 7.00G  (encrypted)'), {
    totalMib: 14336,
    usedMib: 7168,
    usedPercent: 50
  })
  assert.equal(parseSwapUsage('nonsense'), undefined)
  assert.deepEqual(parseMeminfo('MemTotal: 100 kB\nMemAvailable: 40 kB\nSwapTotal: 10 kB\nSwapFree: 5 kB'), {
    totalKb: 100,
    availableKb: 40,
    swapTotalKb: 10,
    swapFreeKb: 5
  })
  assert.equal(parsePsiIo('some avg10=3.5 avg60=0.0'), 3.5)
  assert.equal(parsePsiIo(''), undefined)
})

// ---------------------------------------------------------------------------
// G5-3: the load threshold had no env override, so a machine that legitimately
// runs hot could not widen it without editing the skill. The other three knobs
// have always been tunable; this closes the gap with the same namespace.
// ---------------------------------------------------------------------------

test('TOKENBOARD_RESOURCE_LOAD_PER_CPU_MAX raises the load threshold', () => {
  // 4 CPUs and load 12 = 3/cpu: over the default of 2, under a raised threshold of 4.
  const atDefault = readResourcePressure(darwin({ loadAverage: () => [12, 12, 12], cpuCount: 4 }))
  assert.equal(atDefault.pressured, true)
  assert.equal(atDefault.reason, 'load')
  assert.equal(atDefault.metrics.loadPerCpu, 3)
  assert.equal(defaultLoadPerCpuMax, 2)

  const raised = readResourcePressure(
    darwin({ loadAverage: () => [12, 12, 12], cpuCount: 4, env: { TOKENBOARD_RESOURCE_LOAD_PER_CPU_MAX: '4' } })
  )
  assert.equal(raised.pressured, false, 'a threshold of 4/cpu must not trip a 3/cpu machine')
})

test('the load threshold accepts fractions, unlike the percentage knobs', () => {
  const result = readResourcePressure(
    darwin({ loadAverage: () => [8, 8, 8], cpuCount: 4, env: { TOKENBOARD_RESOURCE_LOAD_PER_CPU_MAX: '1.5' } })
  )
  assert.equal(result.pressured, true)
  assert.match(result.detail, /> 1\.5\/cpu/)
})

test('an invalid load threshold throws instead of silently falling back', () => {
  for (const raw of ['abc', '0', '-2', '', ' ']) {
    if (raw === '') {
      // Empty follows the shared convention for "unset": the default applies.
      const result = readResourcePressure(
        darwin({ loadAverage: () => [80, 80, 80], cpuCount: 4, env: { TOKENBOARD_RESOURCE_LOAD_PER_CPU_MAX: '' } })
      )
      assert.equal(result.pressured, true)
      continue
    }
    assert.throws(
      () => readResourcePressure(darwin({ env: { TOKENBOARD_RESOURCE_LOAD_PER_CPU_MAX: raw } })),
      /TOKENBOARD_RESOURCE_LOAD_PER_CPU_MAX must be a positive number/,
      `rejects ${JSON.stringify(raw)}`
    )
  }
})

// ---------------------------------------------------------------------------
// G5-2: load1m is a single sample. One compile or one `pnpm install` put the
// 1-minute average over 2/cpu and starved every hook for the rest of the night
// on a machine that was idle again a minute later. Taking the smaller of the
// 1- and 5-minute averages demands sustained saturation instead of a spike, and
// still blocks a machine that is genuinely loaded the whole time.
// ---------------------------------------------------------------------------

test('a one-minute load spike does not trip the guard when the 5-minute average is calm', () => {
  // load1m 32 on 8 CPUs = 4/cpu (the old rule would skip); load5m 3 = 0.375/cpu.
  const result = readResourcePressure(darwin({ loadAverage: () => [32, 3, 3], cpuCount: 8 }))
  assert.equal(result.pressured, false, 'a spike measured only in the 1-minute window must not stop a scan')
  assert.equal(result.metrics.load1m, 32)
  assert.equal(result.metrics.load5m, 3)
  assert.equal(result.metrics.loadBasis, '5m')
})

test('sustained overload still trips the guard on the 5-minute average', () => {
  const result = readResourcePressure(darwin({ loadAverage: () => [151, 148, 120], cpuCount: 16 }))
  assert.equal(result.pressured, true)
  assert.equal(result.reason, 'load')
  assert.equal(result.metrics.loadBasis, '5m')
  assert.match(result.detail, /load 148 \(9\.3\/cpu, 5m\) > 2\/cpu/)
})

test('a load that has just fallen away releases the gate without waiting for load5m', () => {
  // This is the price of taking the smaller window, stated rather than hidden: while the
  // 5-minute average is still saturated but the 1-minute reading has dropped, the scan is
  // allowed. The 1-minute reading is what says the burst is over.
  const result = readResourcePressure(darwin({ loadAverage: () => [1, 20, 18], cpuCount: 8 }))
  assert.equal(result.pressured, false)
  assert.equal(result.metrics.load1m, 1)
  assert.equal(result.metrics.load5m, 20)
  assert.equal(result.metrics.loadBasis, '1m')
})

test('both windows must be saturated for the load rule to fire at all', () => {
  // The smaller window can only ever lower the reading, so a machine that is high in one
  // window and low in the other is allowed. Stating it as a test keeps the choice honest:
  // `sustained overload` above covers both-high, this covers one-high.
  const only1m = readResourcePressure(darwin({ loadAverage: () => [150, 0.5, 0.4], cpuCount: 16 }))
  assert.equal(only1m.pressured, false)
  assert.equal(only1m.metrics.loadBasis, '5m')
  const only5m = readResourcePressure(darwin({ loadAverage: () => [0.5, 150, 140], cpuCount: 16 }))
  assert.equal(only5m.pressured, false)
  assert.equal(only5m.metrics.loadBasis, '1m')
})

test('an unusable 5-minute reading falls back to load1m rather than weakening the gate', () => {
  // Some platforms hand back a non-finite or zero second field. Treating that as a
  // real "0" would make min() always zero and switch the load rule off invisibly.
  for (const load5m of [0, undefined, NaN, null]) {
    const result = readResourcePressure(darwin({ loadAverage: () => [80, load5m, 60], cpuCount: 8 }))
    assert.equal(result.pressured, true, `load5m=${String(load5m)} must not disable the load rule`)
    assert.equal(result.metrics.loadBasis, '1m')
    assert.equal(result.metrics.load5m, undefined)
  }
})

// ---------------------------------------------------------------------------
// G5-1: staleness must outrank the soft signal. Every other reading on this
// machine was normal while the hook path went 48 hours without a collection,
// because one load spike per hook event was enough to refuse it forever.
// ---------------------------------------------------------------------------

test('hard and soft breaches are separated by which failure mode they guard', () => {
  assert.deepEqual(hardPressureReasons, ['memory', 'swap', 'io'])
  assert.deepEqual(softPressureReasons, ['load'])
  const memory = readResourcePressure(
    darwin({ runCommand: () => ({ stdout: 'System-wide memory free percentage: 4%\n' }) })
  )
  assert.equal(memory.severity, 'hard')
  const load = readResourcePressure(darwin({ loadAverage: () => [151, 148, 120], cpuCount: 16 }))
  assert.equal(load.severity, 'soft')
})

test('a soft breach does not block a run that has not collected for 48 hours', () => {
  const result = readResourcePressure(
    darwin({
      loadAverage: () => [151, 148, 120],
      cpuCount: 16,
      nowMs: testNowMs,
      lastCollectionMs: testNowMs - 49 * hourMs
    })
  )
  assert.equal(result.pressured, false, 'starvation outranks the load signal')
  assert.equal(result.starved, true)
  assert.equal(result.softOnly, true)
  assert.equal(result.metrics.loadBasis, '5m')
  assert.ok(result.detail.includes('load 148'), 'the readings are still reported for the run log')
})

test('the staleness window is the boundary itself: 47h and 47:59 block, 48h does not', () => {
  assert.equal(defaultStarvationStaleAfterMs, 48 * 60 * 60_000)
  const saturated = { loadAverage: () => [151, 148, 120], cpuCount: 16 }
  for (const [ageMs, expectBlocks] of [
    [47 * hourMs, true],
    [48 * hourMs - 60_000, true],
    [48 * hourMs, false],
    [49 * hourMs, false]
  ]) {
    const result = readResourcePressure(darwin({ ...saturated, nowMs: testNowMs, lastCollectionMs: testNowMs - ageMs }))
    assert.equal(
      result.pressured,
      expectBlocks,
      `an age of ${ageMs / hourMs}h against a ${defaultStarvationStaleAfterMs / hourMs}h window`
    )
    if (expectBlocks) assert.equal(result.reason, 'load')
    else assert.equal(result.starved, true)
  }
})

test('a hard breach still blocks no matter how stale the last collection is', () => {
  // This is the 2026-11-24 guard: memory/swap/io are what turned a two-minute sync into a
  // 26.4-minute one that died before the upload was acknowledged. Starvation cannot waive them.
  const result = readResourcePressure(
    darwin({
      runCommand: () => ({ stdout: 'System-wide memory free percentage: 4%\n' }),
      nowMs: testNowMs,
      lastCollectionMs: testNowMs - 30 * 24 * hourMs
    })
  )
  assert.equal(result.pressured, true)
  assert.equal(result.reason, 'memory')
  assert.equal(result.severity, 'hard')
  assert.equal(result.starved, undefined, 'a hard breach never reports a starvation waiver')
})

test('a mixed breach blocks on the hard signal: a soft one cannot dilute it', () => {
  // Linux gives an I/O PSI breach (hard) alongside the load breach (soft); the load rule must
  // not be waived just because the machine is starved, because I/O stall is the 2026-11-24 shape.
  const result = readResourcePressure({
    platform: 'linux',
    env: {},
    readFile: (path) => {
      if (path === '/proc/meminfo') return 'MemTotal: 1000000 kB\nMemAvailable: 900000 kB\nSwapTotal: 0 kB\n'
      if (path === '/proc/pressure/io') return 'some avg10=95.0 avg60=80.0 avg300=10.0 total=1\n'
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    loadAverage: () => [151, 148, 120],
    cpuCount: 16,
    nowMs: testNowMs,
    lastCollectionMs: testNowMs - 49 * hourMs
  })
  assert.equal(result.pressured, true)
  assert.equal(result.reason, 'io')
  assert.equal(result.severity, 'hard')
  assert.equal(result.starved, undefined)
})

test('an unknown last success is treated as starvation, not as freshness', () => {
  // A machine that has never completed a hook sync has the strongest claim on the next
  // window where only the soft signal is talking.
  for (const lastCollectionMs of [undefined, null, NaN]) {
    const result = readResourcePressure(
      darwin({ loadAverage: () => [151, 148, 120], cpuCount: 16, nowMs: testNowMs, lastCollectionMs })
    )
    assert.equal(result.pressured, false, `lastCollectionMs=${String(lastCollectionMs)} must count as starved`)
    assert.equal(result.starved, true)
  }
})

test('a last-success timestamp in the future is unusable and counts as starvation', () => {
  // Same shape as the cooldown checkpoint: a clock rollback must not make the run look fresh.
  const result = readResourcePressure(
    darwin({
      loadAverage: () => [151, 148, 120],
      cpuCount: 16,
      nowMs: testNowMs,
      lastCollectionMs: testNowMs + 6 * hourMs
    })
  )
  assert.equal(result.pressured, false)
  assert.equal(result.starved, true)
})

test('TOKENBOARD_RESOURCE_STALE_AFTER_MS retunes the starvation window', () => {
  const oneHour = 60 * 60_000
  const result = readResourcePressure(
    darwin({
      loadAverage: () => [151, 148, 120],
      cpuCount: 16,
      nowMs: testNowMs,
      lastCollectionMs: testNowMs - 2 * oneHour,
      env: { TOKENBOARD_RESOURCE_STALE_AFTER_MS: String(oneHour) }
    })
  )
  assert.equal(result.pressured, false)
  assert.equal(result.staleAfterMs, oneHour)

  assert.throws(
    () => readResourcePressure(darwin({ env: { TOKENBOARD_RESOURCE_STALE_AFTER_MS: 'soon' } })),
    /TOKENBOARD_RESOURCE_STALE_AFTER_MS must be a positive whole number of milliseconds/
  )
  assert.throws(
    () => readResourcePressure(darwin({ env: { TOKENBOARD_RESOURCE_STALE_AFTER_MS: '0' } })),
    /TOKENBOARD_RESOURCE_STALE_AFTER_MS must be a positive whole number of milliseconds/,
    '0 would turn the soft gate off, which is what TOKENBOARD_RESOURCE_GUARD=off is for'
  )
})

test('disabling the guard reports neither pressure nor starvation', () => {
  const result = readResourcePressure(
    darwin({
      env: { TOKENBOARD_RESOURCE_GUARD: 'off' },
      loadAverage: () => [151, 148, 120],
      cpuCount: 16,
      nowMs: testNowMs,
      lastCollectionMs: testNowMs - 49 * hourMs
    })
  )
  assert.equal(result.enabled, false)
  assert.equal(result.pressured, false)
  assert.equal(result.starved, undefined)
})

// N2: swap was the one hard signal with no behavioural pin. Moving it to `soft` and editing the
// list assertion to match left the whole suite green, which means nothing tested that a swapping
// machine still defers however starved it is — the exact 2026-11-24 condition.
test('a swapping machine still defers however long it has gone without collecting', () => {
  const result = readResourcePressure(
    darwin({
      runCommand: (command) =>
        command === '/usr/bin/memory_pressure'
          ? { stdout: 'System-wide memory free percentage: 40%\n' }
          : { stdout: 'total = 1000.00M  used = 995.00M  free = 5.00M  (encrypted)\n' },
      nowMs: testNowMs,
      lastCollectionMs: testNowMs - 30 * 24 * hourMs
    })
  )
  assert.equal(result.pressured, true, 'swap is a hard breach: starvation cannot waive it')
  assert.equal(result.reason, 'swap')
  assert.equal(result.severity, 'hard')
  assert.equal(result.starved, undefined)
  assert.match(result.detail, /swap used 99\.5% >= 90%/)
})

test('an explicit staleAfterMs is honoured, not quietly discarded', () => {
  // The coordinator resolves the window once and passes it to both halves of the judgement.
  // Until this case existed the probe ignored the field: it read only its own env default, so a
  // caller widening the window changed nothing while looking like it did.
  const sixDays = 6 * 24 * hourMs
  const base = { loadAverage: () => [151, 148, 120], cpuCount: 16, nowMs: testNowMs, lastCollectionMs: testNowMs - sixDays }
  assert.equal(readResourcePressure(darwin(base)).pressured, false, '6 days is past the 48h default')

  const widened = readResourcePressure(darwin({ ...base, staleAfterMs: 7 * 24 * hourMs }))
  assert.equal(widened.pressured, true, 'under a 7-day window a 6-day-old collection is not starvation')
  assert.equal(widened.reason, 'load')
  assert.equal(widened.staleAfterMs, 7 * 24 * hourMs, 'the reported window is the one applied')
})
