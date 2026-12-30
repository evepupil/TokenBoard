import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'

// A hook run is an opportunistic sync: it costs one full scan of the user's history
// (measured at 4.6-7.6 GB resident on real machines) and the scheduled sync collects the
// same usage anyway. Starting that scan on a machine that is already out of memory or
// thrashing is how a two-minute sync turns into a 26-minute one that fails on the way out
// (2026-11-24: TLS handshake timeout after 26.4 minutes under 37.9 GB of compressed memory).
// This module answers one question — is the machine in a state where a scan should wait? — with
// cheap, read-only probes. "Unreadable" has two different consequences and they are not one claim:
// a probe that *throws* is fail-open and never stops a sync (the guard must not itself become a
// reason to collect nothing), while a probe that answers without a reading neither blocks an idle
// machine — blindness is not evidence of pressure — nor lets a soft breach buy the starvation waiver,
// since that waiver is precisely the decision to scan 4.6-7.6 GB trusting "the hard signals looked
// fine". The signals that did not answer ride out on the result, so the blindness is visible instead
// of permanently quiet; see the R4-2 split and ACCEPTED RESIDUAL below.
export const defaultMemoryFreeMinPercent = 10
export const defaultSwapUsedMaxPercent = 90
export const defaultIoAvg10Max = 60
// Load average counts runnable plus uninterruptible (disk wait) processes, so this is the
// one signal that covers CPU and I/O contention on macOS, where there is no PSI. Two per
// CPU is the point where a scan competes with the machine instead of sharing it.
export const defaultLoadPerCpuMax = 2

// The four signals split by *what they protect*, because they do not protect against the same
// accident. memory / swap / io are the 2026-11-24 shape: a scan that cannot get memory or disk
// stops being a two-minute job and becomes a 26-minute one that dies before the upload is
// acknowledged, and letting that happen again is worse than missing a collection. Load is a
// contention reading with no such cliff — a scan on a busy machine is slow but finishes — so it
// may be traded away, and `defaultStarvationStaleAfterMs` below is what it gets traded against.
export const hardPressureReasons = ['memory', 'swap', 'io']
export const softPressureReasons = ['load']

// The two lists above are the whole classification: a breach is soft only if its reason is named
// there. A reason added to the rules below without being listed reads as hard, which is the
// fail-closed direction — a new signal starts by blocking and has to be argued down to soft.
const severityByReason = new Map([
  ...hardPressureReasons.map((reason) => [reason, 'hard']),
  ...softPressureReasons.map((reason) => [reason, 'soft'])
])

// 48 hours with nothing collected. A machine that is permanently over the load threshold refuses
// every hook and never collects anything at all: on the reporting machine the run log sits pinned at
// its 1,024-entry cap (`defaultMaxRunLogs`), the entries inside it are 381 `resource-pressure`
// skips against 31 successes over ten days, and `last-success.json` has not moved since
// 2026-12-26 18:45. Two days is the point where "wait for a quieter moment" has demonstrably
// stopped meaning "wait".
//
// What arms this gate is `lastCollectionMs`, and it has to be the union of both writers. The
// resource-pressure gate exists only on the hook path (it is read at `coordinator.mjs`, which
// `notify.mjs` drives; the scheduled sync never passes through it), so a scheduled sync does not
// "keep the soft gate armed" by running — it arms it only by being *read* as evidence that the data
// was collected. Without that second witness this module would call a machine with a healthy nightly
// sync starved forever, and every hook event would then buy a lock wait plus a redundant scan.
export const defaultStarvationStaleAfterMs = 48 * 60 * 60_000

// Minimum spacing between two starvation waivers. This is its own instrument, not
// `TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS`: that knob is documented as switchable to 0, so pacing a
// waiver through it would make the bound vanish for any operator who turned the backoff off, and a
// waiver that merely lost a lock race would write a failure checkpoint that also holds back the next
// hook on a machine that has gone quiet — which is exactly what `coordinator.mjs` refuses to do for
// pure contention.
export const defaultStarvationAttemptGapMs = 30 * 60 * 1000

export function readResourcePressure({
  platform = process.platform,
  env = process.env,
  runCommand = defaultRunCommand,
  readFile = (path) => readFileSync(path, 'utf8'),
  loadAverage = () => os.loadavg(),
  cpuCount = os.cpus().length,
  freemem = () => os.freemem(),
  totalmem = () => os.totalmem(),
  nowMs = Date.now(),
  lastCollectionMs = undefined,
  staleAfterMs = undefined,
  waiverBudgetOpen = true
} = {}) {
  if (!isGuardEnabled(env)) {
    return { enabled: false, pressured: false, detail: 'resource guard disabled' }
  }
  const memoryFreeMin = readPercentEnv(env, 'TOKENBOARD_RESOURCE_MEMORY_FREE_MIN_PERCENT', defaultMemoryFreeMinPercent)
  const swapUsedMax = readPercentEnv(env, 'TOKENBOARD_RESOURCE_SWAP_USED_MAX_PERCENT', defaultSwapUsedMaxPercent)
  const ioAvg10Max = readPercentEnv(env, 'TOKENBOARD_RESOURCE_IO_AVG10_MAX', defaultIoAvg10Max)
  const loadPerCpuMax = readLoadPerCpuEnv(env)
  // Explicit wins: the coordinator resolves the window once and hands the same number to this
  // probe and to the scheduled-evidence reader, so raising the knob moves both halves together.
  // Without it here, a caller that passed `staleAfterMs` was being ignored silently.
  const staleWindowMs = Number.isFinite(staleAfterMs) && staleAfterMs > 0 ? staleAfterMs : readStaleAfterMsEnv(env)

  const metrics = { platform }
  try {
    if (platform === 'darwin') {
      collectDarwinMetrics(metrics, runCommand)
    } else if (platform === 'win32') {
      // Node reads GlobalMemoryStatusEx on Windows, so `freemem` is the available physical
      // memory there. It must not be used on macOS or Linux, where it reports free pages
      // rather than reclaimable memory and reads as near-zero on a healthy machine.
      collectWindowsMetrics(metrics, freemem, totalmem)
    } else {
      collectLinuxMetrics(metrics, readFile)
    }
    collectLoadMetrics(metrics, loadAverage, cpuCount)
  } catch (error) {
    // Fail open. A probe that cannot read the machine is not evidence of pressure, and the
    // scan has no other backstop if every hook run started refusing to run.
    return { enabled: true, pressured: false, error: errorMessage(error), metrics }
  }

  const breaches = []
  if (metrics.memoryFreePercent !== undefined && metrics.memoryFreePercent < memoryFreeMin) {
    breaches.push({
      reason: 'memory',
      text: `memory free ${formatPercent(metrics.memoryFreePercent)}% < ${memoryFreeMin}%`
    })
  }
  if (metrics.swapUsedPercent !== undefined && metrics.swapUsedPercent >= swapUsedMax) {
    breaches.push({
      reason: 'swap',
      text: `swap used ${formatPercent(metrics.swapUsedPercent)}% >= ${swapUsedMax}%`
    })
  }
  if (metrics.ioAvg10 !== undefined && metrics.ioAvg10 >= ioAvg10Max) {
    breaches.push({ reason: 'io', text: `io pressure ${formatPercent(metrics.ioAvg10)} >= ${ioAvg10Max}` })
  }
  if (metrics.loadPerCpu !== undefined && metrics.loadPerCpu > loadPerCpuMax) {
    breaches.push({
      reason: 'load',
      text: `load ${formatPercent(metrics.loadForVerdict)} (${formatPercent(metrics.loadPerCpu)}/cpu, ${
        metrics.loadBasis
      }) > ${loadPerCpuMax}/cpu`
    })
  }
  for (const breach of breaches) breach.severity = severityByReason.get(breach.reason) ?? 'hard'
  const hard = breaches.filter((breach) => breach.severity === 'hard')
  const soft = breaches.filter((breach) => breach.severity === 'soft')
  const softOnly = hard.length === 0
  const missingHard = metrics.hardEvidenceMissing ?? []

  // P1-1 + R4-2. This gate answers two different questions and must not answer them together.
  //
  //   "Should this round defer because the machine is under pressure?" — only a real breach says
  //   so. Nothing breached means collect, whether or not every probe could answer.
  //   "May a soft-only breach buy the starvation waiver?" — that one requires verified hard
  //   evidence, because the waiver is precisely the decision to scan 4.6-7.6 GB on the strength of
  //   "the hard signals looked fine".
  //
  // The round-5 version answered the first question with the second one's rule, so an unreadable
  // probe deferred even a fully idle machine: a swapless Mac (which answers `total = 0.00M` clearly)
  // was filed as "cannot tell" and lost every hook. On the unreadable axis this split restores the
  // behaviour this wave started from — the block-on-blindness gate never existed before round 5 —
  // so it is removing an addition, not accepting a new risk.
  //
  // ORDER IS THE CONTRACT: the no-breach return below must stay ahead of the missing-evidence
  // branch, and `an idle machine with unreadable hard evidence still collects` is the guard for
  // that position. Move them back around and an idle machine with a broken probe stops collecting
  // again, with nothing in the output to say why.
  //
  // ACCEPTED RESIDUAL, stated here because it will look like a bug: a host whose hard probes stay
  // broken *and* which really is busy still never collects from a hook, because the waiver is the
  // only route that fires while a soft breach is up. That is deliberate — an unverified floor is
  // not a licence to start a multi-GB scan — and the difference from the pre-wave failure is that
  // it is diagnosable rather than silent: `hard-signals-unreadable` counts in `skippedReasons`, and
  // `status.mjs` names the signals that are not answering. A machine whose floor is simply not
  // working is visible; a machine whose floor is merely unreadable-while-idle is not being blocked.
  //
  // A real hard breach still reports first, so an operator reads "swap at 90%" rather than
  // "something could not be read".
  if (breaches.length === 0) {
    return {
      enabled: true,
      pressured: false,
      ...(missingHard.length > 0 ? { hardEvidenceMissing: [...missingHard] } : {}),
      metrics
    }
  }

  if (hard.length === 0 && missingHard.length > 0) {
    const softText = soft.map((breach) => breach.text)
    return {
      enabled: true,
      pressured: true,
      severity: 'hard',
      reason: 'hard-evidence-missing',
      hardEvidenceMissing: [...missingHard],
      detail: `hard evidence unreadable: ${missingHard.join(', ')}${softText.length ? `; ${softText.join('; ')}` : ''}`,
      metrics
    }
  }

  // A starved run is one that has not collected anything for the whole staleness window, or one
  // with no usable record at all — never collected, a damaged checkpoint, or a checkpoint ahead of
  // this clock. All four mean the same thing to this decision: waiting has not been paying off.
  // `waiverBudgetOpen` is the coordinator's answer to "has the last waiver had its gap". A soft
  // breach with the budget closed blocks like any other, so one starved window buys a bounded number
  // of scans rather than one per hook event.
  const starved = softOnly && waiverBudgetOpen && isStarved({ lastCollectionMs, nowMs, staleAfterMs: staleWindowMs })
  const pressured = !starved

  return {
    enabled: true,
    pressured,
    severity: hard.length > 0 ? 'hard' : 'soft',
    // The readings stay on the result even when the gate lets the run through, so a caller that
    // wants to show *why* it almost did not has them; `reason` is only set on a real deferral so
    // no reader can mistake a waiver for a skip cause.
    detail: breaches.map((breach) => breach.text).join('; '),
    ...(softOnly ? { softOnly: true, staleAfterMs: staleWindowMs } : {}),
    ...(starved ? { starved: true } : {}),
    ...(pressured ? { reason: breaches[0].reason } : {}),
    // Surfaced even when a real breach decided the outcome, so a reader can tell "the swap floor
    // blocked this" from "the swap floor does not exist on this host".
    ...(missingHard.length > 0 ? { hardEvidenceMissing: [...missingHard] } : {}),
    metrics
  }
}

// Production wiring: notify.mjs's main block builds this probe and hands it to the coordinator, so
// every hook-triggered sync (including the trailing retries) is gated. The coordinator owns the
// state directory, so it supplies `lastCollectionMs` and `nowMs` per call; callers that pass nothing
// (a bare `createResourcePressureProbe()()` in a script or a test) get the no-record behaviour,
// which is starvation for a soft-only breach and unchanged behaviour for a hard one.
export function createResourcePressureProbe(options = {}) {
  return (context) => readResourcePressure({ ...options, ...definedOnly(context) })
}

function definedOnly(value) {
  if (!value || typeof value !== 'object') return {}
  const kept = {}
  for (const [key, entry] of Object.entries(value)) if (entry !== undefined) kept[key] = entry
  return kept
}

// A timestamp that cannot be trusted is treated as no timestamp: `last-success.json` is rewritten
// by the next collection, so this cannot strand the run the way refusing to start would.
function isStarved({ lastCollectionMs, nowMs, staleAfterMs }) {
  if (!Number.isFinite(lastCollectionMs) || !Number.isFinite(nowMs)) return true
  const ageMs = nowMs - lastCollectionMs
  if (ageMs < 0) return true
  return ageMs >= staleAfterMs
}

function isGuardEnabled(env) {
  const value = env?.TOKENBOARD_RESOURCE_GUARD
  if (value === undefined || value === '') return true
  if (value === 'off') return false
  if (value === 'on') return true
  throw new Error("TOKENBOARD_RESOURCE_GUARD must be 'on' or 'off'")
}

// Invalid thresholds throw rather than silently falling back, matching how the other hook
// env knobs are read: a typo should be visible in the run log, not quietly change behaviour.
function readPercentEnv(env, name, fallback) {
  const raw = env?.[name]
  if (raw === undefined || raw === '') return fallback
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error(`${name} must be an integer percentage between 1 and 99`)
  const value = Number(raw)
  if (value > 99) throw new Error(`${name} must be an integer percentage between 1 and 99`)
  return value
}

// Load per CPU is not a percentage, so it does not go through `readPercentEnv`: 0.5 and 1.5 are
// meaningful settings on a 2- or 4-core laptop, and a 16-core box may want a much larger number.
// Only the "unset" convention is shared. Zero is rejected because it would make every measurable
// load a breach — a stricter gate than the default, not an off switch, and `TOKENBOARD_RESOURCE_GUARD`
// already owns switching the probe off.
function readLoadPerCpuEnv(env) {
  return readPositiveNumberEnv(env, 'TOKENBOARD_RESOURCE_LOAD_PER_CPU_MAX', defaultLoadPerCpuMax)
}

// Single owner of "how long counts as starved", so a caller that has to age-match a collection
// against it reads the same value the gate will, instead of keeping a second copy of the rule.
export function resolveStarvationWindowMs(env = process.env) {
  return readStaleAfterMsEnv(env)
}

// Same single-owner argument as `resolveStarvationWindowMs`: whoever has to record or compare an
// attempt reads the same number the gate will.
export function resolveStarvationAttemptGapMs(env = process.env) {
  const raw = env?.TOKENBOARD_RESOURCE_WAIVER_GAP_MS
  if (raw === undefined || raw === '') return defaultStarvationAttemptGapMs
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error('TOKENBOARD_RESOURCE_WAIVER_GAP_MS must be a positive whole number of milliseconds')
  }
  return Number(raw)
}

function readStaleAfterMsEnv(env) {
  const raw = env?.TOKENBOARD_RESOURCE_STALE_AFTER_MS
  if (raw === undefined || raw === '') return defaultStarvationStaleAfterMs
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error('TOKENBOARD_RESOURCE_STALE_AFTER_MS must be a positive whole number of milliseconds')
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) {
    throw new Error('TOKENBOARD_RESOURCE_STALE_AFTER_MS must be a positive whole number of milliseconds')
  }
  return value
}

function readPositiveNumberEnv(env, name, fallback) {
  const raw = env?.[name]
  if (raw === undefined || raw === '') return fallback
  const value = typeof raw === 'string' ? Number(raw.trim()) : NaN
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`)
  return value
}

// macOS keeps system binaries in two places and neither is guaranteed across setups:
// `sysctl` lives in /usr/sbin (that is where it is on the reporting machine, and /usr/bin/sysctl
// does not exist there at all), while `memory_pressure` lives in /usr/bin. A single hard-coded path
// silently produced no reading — `spawnSync` reports ENOENT without throwing, so the field was
// simply never written and the swap floor never existed on macOS. Candidates are tried in order and
// the first one that answers wins.
const darwinMemoryPressurePaths = ['/usr/bin/memory_pressure', '/sbin/memory_pressure']
const darwinSysctlPaths = ['/usr/sbin/sysctl', '/usr/bin/sysctl', '/sbin/sysctl', 'sysctl']

// Runs each candidate until one yields usable output. Returns the parsed value plus the command
// that produced it, so callers can record which path won.
function runFirstUsable(runCommand, commands, args, parse) {
  let lastError
  for (const command of commands) {
    // A throwing probe is deliberately not absorbed: the caller's outer catch turns it into the
    // fail-open answer for that case ("a probe that cannot run never stops a sync"). What this loop
    // absorbs is only a probe that answered without producing a value, which is the other half of
    // the rule — it takes away the waiver, it does not stop an idle machine. See the R4-2 split.
    const result = runCommand(command, args)
    const parsed = parse(result?.stdout)
    if (parsed !== undefined) return { value: parsed, command }
    if (result?.error) lastError = result.error
  }
  return { value: undefined, error: lastError }
}

function collectDarwinMetrics(metrics, runCommand) {
  const memory = runFirstUsable(runCommand, darwinMemoryPressurePaths, [], parseMemoryPressureOutput)
  if (memory.value !== undefined) {
    metrics.memoryFreePercent = memory.value
    metrics.darwinMemoryCommand = memory.command
  } else {
    markMissing(metrics, 'memory')
  }

  const swap = runFirstUsable(runCommand, darwinSysctlPaths, ['-n', 'vm.swapusage'], parseSwapUsage)
  if (swap.value?.noSwap) {
    // A host with swap turned off has no swap floor to read, which is a fact about the machine.
    // `swapUsedPercent` stays unset on purpose: 0/0 is not a measurement of anything.
    metrics.swapTotalMib = 0
    metrics.darwinSwapCommand = swap.command
    markNotApplicable(metrics, 'swap')
  } else if (swap.value !== undefined) {
    metrics.swapUsedPercent = swap.value.usedPercent
    metrics.swapTotalMib = swap.value.totalMib
    metrics.darwinSwapCommand = swap.command
  } else {
    markMissing(metrics, 'swap')
  }
}

// "This platform should have produced a hard reading and did not." Distinct from a breach: no
// threshold was exceeded, we simply cannot tell. `markNotApplicable` is the other branch and must
// never block: a machine with no swap, or a kernel without PSI, has nothing to read.
function markMissing(metrics, signal) {
  const missing = metrics.hardEvidenceMissing ?? []
  if (!missing.includes(signal)) missing.push(signal)
  metrics.hardEvidenceMissing = missing
}

function markNotApplicable(metrics, signal) {
  const na = metrics.hardEvidenceNotApplicable ?? []
  if (!na.includes(signal)) na.push(signal)
  metrics.hardEvidenceNotApplicable = na
}

function collectLinuxMetrics(metrics, readFile) {
  const meminfo = parseMeminfo(readFile('/proc/meminfo'))
  if (meminfo.totalKb > 0) {
    metrics.memoryFreePercent = (meminfo.availableKb / meminfo.totalKb) * 100
  } else {
    markMissing(metrics, 'memory')
  }
  if (meminfo.swapTotalKb > 0) {
    metrics.swapUsedPercent = ((meminfo.swapTotalKb - meminfo.swapFreeKb) / meminfo.swapTotalKb) * 100
    metrics.swapTotalMib = meminfo.swapTotalKb / 1024
  } else {
    // No swap configured is a valid machine, not a failed probe.
    markNotApplicable(metrics, 'swap')
  }
  // PSI (kernel 4.20+, cgroup v2 hosts) is the only direct I/O contention signal here. An absent
  // file means the kernel does not offer it — not applicable. A file that is there but refuses to
  // read is a lost reading and counts against the waiver.
  let psiText
  let psiAbsent = false
  try {
    psiText = readFile('/proc/pressure/io')
  } catch (error) {
    if (error?.code === 'ENOENT') psiAbsent = true
    else markMissing(metrics, 'io')
  }
  if (!psiAbsent) {
    const parsed = parsePsiIo(psiText)
    if (parsed !== undefined) metrics.ioAvg10 = parsed
    else if (psiText === undefined) {
      // already recorded as missing above
    } else markMissing(metrics, 'io')
  } else {
    markNotApplicable(metrics, 'io')
  }
}

function collectWindowsMetrics(metrics, freemem, totalmem) {
  const total = totalmem()
  if (!(total > 0)) {
    markMissing(metrics, 'memory')
    return
  }
  metrics.memoryFreePercent = (freemem() / total) * 100
  // Windows has no load average (`os.loadavg()` is [0,0,0]) and no swap/PSI probe here. That is
  // deliberately NOT recorded as missing evidence: the platform simply has no soft signal to waive
  // on, and treating absent load as a lost hard reading would block every Windows run outright.
}

function collectLoadMetrics(metrics, loadAverage, cpuCount) {
  const load = loadAverage()
  // Windows reports [0, 0, 0] because it has no load average; a real zero-load machine is
  // possible too, so the signal is only recorded when it is actually measured.
  if (!Array.isArray(load) || !Number.isFinite(load[0]) || load[0] <= 0) return
  if (!Number.isSafeInteger(cpuCount) || cpuCount <= 0) return
  metrics.load1m = load[0]
  // The 5-minute average is what separates a build or an `npm install` spike from a machine that
  // is actually saturated, so the verdict uses the smaller of the two readings. A second field
  // that is absent, not finite or still zero has not accumulated yet (a box that just booted, a
  // container that reports only the first window): treating it as a real 0 would make every
  // min() zero and switch the load rule off invisibly, so it is dropped and load1m decides alone.
  const has5m = Number.isFinite(load[1]) && load[1] > 0
  if (has5m) metrics.load5m = load[1]
  const loadForVerdict = has5m ? Math.min(load[0], load[1]) : load[0]
  metrics.loadForVerdict = loadForVerdict
  metrics.loadBasis = has5m && load[1] <= load[0] ? '5m' : '1m'
  metrics.loadPerCpu = loadForVerdict / cpuCount
  metrics.cpuCount = cpuCount
}

export function parseMemoryPressureOutput(stdout) {
  const match = /System-wide memory free percentage:\s*([\d.]+)%/.exec(String(stdout ?? ''))
  return match ? Number(match[1]) : undefined
}

// `sysctl -n vm.swapusage` prints e.g.
// `total = 14336.00M  used = 13273.25M  free = 1062.75M  (encrypted)`.
export function parseSwapUsage(stdout) {
  const text = String(stdout ?? '')
  const total = /total\s*=\s*([\d.]+)([MG])/.exec(text)
  const used = /used\s*=\s*([\d.]+)([MG])/.exec(text)
  if (!total || !used) return undefined
  const totalMib = toMib(total[1], total[2])
  const usedMib = toMib(used[1], used[2])
  // `total = 0.00M` is the machine answering "this host has no swap". Returning `undefined` here
  // would make that answer indistinguishable from noise, and the collector files unknown answers as
  // missing evidence — which since G5-R5 refuses the waiver, and a swapless Mac that is otherwise
  // idle got deferred by every hook. Linux already separates the two through
  // `meminfo.swapTotalKb > 0`; darwin needs the same distinction at the parse layer.
  if (!(totalMib > 0)) return { totalMib: 0, usedMib, usedPercent: 0, noSwap: true }
  return { totalMib, usedMib, usedPercent: (usedMib / totalMib) * 100 }
}

export function parseMeminfo(text) {
  const value = (key) => {
    const match = new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(String(text ?? ''))
    return match ? Number(match[1]) : undefined
  }
  const totalKb = value('MemTotal') ?? 0
  // MemFree is not usable as "available": page cache counts toward it. MemAvailable is the
  // kernel's own estimate and is the only number that tracks memory pressure here.
  const availableKb = value('MemAvailable') ?? value('MemFree') ?? 0
  return {
    totalKb,
    availableKb,
    swapTotalKb: value('SwapTotal') ?? 0,
    swapFreeKb: value('SwapFree') ?? 0
  }
}

// `/proc/pressure/io`: `some avg10=12.34 avg60=... avg300=... total=...`. `some` is the share
// of wall time at least one task was stalled on I/O — the same shape as memory PSI.
export function parsePsiIo(text) {
  const match = /some avg10=([\d.]+)/.exec(String(text ?? ''))
  return match ? Number(match[1]) : undefined
}

function toMib(value, unit) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return unit === 'G' ? number * 1024 : number
}

function formatPercent(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function defaultRunCommand(command, args) {
  // Bound the probe: a wedged sysctl must not hold the hook worker, and this runs before a
  // scan that is itself up to 30 minutes long, so a few seconds are affordable here.
  return spawnSync(command, args, { encoding: 'utf8', timeout: 4_000, windowsHide: true })
}
