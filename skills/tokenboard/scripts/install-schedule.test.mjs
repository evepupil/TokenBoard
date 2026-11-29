import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildWindowsStaleTaskCleanupArgs, installSchedule } from './install-schedule.mjs'

test('installs macOS LaunchAgent through an isolated launchctl harness', () => {
  const harness = createHarness('darwin')
  try {
    const result = installSchedule({
      ...harness.options,
      argv: ['--schedule-times', '08:15,21:45']
    })

    const plistPath = join(harness.homeDir, 'Library', 'LaunchAgents', 'com.tokenboard.daily-sync.plist')
    assert.equal(result.plistPath, plistPath)
    assert.equal(existsSync(plistPath), true)
    const plist = readFileSync(plistPath, 'utf8')
    assert.match(plist, /<integer>8<\/integer>/)
    assert.match(plist, /<integer>15<\/integer>/)
    assert.match(plist, /<integer>21<\/integer>/)
    assert.match(plist, /<integer>45<\/integer>/)
    assert.deepEqual(harness.calls.map(commandLine), [
      'launchctl --version',
      `launchctl bootout gui/501 ${plistPath}`,
      `launchctl bootstrap gui/501 ${plistPath}`,
      'launchctl enable gui/501/com.tokenboard.daily-sync'
    ])
  } finally {
    harness.cleanup()
  }
})

test('installed schedules preserve a custom TokenBoard config directory', () => {
  const harness = createHarness('darwin')
  try {
    installSchedule({
      ...harness.options,
      argv: ['--schedule-times', '08:15']
    })

    const plistPath = join(harness.homeDir, 'Library', 'LaunchAgents', 'com.tokenboard.daily-sync.plist')
    const plist = readFileSync(plistPath, 'utf8')

    assert.match(
      plist,
      new RegExp(`<key>TOKENBOARD_CONFIG_DIR<\\/key>\\s+<string>${escapeRegExp(harness.options.configDir)}<\\/string>`)
    )
  } finally {
    harness.cleanup()
  }
})

test('installs Linux user systemd timer through an isolated systemd harness', () => {
  const harness = createHarness('linux')
  try {
    installSchedule({
      ...harness.options,
      argv: ['--schedule-times', '08:15,21:45']
    })

    const unitDir = join(harness.homeDir, '.config', 'systemd', 'user')
    const service = readFileSync(join(unitDir, 'tokenboard-daily-sync.service'), 'utf8')
    const timer = readFileSync(join(unitDir, 'tokenboard-daily-sync.timer'), 'utf8')
    assert.match(service, /Environment="TOKENBOARD_PACKAGE_MANAGER=pnpm"/)
    assert.match(timer, /OnCalendar=08:15/)
    assert.match(timer, /OnCalendar=21:45/)
    assert.doesNotMatch(timer, /OnCalendar=09:00/)
    assert.deepEqual(harness.calls.map(commandLine), [
      'systemctl --user is-system-running',
      'systemctl --user daemon-reload',
      'systemctl --user enable --now tokenboard-daily-sync.timer',
      'loginctl --version',
      'loginctl enable-linger tokenboard-test'
    ])
  } finally {
    harness.cleanup()
  }
})

test('Linux install fails with a diagnostic message when the user systemd bus is not running', () => {
  const harness = createHarness('linux')
  try {
    harness.options.spawn = (command, args) => {
      harness.calls.push({ command, args })
      if (args.join(' ') === '--user is-system-running') return { status: 1 }
      return { status: 0 }
    }
    assert.throws(
      () => installSchedule({ ...harness.options, argv: ['--schedule-times', '08:15'] }),
      /not booted with systemd|user systemd bus/i
    )
    // The install must stop before writing units or touching the timer.
    assert.ok(!harness.calls.some((call) => call.args.includes('daemon-reload')))
  } finally {
    harness.cleanup()
  }
})

test('a failed enable-linger logs a warning instead of failing the install', () => {
  const harness = createHarness('linux')
  const logs = []
  try {
    harness.options.log = (line) => logs.push(line)
    harness.options.spawn = (command, args) => {
      harness.calls.push({ command, args })
      if (args[0] === 'enable-linger') return { status: 1, stderr: 'not authorized' }
      return { status: 0 }
    }

    installSchedule({ ...harness.options, argv: ['--schedule-times', '08:15'] })

    assert.equal(harness.calls[harness.calls.length - 1].args[0], 'enable-linger')
    assert.ok(
      logs.some((line) => /linger/i.test(line) && /without linger|logged in/i.test(line)),
      `expected a linger warning, got: ${logs.join(' | ')}`
    )
  } finally {
    harness.cleanup()
  }
})

test('installs Linux timer when USER is not exported', () => {
  const harness = createHarness('linux')
  try {
    delete harness.options.env.USER
    harness.options.env.LOGNAME = 'tokenboard-logname'

    installSchedule({
      ...harness.options,
      argv: ['--schedule-times', '08:15']
    })

    assert.deepEqual(harness.calls.map(commandLine), [
      'systemctl --user is-system-running',
      'systemctl --user daemon-reload',
      'systemctl --user enable --now tokenboard-daily-sync.timer',
      'loginctl --version',
      'loginctl enable-linger tokenboard-logname'
    ])
  } finally {
    harness.cleanup()
  }
})

test('creates Windows scheduled tasks through an isolated schtasks harness', () => {
  const harness = createHarness('win32')
  try {
    installSchedule({
      ...harness.options,
      argv: ['--schedule-times', '08:15,21:45']
    })

    const calls = harness.calls.map(commandLine)
    assert.equal(calls[0], 'schtasks.exe --version')
    assert.match(
      calls[1],
      /schtasks\.exe \/Create \/F \/SC DAILY \/TN TokenBoardDailySync0815 \/TR ".+tokenboard-daily-sync\.cmd" \/ST 08:15/
    )
    assert.ok(calls[1].length < 261)
    // Each created task gets the StartWhenAvailable patch so runs missed while asleep
    // still fire at the next wake, matching launchd and systemd Persistent=true.
    assert.match(calls[2], /Set-ScheduledTask -TaskName 'TokenBoardDailySync0815'/)
    assert.match(calls[2], /StartWhenAvailable/)
    assert.match(calls[3], /schtasks\.exe \/Create .*TokenBoardDailySync2145/)
    assert.match(calls[4], /Set-ScheduledTask -TaskName 'TokenBoardDailySync2145'/)
    assert.equal(
      calls[5],
      "powershell.exe -NoProfile -ExecutionPolicy Bypass -Command $current = @('TokenBoardDailySync0815','TokenBoardDailySync2145'); Get-ScheduledTask -TaskPath '\\' | Where-Object { (($_.TaskName -like 'TokenBoardDailySync*') -or ($_.Actions | Where-Object { $_.Execute -like '*node*' -and $_.Arguments -like '*TokenBoard*skills*tokenboard*scripts*sync.mjs*' })) -and $current -notcontains $_.TaskName } | Unregister-ScheduledTask -Confirm:$false"
    )
    const wrapperPath = join(harness.options.configDir, 'tokenboard-daily-sync.cmd')
    const wrapper = readFileSync(wrapperPath, 'utf8')
    assert.match(wrapper, /TOKENBOARD_PACKAGE_MANAGER=pnpm/)
    assert.match(wrapper, /TOKENBOARD_SCHEDULED_SYNC=1/)
    assert.match(wrapper, /TOKENBOARD_LOG_DIR=/)
    assert.match(wrapper, /PATH=/)
    assert.match(wrapper, /"node-test" "sync-test\.mjs" --mode sync --scheduled/)
  } finally {
    harness.cleanup()
  }
})

test('builds Windows stale task cleanup for all TokenBoard task names outside the current schedule', () => {
  const args = buildWindowsStaleTaskCleanupArgs(['09:00', '12:00'])
  const command = args.at(-1)

  assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-ExecutionPolicy', 'Bypass'])
  assert.match(command, /\$current = @\('TokenBoardDailySync0900','TokenBoardDailySync1200'\)/)
  assert.match(command, /Get-ScheduledTask -TaskPath '\\'/)
  assert.match(command, /\$_.TaskName -like 'TokenBoardDailySync\*'/)
  assert.match(command, /\$_.Actions \| Where-Object/)
  assert.match(command, /\$_.Execute -like '\*node\*'/)
  assert.match(command, /\$_.Arguments -like '\*TokenBoard\*skills\*tokenboard\*scripts\*sync\.mjs\*'/)
  assert.match(command, /\$current -notcontains \$_.TaskName/)
  assert.match(command, /Unregister-ScheduledTask -Confirm:\$false/)
})

// status.mjs reports config.scheduleTimes as the installed schedule, so a
// re-install with different times has to record them: otherwise a manual
// `install-schedule.mjs --schedule-times` leaves status describing a schedule
// the machine does not actually run.
test('a re-install records the schedule times it installed', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    const harness = createHarness(platform)
    try {
      installSchedule({ ...harness.options, argv: ['--schedule-times', '08:15,21:45'] })
      assert.deepEqual(
        harness.mergedPatches.map((patch) => patch.scheduleTimes),
        [['08:15', '21:45']],
        `${platform} install did not persist its schedule times`
      )
    } finally {
      harness.cleanup()
    }
  }
})

// The scheduler must call the stable launcher, not this skill tree's sync.mjs:
// a tick during a skill-directory swap has to find an entry that outlives it.
test('without an explicit scriptPath the scheduler invokes the installed launcher', () => {
  // The generated schedules target darwin/linux, so the path is spelled in POSIX form even
  // when this suite runs on Windows; systemd escaping doubles backslashes, which is correct
  // for the unit but would make a host-native `join()` path never match the written file.
  const launcherPath = '/opt/tokenboard/bin/tokenboard-launcher.mjs'
  for (const platform of ['darwin', 'linux']) {
    const harness = createHarness(platform)
    try {
      const { scriptPath: _ignored, ...options } = harness.options
      installSchedule({
        ...options,
        argv: ['--schedule-times', '08:15', '--launcher-path', launcherPath]
      })
      const written =
        platform === 'darwin'
          ? readFileSync(join(harness.homeDir, 'Library', 'LaunchAgents', 'com.tokenboard.daily-sync.plist'), 'utf8')
          : readFileSync(join(harness.homeDir, '.config', 'systemd', 'user', 'tokenboard-daily-sync.service'), 'utf8')
      assert.ok(written.includes(launcherPath), `${platform} schedule did not call the launcher`)
      // The launcher resolves its first argument against the skill directory, so a
      // bare launcher call without `scripts/sync.mjs` would run nothing.
      const launcherIndex = written.indexOf(launcherPath)
      const entryIndex = written.indexOf('scripts/sync.mjs')
      assert.ok(
        launcherIndex >= 0 && entryIndex > launcherIndex,
        `${platform} schedule must pass the skill-relative entry after the launcher path`
      )
      assert.ok(written.includes('--mode'), `${platform} schedule lost the sync mode argument`)
    } finally {
      harness.cleanup()
    }
  }
})

function createHarness(platform) {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-schedule-test-'))
  const homeDir = join(root, 'home')
  const configDir = join(root, 'config')
  const calls = []
  const mergedPatches = []
  return {
    homeDir,
    calls,
    mergedPatches,
    options: {
      platform,
      homeDir,
      configDir,
      nodePath: 'node-test',
      scriptPath: 'sync-test.mjs',
      getUid: () => 501,
      env: {
        PATH: '/usr/bin:/bin',
        USER: 'tokenboard-test'
      },
      readConfig: () => ({ packageManager: 'pnpm' }),
      mergeConfig: (patch) => {
        mergedPatches.push(patch)
      },
      log: () => {},
      spawn: (command, args) => {
        calls.push({ command, args })
        return { status: 0 }
      }
    },
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

function commandLine(call) {
  return [call.command, ...call.args].join(' ')
}

function escapeRegExp(value) {
  return String(value).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
}
