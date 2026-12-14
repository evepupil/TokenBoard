import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { findRecoverySources, launcherConfigDir, launcherSkillDir, runLauncherCli } from './launcher-runtime.mjs'
import {
  ensureLauncher,
  launcherFileName,
  launcherScriptPath,
  migrateScriptArgs,
  launcherRelativeScript
} from './launcher.mjs'

// The launcher runs from <configDir>/bin and must recover a half-swapped skill
// directory without ever depending on that directory being readable. Fixtures
// use a real temp configDir (so the vendored lock file lands for real) and
// inject spawn, while pointing TOKENBOARD_SKILL_DIR at a path under it.

function statOrNull(p) {
  try {
    return statSync(p)
  } catch {
    return null
  }
}
function readDirSafe(p) {
  try {
    return readdirSync(p)
  } catch {
    return []
  }
}

function makeRuntime({ alive = true } = {}) {
  const spawns = []
  const renames = []
  const errors = []
  const runtime = {
    platform: process.platform,
    now: () => Date.now(),
    pid: 4242,
    isProcessAlive: () => alive,
    sleep: () => [],
    fs: {
      exists: (p) => existsSync(p),
      stat: (p) => statOrNull(p),
      readDir: (p) => readDirSafe(p),
      readFile: (p) => readFileSync(p, 'utf8'),
      writeFile: (p, data, options) => writeFileSync(p, data, options),
      mkdir: (p, options) => mkdirSync(p, options),
      rename: (from, to) => {
        renames.push([from, to])
        renameSync(from, to)
      },
      link: (from, to) => linkSync(from, to),
      unlink: (p) => rmSync(p, { force: true }),
      rm: (p) => rmSync(p, { recursive: true, force: true })
    },
    spawn: (command, args, options) => {
      spawns.push({ command, args, options })
      return { status: 0, signal: null }
    },
    onError: (line) => errors.push(line)
  }
  return { runtime, spawns, renames, errors }
}

// The swap lock's take-over and release also route through fs.rename; these
// assertions are about directory moves only.
function dirRenames(renames) {
  return renames.filter(([from]) => !String(from).includes('skill-swap.lock'))
}

function newSetup(t) {
  const configDir = mkdtempSync(join(tmpdir(), 'launcher-'))
  t.after(() => rmSync(configDir, { recursive: true, force: true }))
  const skillDir = join(configDir, 'TokenBoard', 'skills', 'tokenboard')
  mkdirSync(join(configDir, 'TokenBoard', 'skills'), { recursive: true })
  return { configDir, skillDir }
}

function writeCompleteSkill(skillDir) {
  mkdirSync(join(skillDir, 'scripts'), { recursive: true })
  writeFileSync(join(skillDir, 'scripts', 'sync.mjs'), '// sync\n')
  writeFileSync(join(skillDir, '.tokenboard-skill-complete'), 'v1')
}

function makeCompleteBackup(skillDir, suffix, mtimeMs) {
  const dir = `${skillDir}.tokenboard-upgrade-backup-${suffix}`
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'scripts', 'sync.mjs'), '// old but complete\n')
  writeFileSync(join(dir, '.tokenboard-skill-complete'), 'backup')
  if (mtimeMs !== undefined) {
    // utimesSync takes seconds, not the milliseconds statSync reports.
    const seconds = mtimeMs / 1000
    utimesSync(dir, seconds, seconds)
  }
  return dir
}

const syncArgs = ['scripts/sync.mjs', '--mode', 'sync', '--scheduled']

// The upgrade side resolves STATE_DIR/CONFIG_DIR through resolveStateDir (trim
// plus clean); the launcher must land on the same directories, or a padded
// value would make the two take different skill-swap locks for one tree.
test('launcher config dir resolution trims whitespace like resolveStateDir', () => {
  assert.equal(
    launcherConfigDir({ TOKENBOARD_STATE_DIR: '  /tmp/state  ', TOKENBOARD_CONFIG_DIR: '/tmp/config' }),
    '/tmp/state'
  )
  assert.equal(
    launcherConfigDir({ TOKENBOARD_STATE_DIR: '   ', TOKENBOARD_CONFIG_DIR: ' /tmp/config ' }),
    '/tmp/config'
  )
  assert.equal(launcherConfigDir({}), join(homedir(), '.tokenboard'))
})

// A migrated scheduled entry runs `<configDir>/bin/tokenboard-launcher.mjs`,
// which carries no TOKENBOARD_SKILL_DIR. sync resolves the checkout from the
// recorded config.collectorDir first, so the launcher has to read the same
// record; without it, an install whose collector lives anywhere but
// <configDir>/TokenBoard exits 75 on every scheduled tick.
test('the launcher honors the recorded collectorDir', (t) => {
  const { configDir } = newSetup(t)
  const collector = join(configDir, 'custom', 'TokenBoard')
  const skillDir = join(collector, 'skills', 'tokenboard')
  writeCompleteSkill(skillDir)
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ collectorDir: collector }))
  const { runtime, spawns } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_CONFIG_DIR: configDir },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].args[0], join(skillDir, 'scripts', 'sync.mjs'))
  assert.equal(spawns[0].options.env.TOKENBOARD_SKILL_DIR, skillDir)
})

test('the launcher falls back to TOKENBOARD_COLLECTOR_DIR', (t) => {
  // The environment override is the other supported way to move the checkout.
  // The launcher runs without TOKENBOARD_SKILL_DIR, so this branch is what
  // keeps that install's scheduled tick on the right tree.
  const { configDir } = newSetup(t)
  const collector = join(configDir, 'env-collector')
  const skillDir = join(collector, 'skills', 'tokenboard')
  writeCompleteSkill(skillDir)
  const { runtime, spawns } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_CONFIG_DIR: configDir, TOKENBOARD_COLLECTOR_DIR: collector },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].args[0], join(skillDir, 'scripts', 'sync.mjs'))
  assert.equal(spawns[0].options.env.TOKENBOARD_SKILL_DIR, skillDir)
})

test('the launcher reads collectorDir through the active server profile', (t) => {
  // sync reads the normalized config, where collectorDir may live in the
  // active server profile. A hand-edited config that omits the root copy must
  // resolve the same way or the scheduled tick looks in the default layout.
  const { configDir } = newSetup(t)
  const collector = join(configDir, 'profile-collector')
  const skillDir = join(collector, 'skills', 'tokenboard')
  writeCompleteSkill(skillDir)
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({
      activeServer: 'https://tokenboard.example.com',
      servers: { 'https://tokenboard.example.com': { collectorDir: collector } }
    })
  )
  const { runtime, spawns } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_CONFIG_DIR: configDir },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].args[0], join(skillDir, 'scripts', 'sync.mjs'))
  assert.equal(spawns[0].options.env.TOKENBOARD_SKILL_DIR, skillDir)
})

test('the launcher prefers the active server profile over a root collectorDir', (t) => {
  // normalizeActiveServerConfig drops profile-scoped root keys once an active
  // profile exists, so sync ignores a root collectorDir in that shape. The
  // launcher has to prefer the profile too, or the two run against different
  // trees and the launched sync cannot find the skill it was told to run.
  const { configDir } = newSetup(t)
  const profileCollector = join(configDir, 'profile-collector')
  const skillDir = join(profileCollector, 'skills', 'tokenboard')
  writeCompleteSkill(skillDir)
  writeCompleteSkill(join(configDir, 'root-collector', 'skills', 'tokenboard'))
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({
      collectorDir: join(configDir, 'root-collector'),
      activeServer: 'https://tokenboard.example.com',
      servers: { 'https://tokenboard.example.com': { collectorDir: profileCollector } }
    })
  )
  const { runtime, spawns } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_CONFIG_DIR: configDir },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].args[0], join(skillDir, 'scripts', 'sync.mjs'))
  assert.equal(spawns[0].options.env.TOKENBOARD_SKILL_DIR, skillDir)
})

test('the launcher ignores a root collectorDir when the active profile omits it', (t) => {
  // The normalized config answers undefined in this shape, so the launcher
  // falls through to the environment override and then the default layout.
  const { configDir } = newSetup(t)
  const skillDir = join(configDir, 'env-collector', 'skills', 'tokenboard')
  writeCompleteSkill(skillDir)
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({
      collectorDir: join(configDir, 'root-collector'),
      activeServer: 'https://tokenboard.example.com',
      servers: { 'https://tokenboard.example.com': {} }
    })
  )
  const { runtime, spawns } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: {
      TOKENBOARD_STATE_DIR: configDir,
      TOKENBOARD_CONFIG_DIR: configDir,
      TOKENBOARD_COLLECTOR_DIR: join(configDir, 'env-collector')
    },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].args[0], join(skillDir, 'scripts', 'sync.mjs'))
})

test('the launcher reads config.json from the config dir in a split install', (t) => {
  // A split install keeps state in TOKENBOARD_STATE_DIR and config.json in
  // TOKENBOARD_CONFIG_DIR. The recorded checkout lives in the config file, so
  // the launcher must read it from there even though its layout root is the
  // state directory.
  const { configDir: stateDir } = newSetup(t)
  const configDir = mkdtempSync(join(tmpdir(), 'launcher-config-'))
  t.after(() => rmSync(configDir, { recursive: true, force: true }))
  const collector = join(stateDir, 'split-collector')
  const skillDir = join(collector, 'skills', 'tokenboard')
  writeCompleteSkill(skillDir)
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ collectorDir: collector }))
  const { runtime, spawns } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: stateDir, TOKENBOARD_CONFIG_DIR: configDir },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].args[0], join(skillDir, 'scripts', 'sync.mjs'))
})

test('the launcher reads config.json from the config dir when only STATE_DIR is set', (t) => {
  // A STATE_DIR-only install keeps config.json at the default config dir,
  // which sync and the Go pull guard resolve as CONFIG_DIR or ~/.tokenboard.
  // Falling back to the state directory would miss the recorded checkout.
  const stateDir = mkdtempSync(join(tmpdir(), 'launcher-state-'))
  const homeDir = mkdtempSync(join(tmpdir(), 'launcher-home-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  t.after(() => rmSync(homeDir, { recursive: true, force: true }))
  const collector = join(stateDir, 'state-collector')
  const skillDir = join(collector, 'skills', 'tokenboard')
  writeCompleteSkill(skillDir)
  const configDir = join(homeDir, '.tokenboard')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ collectorDir: collector }))

  assert.equal(launcherSkillDir({ TOKENBOARD_STATE_DIR: stateDir }, stateDir, homeDir), skillDir)
})

test('the launcher uses the default layout without any override', (t) => {
  const { configDir, skillDir } = newSetup(t)
  writeCompleteSkill(skillDir)
  const { runtime, spawns } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_CONFIG_DIR: configDir },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].args[0], join(skillDir, 'scripts', 'sync.mjs'))
})

test('a healthy skill directory spawns the requested script and inherits its exit code', (t) => {
  const { configDir, skillDir } = newSetup(t)
  writeCompleteSkill(skillDir)
  const { runtime, spawns, renames } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].args[0], join(skillDir, 'scripts', 'sync.mjs'))
  assert.deepEqual(spawns[0].args.slice(1), ['--mode', 'sync', '--scheduled'])
  assert.equal(spawns[0].options.stdio, 'inherit')
  // The child scripts re-derive the config dir themselves; the launcher pins the
  // resolved value so a migrated entry cannot fork a second state directory.
  assert.equal(spawns[0].options.env.TOKENBOARD_STATE_DIR, configDir)
  assert.equal(spawns[0].options.env.TOKENBOARD_SKILL_DIR, skillDir)
  assert.deepEqual(dirRenames(renames), [], 'a healthy install is never touched')
})

test('the child exit code is returned untouched', (t) => {
  const { configDir, skillDir } = newSetup(t)
  writeCompleteSkill(skillDir)
  const { runtime } = makeRuntime()
  runtime.spawn = () => ({ status: 75, signal: null })
  const code = runLauncherCli({
    argv: ['scripts/notify.mjs', '--source', 'codex'],
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 75)
})

// The field incident: the first rename landed (skillDir→backup) and the second
// never ran, so skillDir is gone while the newest backup holds a full tree.
test('a missing skill directory is recovered from the newest backup', (t) => {
  const { configDir, skillDir } = newSetup(t)
  const older = makeCompleteBackup(skillDir, '100', Date.now() - 60_000)
  const newest = makeCompleteBackup(skillDir, '200', Date.now())
  const { runtime, spawns, renames } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 0, 'recovery should end in a normal spawn')
  assert.ok(existsSync(join(skillDir, 'scripts', 'sync.mjs')))
  const promoted = renames.map(([from, to]) => `${basename(from)}->${basename(to)}`)
  assert.ok(
    promoted.some((e) => e.includes('backup-200') && e.endsWith('->tokenboard')),
    `expected newest backup promoted, got ${JSON.stringify(promoted)}`
  )
  assert.ok(existsSync(older), 'the older backup is left in place, not consumed')
  assert.ok(!existsSync(newest), 'the promoted backup was renamed, not copied')
  assert.equal(spawns.length, 1)
})

// The Go client's skill sync writes the same interrupted-swap shape under its
// own name (`<skillDir>.tokenboard-skill-backup-<stamp>-<pid>`). The launcher
// is the only component that repairs a missing skill directory, so it has to
// treat that backup like its own — missing this name leaves a machine whose
// Go swap died between the two renames exiting 75 on every tick, forever.
test('a backup written by the Go skill sync is recovered too', (t) => {
  const { configDir, skillDir } = newSetup(t)
  const goBackup = `${skillDir}.tokenboard-skill-backup-20261207T031500Z-4242`
  mkdirSync(join(goBackup, 'scripts'), { recursive: true })
  writeFileSync(join(goBackup, 'scripts', 'sync.mjs'), '// go backup\n')
  const { runtime, spawns, renames } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 0, 'the Go backup should be promoted into place')
  assert.ok(existsSync(join(skillDir, 'scripts', 'sync.mjs')))
  const promoted = renames.map(([from, to]) => `${basename(from)}->${basename(to)}`)
  assert.ok(
    promoted.some((e) => e.startsWith('tokenboard.tokenboard-skill-backup-') && e.endsWith('->tokenboard')),
    `expected the Go backup promoted, got ${JSON.stringify(promoted)}`
  )
  assert.equal(spawns.length, 1)
})

test('a leftover staging without the completion marker is never promoted', (t) => {
  const { configDir, skillDir } = newSetup(t)
  // skillDir absent (the failed swap), staging left behind half-copied.
  const staging = `${skillDir}.tokenboard-upgrade-staging-999`
  mkdirSync(join(staging, 'scripts'), { recursive: true }) // no completion marker
  const { runtime, spawns, renames } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 75, 'an unmarked staging is not trustworthy, so nothing is recoverable')
  assert.ok(existsSync(staging), 'an unmarked staging directory must be left alone')
  assert.equal(spawns.length, 0)
  assert.deepEqual(dirRenames(renames), [])
})

test('a Go skill staging is never promoted, even with a completion marker present', (t) => {
  // The Go writer's staging name carries no completion convention; trusting it
  // — as a backup prefix or as a marker-gated staging — would risk promoting a
  // half-written tree. Only its backup name participates in recovery.
  const { configDir, skillDir } = newSetup(t)
  const staging = `${skillDir}.tokenboard-skill-new-123`
  mkdirSync(join(staging, 'scripts'), { recursive: true })
  writeFileSync(join(staging, 'scripts', 'sync.mjs'), '// half written\n')
  writeFileSync(join(staging, '.tokenboard-skill-complete'), 'ready')
  const { runtime, spawns, renames } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 75, 'a Go staging is not a recovery source')
  assert.ok(existsSync(staging), 'the Go staging directory must be left alone')
  assert.ok(!existsSync(skillDir))
  assert.equal(spawns.length, 0)
  assert.deepEqual(dirRenames(renames), [])
})

test('a skill tree that reappears while the launcher waits is left to its writer', (t) => {
  // A Go swap leaves the directory missing between its two renames. The
  // launcher observes it missing, waits a beat, and must re-observe before
  // recovering: by then the swap has landed and there is nothing to recover.
  // Its backup must stay untouched.
  const { configDir, skillDir } = newSetup(t)
  const goBackup = `${skillDir}.tokenboard-skill-backup-777`
  mkdirSync(join(goBackup, 'scripts'), { recursive: true })
  writeFileSync(join(goBackup, 'scripts', 'sync.mjs'), '// previous release\n')
  const { runtime, spawns, renames } = makeRuntime()
  runtime.sleep = () => {
    // The writer's second rename lands during the wait.
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    writeFileSync(join(skillDir, 'scripts', 'sync.mjs'), '// new release\n')
  }
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(spawns.length, 1, 'the healed tree is used as-is')
  assert.ok(existsSync(goBackup), 'the writer’s backup must not be consumed')
  assert.deepEqual(dirRenames(renames), [])
  assert.equal(readFileSync(join(skillDir, 'scripts', 'sync.mjs'), 'utf8'), '// new release\n')
})

test('a completed staging is promoted when no backup exists', (t) => {
  const { configDir, skillDir } = newSetup(t)
  const staging = `${skillDir}.tokenboard-upgrade-staging-7`
  mkdirSync(join(staging, 'scripts'), { recursive: true })
  writeFileSync(join(staging, 'scripts', 'sync.mjs'), '// new\n')
  writeFileSync(join(staging, '.tokenboard-skill-complete'), 'ready')
  const { runtime, spawns } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 0)
  assert.ok(existsSync(join(skillDir, 'scripts', 'sync.mjs')))
  assert.ok(!existsSync(staging), 'the promoted staging is consumed by the rename')
  assert.equal(spawns.length, 1)
})

test('with neither backup nor staging the launcher reports a diagnosable error and exits transient', (t) => {
  const { configDir, skillDir } = newSetup(t)
  const { runtime, spawns, errors } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 75)
  assert.equal(spawns.length, 0)
  assert.ok(errors.some((l) => l.includes('no upgrade backup or staging')))
  assert.ok(errors.some((l) => l.includes(skillDir)))
})

test('a busy swap lock makes the launcher back off transiently without touching directories', (t) => {
  const { configDir, skillDir } = newSetup(t)
  const backup = makeCompleteBackup(skillDir, '1')
  // A live foreign holder owns the lock.
  writeFileSync(
    join(configDir, 'skill-swap.lock'),
    JSON.stringify({ pid: 999999, token: 'holder', startedAt: new Date().toISOString() })
  )
  const { runtime, spawns, renames } = makeRuntime({ alive: true })
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 75)
  assert.ok(existsSync(backup), 'a contended swap must not be half-recovered')
  assert.ok(!existsSync(skillDir))
  assert.equal(spawns.length, 0)
  assert.deepEqual(dirRenames(renames), [])
})

test('recovery re-checks health inside the lock and skips work a competitor finished', (t) => {
  const { configDir, skillDir } = newSetup(t)
  makeCompleteBackup(skillDir, '1')
  const { runtime, spawns, renames } = makeRuntime()
  // When this process creates the lock file, a competitor has already restored
  // the skill directory — the in-lock re-check must notice and stand down.
  const realWriteFile = runtime.fs.writeFile
  runtime.fs.writeFile = (p, data, options) => {
    if (p.endsWith('skill-swap.lock')) writeCompleteSkill(skillDir)
    return realWriteFile(p, data, options)
  }
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(spawns.length, 1)
  assert.deepEqual(dirRenames(renames), [], 'the in-lock re-check must prevent a second recovery rename')
})

test('the swap lock is held during recovery and released before the spawn', (t) => {
  const { configDir, skillDir } = newSetup(t)
  makeCompleteBackup(skillDir, '1')
  const { runtime } = makeRuntime()
  const lockPath = join(configDir, 'skill-swap.lock')
  const realSpawn = runtime.spawn
  let lockSeenDuringSpawn = null
  runtime.spawn = (command, args, options) => {
    lockSeenDuringSpawn = existsSync(lockPath)
    return realSpawn(command, args, options)
  }
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(lockSeenDuringSpawn, false, 'the swap lock must be released before spawning the child')
  assert.ok(!existsSync(lockPath), 'no lock left behind after a successful run')
})

test('a legacy install without the completion marker counts as healthy', (t) => {
  const { configDir, skillDir } = newSetup(t)
  mkdirSync(join(skillDir, 'scripts'), { recursive: true })
  writeFileSync(join(skillDir, 'scripts', 'sync.mjs'), '// legacy install, no marker\n')
  const { runtime, spawns, renames } = makeRuntime()
  const code = runLauncherCli({
    argv: syncArgs,
    env: { TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir },
    runtime
  })
  assert.equal(code, 0)
  assert.equal(spawns.length, 1)
  assert.deepEqual(dirRenames(renames), [], 'a legacy-but-present install must not be recovered')
})

test('ensureLauncher writes the launcher and a byte-identical vendored lock module', (t) => {
  const { configDir } = newSetup(t)
  const sourceDir = import.meta.dirname
  const result = ensureLauncher({ configDir, sourceDir, platform: process.platform })
  const launcherPath = join(configDir, 'bin', launcherFileName)
  assert.ok(existsSync(launcherPath))
  assert.equal(result.launcherPath, launcherPath)
  const vendoredLock = join(configDir, 'bin', 'skill-swap-lock.mjs')
  assert.ok(existsSync(vendoredLock))
  assert.equal(
    readFileSync(vendoredLock, 'utf8'),
    readFileSync(join(sourceDir, 'skill-swap-lock.mjs'), 'utf8'),
    'the vendored copy must be byte-identical so launcher and skill never drift'
  )
  const again = ensureLauncher({ configDir, sourceDir, platform: process.platform })
  assert.equal(again.launcherPath, result.launcherPath)
})

test('the installed bin entry recovers a backup using only the vendored module', (t) => {
  // End-to-end through the real launcher file: proves the bin/ entry resolves its
  // vendored lock import inside<configDir>/bin while <skillDir> is absent.
  const { configDir, skillDir } = newSetup(t)
  const { launcherPath } = ensureLauncher({ configDir, sourceDir: import.meta.dirname, platform: process.platform })
  makeCompleteBackup(skillDir, '5')
  const result = spawnSync(process.execPath, [launcherPath, 'scripts/sync.mjs'], {
    encoding: 'utf8',
    env: { ...process.env, TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir }
  })
  assert.ok(existsSync(join(skillDir, 'scripts')), 'the entry file must recover the backup before spawning')
  // The recovered sync.mjs is a comment-only fixture, so the pipeline is:
  // recover → release lock → spawn child → inherit its (zero) exit code.
  assert.equal(result.status, 0, `launcher entry failed: ${result.stderr}`)
  assert.ok(!existsSync(join(configDir, 'skill-swap.lock')), 'the entry must not leak the swap lock')
})

// --- migrateScriptArgs: command rewriting ----------------------------------

test("migrate rewrites this install's skill script, preserving position and quoting", () => {
  const skillDir = '/home/u/.tokenboard/TokenBoard/skills/tokenboard'
  const launcher = launcherScriptPath('/home/u/.tokenboard')
  // launchd / systemd / schtasks: [node, sync.mjs, --mode, sync, --scheduled]
  const plain = migrateScriptArgs({
    args: [process.execPath, `${skillDir}/scripts/sync.mjs`, '--scheduled'],
    skillDir,
    launcherPath: launcher
  })
  assert.equal(plain.changed, true)
  assert.deepEqual(plain.args, [process.execPath, launcher, '--scheduled'])
  // Windows .cmd form keeps its double-quoting.
  const quoted = migrateScriptArgs({
    args: ['"C:\\node.exe"', `"${skillDir}/scripts/sync.mjs"`, '--mode', 'sync'],
    skillDir,
    launcherPath: launcher
  })
  assert.equal(quoted.changed, true)
  assert.equal(quoted.args[1], `"${launcher}"`)
})

test("migrate leaves a user's unrelated hook command untouched", () => {
  const skillDir = '/home/u/.tokenboard/TokenBoard/skills/tokenboard'
  const launcher = launcherScriptPath('/home/u/.tokenboard')
  const custom = migrateScriptArgs({
    args: ['/usr/bin/env', 'node', '/home/u/my-hooks/notify.mjs', '--source', 'x'],
    skillDir,
    launcherPath: launcher
  })
  assert.equal(custom.changed, false)
  assert.deepEqual(custom.args, ['/usr/bin/env', 'node', '/home/u/my-hooks/notify.mjs', '--source', 'x'])
  // A sibling directory that merely shares a prefix is not this install.
  const sibling = migrateScriptArgs({ args: [`${skillDir}-old/scripts/sync.mjs`], skillDir, launcherPath: launcher })
  assert.equal(sibling.changed, false)
})

test('launcherRelativeScript produces the path the launcher expects', () => {
  const skillDir = '/home/u/.tokenboard/TokenBoard/skills/tokenboard'
  assert.equal(launcherRelativeScript(`${skillDir}/scripts/sync.mjs`, skillDir), 'scripts/sync.mjs')
  assert.equal(launcherRelativeScript(`"${skillDir}/scripts/notify.mjs"`, skillDir), 'scripts/notify.mjs')
})

// The exact upgrade window from the incident, on the real filesystem: the first
// rename landed (skillDir → backup) and the process died before the second, so
// skillDir is gone. A scheduled tick then runs the *installed* launcher entry
// and must recover, then actually execute the script it was asked to run.
test('an upgrade killed between its two renames is recovered by a scheduled tick', (t) => {
  const { configDir, skillDir } = newSetup(t)
  mkdirSync(join(skillDir, 'scripts'), { recursive: true })
  // A real, runnable sync stand-in so the assertion is about behavior, not a mock.
  writeFileSync(join(skillDir, 'scripts', 'sync.mjs'), 'process.stdout.write("SYNC_RAN")')
  writeFileSync(join(skillDir, '.tokenboard-skill-complete'), 'v1')
  const { launcherPath } = ensureLauncher({ configDir, sourceDir: import.meta.dirname, platform: process.platform })

  // First hop only: skillDir -> backup. The second hop never happens.
  const backup = `${skillDir}.tokenboard-upgrade-backup-${process.pid}`
  renameSync(skillDir, backup)
  assert.equal(existsSync(skillDir), false, 'the swap window: skillDir is gone')

  const result = spawnSync(process.execPath, [launcherPath, 'scripts/sync.mjs'], {
    encoding: 'utf8',
    env: { ...process.env, TOKENBOARD_STATE_DIR: configDir, TOKENBOARD_SKILL_DIR: skillDir }
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'SYNC_RAN', 'the launcher had to run the recovered script')
  assert.ok(existsSync(join(skillDir, 'scripts', 'sync.mjs')), 'skillDir restored from the backup')
  assert.equal(existsSync(backup), false, 'the backup was consumed by the rename')
  assert.equal(existsSync(join(configDir, 'skill-swap.lock')), false, 'no lock left behind')
})

// Windows answers directory listings with the on-disk casing, while the
// configured path may spell a component differently. The same directory then
// produces sibling names whose prefix no longer string-matches; recovery must
// still find them there, and must stay case-sensitive on POSIX where the two
// spellings are different directories.
test('win32 recovery finds backups despite cfg/disk path casing differences', () => {
  const names = [
    'TokenBoard.tokenboard-skill-backup-20261207T031500Z-42',
    'TokenBoard.tokenboard-upgrade-backup-1',
    'unrelated-directory'
  ]
  const fs = {
    readDir: () => names,
    stat: () => ({ isDirectory: () => true, mtimeMs: 1 }),
    exists: () => true
  }
  const win32 = findRecoverySources({ skillDir: '/state/tokenboard', fs, platform: 'win32' })
  assert.equal(win32.backups.length, 2, 'win32 must fold the casing difference')
  const linux = findRecoverySources({ skillDir: '/state/tokenboard', fs, platform: 'linux' })
  assert.equal(linux.backups.length, 0, 'POSIX keeps the case-sensitive match')
})
