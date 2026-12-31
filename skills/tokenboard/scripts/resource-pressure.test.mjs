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
    // Matched by argument, not by the command path: the previous stub keyed on the literal
    // `/usr/bin/sysctl`, which is not a path that exists on macOS, so it confirmed the
    // implementation's own wrong assumption instead of catching it.
    runCommand: (command, args) => {
      if (Array.isArray(args) && args.includes('vm.swapusage'))
        return { stdout: 'total = 2048.00M  used = 512.00M  free = 1536.00M  (encrypted)\n' }
      return { stdout: 'System-wide memory free percentage: 62%\n' }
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
  const base = {
    loadAverage: () => [151, 148, 120],
    cpuCount: 16,
    nowMs: testNowMs,
    lastCollectionMs: testNowMs - sixDays
  }
  assert.equal(readResourcePressure(darwin(base)).pressured, false, '6 days is past the 48h default')

  const widened = readResourcePressure(darwin({ ...base, staleAfterMs: 7 * 24 * hourMs }))
  assert.equal(widened.pressured, true, 'under a 7-day window a 6-day-old collection is not starvation')
  assert.equal(widened.reason, 'load')
  assert.equal(widened.staleAfterMs, 7 * 24 * hourMs, 'the reported window is the one applied')
})

// ---------------------------------------------------------------------------
// P1-1 / P1-2 (round 5). "No hard signal breached" and "the hard signals were never
// read" were the same value, so a probe that answers with nothing became `softOnly`
// and a starved hook was waved into a 4.6-7.6 GB scan. On darwin the second half was
// already true in production: the swap probe called /usr/bin/sysctl, which does not
// exist on macOS, so swap never entered metrics at all.
// ---------------------------------------------------------------------------

function darwinProbe({
  swapStdout,
  memoryStdout = 'System-wide memory free percentage: 83%\n',
  load = [151, 148, 120]
}) {
  const calls = []
  return {
    calls,
    options: {
      platform: 'darwin',
      env: {},
      runCommand: (command, args) => {
        calls.push({ command, args })
        if (command.endsWith('/memory_pressure')) return { stdout: memoryStdout }
        if (Array.isArray(args) && args.includes('vm.swapusage')) {
          return swapStdout === null ? { error: 'ENOENT', stdout: undefined } : { stdout: swapStdout }
        }
        return { stdout: '' }
      },
      loadAverage: () => load,
      cpuCount: 16,
      nowMs: testNowMs,
      lastCollectionMs: testNowMs - 49 * hourMs
    }
  }
}

test('an unreadable hard signal is not evidence of health', () => {
  const { options } = darwinProbe({ swapStdout: null })
  const result = readResourcePressure(options)
  assert.deepEqual(result.hardEvidenceMissing, ['swap'])
  assert.equal(result.pressured, true, 'a missing hard reading must block, not waive')
  assert.equal(result.starved, undefined, 'the waiver must not fire on unverified hard signals')
  assert.match(result.detail, /hard evidence unreadable: swap/)
})

test('a readable hard signal still allows the waiver', () => {
  const { options } = darwinProbe({ swapStdout: 'total = 12288.00M  used = 3000.00M  free = 9288.00M' })
  const result = readResourcePressure(options)
  assert.equal(result.hardEvidenceMissing, undefined)
  assert.equal(result.pressured, false)
  assert.equal(result.starved, true)
})

test('a swapping machine is caught by the darwin probe, not just documented', () => {
  // The default threshold is 90%. The reporting machine measured 10994/12288 = 89.5% at the time of
  // this wave, i.e. just under it, so the fixture crosses deliberately at 11100/12288 = 90.3%.
  // The point is not the exact number: before the path fix this reading never reached the rule at
  // all on macOS, whatever it was.
  const { options } = darwinProbe({ swapStdout: 'total = 12288.00M  used = 11100.00M  free = 1188.00M  (encrypted)' })
  const result = readResourcePressure(options)
  assert.equal(result.pressured, true)
  assert.equal(result.reason, 'swap')
  assert.equal(result.severity, 'hard')
})

test('the darwin swap probe tries a path that exists on macOS', () => {
  // The old stub matched the literal `/usr/bin/sysctl`, so it confirmed the implementation's own
  // wrong assumption. Matching by argument instead means the shared fixture answers whichever path
  // the module tries, which in turn means nothing else in this file can see a wrong path at all:
  // the reading still arrives, so the blocking tests stay green. This assertion is therefore the
  // only defence for the candidate list, and it reads the attempted commands directly.
  const { calls, options } = darwinProbe({ swapStdout: 'total = 1000.00M  used = 10.00M  free = 990.00M' })
  readResourcePressure(options)
  const swapCalls = calls.filter((call) => Array.isArray(call.args) && call.args.includes('vm.swapusage'))
  assert.ok(swapCalls.length >= 1, 'the swap probe must run')
  assert.notDeepEqual(
    swapCalls.map((call) => call.command),
    ['/usr/bin/sysctl'],
    '/usr/bin/sysctl does not exist on macOS; a single wrong path must not be the only attempt'
  )
  const success = swapCalls.at(-1)
  assert.ok(/\/sbin\/sysctl$|^sysctl$/.test(success.command), `swap must land on a real path, got ${success.command}`)
})

test('win32 keeps its waiver channel even though it has no load average', () => {
  // os.loadavg() is [0,0,0] on Windows. Treating "no load" as a missing hard signal would let the
  // P1-1 fix silently close starvation waivers for every Windows install.
  const result = readResourcePressure({
    platform: 'win32',
    env: {},
    freemem: () => 13 * 1024 ** 3,
    totalmem: () => 16 * 1024 ** 3,
    loadAverage: () => [0, 0, 0],
    cpuCount: 8,
    nowMs: testNowMs,
    lastCollectionMs: testNowMs - 49 * hourMs
  })
  // Windows has no load average, so it never produces a soft breach and the waiver path is not
  // reached at all; what this pins is that the P1-1 rule must not read "no load" as a missing
  // hard signal, which would have made every Windows run blocked outright.
  assert.equal(result.hardEvidenceMissing, undefined)
  assert.equal(result.pressured, false)
})

test('a linux box without swap or PSI is not punished for its kernel', () => {
  // SwapTotal=0 and no /proc/pressure/io are legitimate configurations, not probe failures.
  const result = readResourcePressure({
    platform: 'linux',
    env: {},
    readFile: (path) => {
      if (path === '/proc/meminfo') return 'MemTotal: 1000000 kB\nMemAvailable: 900000 kB\nSwapTotal: 0 kB\n'
      const error = new Error('ENOENT')
      error.code = 'ENOENT'
      throw error
    },
    loadAverage: () => [151, 148, 120],
    cpuCount: 16,
    nowMs: testNowMs,
    lastCollectionMs: testNowMs - 49 * hourMs
  })
  assert.equal(result.hardEvidenceMissing, undefined)
  assert.equal(result.pressured, false)
  assert.equal(result.starved, true)
})

test('a linux box whose PSI file exists but will not read is treated as missing evidence', () => {
  const result = readResourcePressure({
    platform: 'linux',
    env: {},
    readFile: (path) => {
      if (path === '/proc/meminfo') return 'MemTotal: 1000000 kB\nMemAvailable: 900000 kB\nSwapTotal: 0 kB\n'
      const error = new Error('EACCES')
      error.code = 'EACCES'
      throw error
    },
    loadAverage: () => [151, 148, 120],
    cpuCount: 16,
    nowMs: testNowMs,
    lastCollectionMs: testNowMs - 49 * hourMs
  })
  assert.deepEqual(result.hardEvidenceMissing, ['io'])
  assert.equal(result.pressured, true)
})

test('an absent-by-config signal and an absent-by-probe-failure signal read differently', () => {
  // The reviewer's discriminating case: on `5daff072` both situations produced the identical detail
  // string, so a test that only asks "is swap missing" cannot tell a correct fix from a wrong one —
  // both block, or both waive, with no observable difference. Same host, same load breach, same
  // starvation: only the reason for the missing reading differs, and that difference has to be in
  // the output, not in a comment.
  const load = [151, 148, 120]
  const base = {
    platform: 'linux',
    env: {},
    loadAverage: () => load,
    cpuCount: 16,
    nowMs: testNowMs,
    lastCollectionMs: testNowMs - 49 * hourMs
  }
  const noSwapConfig = readResourcePressure({
    ...base,
    readFile: (path) => {
      if (path === '/proc/meminfo') return 'MemTotal: 1000000 kB\nMemAvailable: 900000 kB\nSwapTotal: 0 kB\n'
      const error = new Error('ENOENT')
      error.code = 'ENOENT'
      throw error
    }
  })
  const swapProbeFailed = readResourcePressure({
    ...base,
    readFile: (path) => {
      if (path === '/proc/meminfo') return 'MemTotal: 1000000 kB\nMemAvailable: 900000 kB\nSwapTotal: 0 kB\n'
      if (path === '/proc/pressure/io') {
        const error = new Error('EACCES')
        error.code = 'EACCES'
        throw error
      }
      return ''
    }
  })
  assert.deepEqual(noSwapConfig.hardEvidenceMissing, undefined, 'a machine with no swap is not a failed probe')
  assert.deepEqual(swapProbeFailed.hardEvidenceMissing, ['io'], 'a refused file is')
  assert.equal(noSwapConfig.pressured, false)
  assert.equal(swapProbeFailed.pressured, true)
  assert.notEqual(noSwapConfig.detail, swapProbeFailed.detail, 'the two must never print the same line')
  assert.match(swapProbeFailed.detail, /hard evidence unreadable: io/)
  // and the not-applicable side is recorded too, so a reader can see what was skipped and why
  assert.deepEqual(noSwapConfig.metrics.hardEvidenceNotApplicable.sort(), ['io', 'swap'])
})

// ---------------------------------------------------------------------------
// R4-2 (round 6). The round-5 rule read "no hard signal breached" and "the hard probes
// could not answer" as the same question, and answered both with "defer". A Mac with swap
// turned off prints a perfectly parseable `total = 0.00M`; parseSwapUsage threw that answer
// away, the collector filed it as missing evidence, and an *idle* machine got deferred by
// every single hook — the exact failure this wave exists to remove, now manufactured by the
// fix itself. The gate has to split two questions: "should this round defer for pressure?"
// is answered only by a real breach; "may a soft breach buy the waiver?" is the one that
// requires verified hard evidence.
// ---------------------------------------------------------------------------

const idleLoad = [0.4, 0.4, 0.4] // 16 CPUs => 0.025/cpu, far under the default 2/cpu

test('an idle machine with unreadable hard evidence still collects', () => {
  const { options } = darwinProbe({ swapStdout: null, load: idleLoad })
  const result = readResourcePressure(options)
  // Nothing is breached. Being blind is not the same as being busy, and a gate that defers
  // a healthy idle machine never lets the queue drain: it converts "slow" into "never".
  assert.equal(result.pressured, false, 'an unreadable probe is not evidence of pressure')
  // The blindness must not disappear either: it is the only way anyone learns that this
  // machine's floor is not actually working.
  assert.deepEqual(result.hardEvidenceMissing, ['swap'], 'but it stays visible on the result')
})

test('a Mac with swap disabled is a configuration, not a failed probe', () => {
  // Default load here is a real soft breach, so this also proves the waiver is reachable:
  // a machine that cannot be asked for swap telemetry must still be allowed to collect.
  const { options } = darwinProbe({ swapStdout: 'total = 0.00M  used = 0.00M  free = 0.00M' })
  const result = readResourcePressure(options)
  assert.deepEqual(result.hardEvidenceMissing, undefined, 'a parseable zero total is an answer')
  assert.deepEqual(result.metrics.hardEvidenceNotApplicable, ['swap'])
  assert.equal(result.pressured, false)
  assert.equal(result.starved, true, 'the waiver channel must be open on a swapless Mac')
})

test('soft breach plus unreadable swap refuses the waiver', () => {
  // The side of the split that must keep blocking: the probe answered with noise, so the
  // memory/swap floor this machine is relying on is unknown while load says it is busy.
  const { options } = darwinProbe({ swapStdout: 'total = garbage' })
  const result = readResourcePressure(options)
  assert.equal(result.pressured, true)
  assert.equal(result.reason, 'hard-evidence-missing')
  assert.deepEqual(result.hardEvidenceMissing, ['swap'])
})

test('darwin distinguishes a swapless machine from an unreadable swap probe', () => {
  // The discriminator the brief demands: what differs is the *reason for the absence*, not
  // whether a memory reading happens to exist. Swapping the two answers must redden this.
  const noSwap = readResourcePressure(darwinProbe({ swapStdout: 'total = 0.00M  used = 0.00M  free = 0.00M' }).options)
  const unreadable = readResourcePressure(darwinProbe({ swapStdout: 'command not found' }).options)
  assert.deepEqual(noSwap.hardEvidenceMissing, undefined)
  assert.deepEqual(unreadable.hardEvidenceMissing, ['swap'])
  assert.equal(noSwap.pressured, false, 'no swap configured: nothing is breached')
  assert.equal(unreadable.pressured, true, 'a swap floor we cannot read: no waiver')
  assert.notEqual(noSwap.detail, unreadable.detail, 'the two absences must never print the same line')
  assert.match(unreadable.detail, /hard evidence unreadable: swap/)
})

test('parseSwapUsage answers a zero swap total instead of staying silent', () => {
  assert.deepEqual(parseSwapUsage('total = 0.00M  used = 0.00M  free = 0.00M'), {
    totalMib: 0,
    usedMib: 0,
    usedPercent: 0,
    noSwap: true
  })
  // Unparseable output is still no answer at all, which is what makes the two distinguishable.
  assert.equal(parseSwapUsage('nonsense'), undefined)
  assert.equal(parseSwapUsage('total = garbage'), undefined)
})

test('a Windows host whose memory probe is dead is reported, not just waved through', () => {
  // Round 6 requirement 3. Windows never produces a soft breach, so after the R4-2 split the
  // `hard-signals-unreadable` reason can never fire there: a `totalmem()` that answers 0 means the
  // floor is off on that machine and nothing would ever say so. The visibility has to come through
  // the result itself, on a run that is allowed to proceed.
  const result = readResourcePressure({
    platform: 'win32',
    env: {},
    freemem: () => 0,
    totalmem: () => 0,
    loadAverage: () => [0, 0, 0],
    cpuCount: 8,
    nowMs: testNowMs,
    lastCollectionMs: testNowMs - hourMs
  })
  assert.equal(result.pressured, false, 'nothing was breached; blindness is not pressure')
  assert.deepEqual(result.hardEvidenceMissing, ['memory'], 'and the blind signal is named on the result')
})

// ---------------------------------------------------------------------------
// Round 10 P3-C. SKILL.md tells users that a refused waiver names the signal that could not be read.
// The coordinator branch that refuses a waiver because its budget could not be written is written
// *after* the probe granted `starved`, and a waiver is only ever granted on verified hard evidence -
// so the invariant "starved implies nothing unreadable" is what makes that promise true by
// construction rather than by an argument about which branch is reachable.
// ---------------------------------------------------------------------------

test('a granted waiver never coexists with unreadable hard evidence', () => {
  const granted = [
    // darwin: memory and swap both answer, load breached, stale
    () => darwinProbe({ swapStdout: 'total = 12288.00M  used = 3000.00M  free = 9288.00M' }).options,
    // linux: meminfo and PSI answer
    () => ({
      platform: 'linux',
      env: {},
      readFile: (path) => {
        if (path === '/proc/meminfo')
          return 'MemTotal: 1000000 kB\nMemAvailable: 900000 kB\nSwapTotal: 800000 kB\nSwapFree: 700000 kB\n'
        if (path === '/proc/pressure/io') return 'some avg10=1.00 avg60=1.00 avg300=1.00 total=0\n'
        return ''
      },
      loadAverage: () => [151, 148, 120],
      cpuCount: 16,
      nowMs: testNowMs,
      lastCollectionMs: testNowMs - 49 * hourMs
    }),
    // swapless mac: not applicable is not unreadable
    () => darwinProbe({ swapStdout: 'total = 0.00M  used = 0.00M  free = 0.00M' }).options
  ]

  for (const [index, build] of granted.entries()) {
    const result = readResourcePressure(build())
    assert.equal(result.starved, true, `fixture ${index} must be a granted waiver for this to mean anything`)
    assert.equal(result.hardEvidenceMissing, undefined, `fixture ${index}: a waiver was granted on unverified evidence`)
  }

  // The complementary direction: same machine, swap unreadable, still stale - no waiver, and the
  // refusal names the signal. Removing the missing-evidence guard from the waiver decision reddens
  // this line, which is the point of keeping both halves in one test.
  const refused = readResourcePressure(darwinProbe({ swapStdout: null }).options)
  assert.equal(refused.starved, undefined, 'an unreadable floor must not buy the waiver')
  assert.deepEqual(refused.hardEvidenceMissing, ['swap'])
})
