import assert from 'node:assert/strict'
import test from 'node:test'
import { hookStatus, installHooks, uninstallHooks } from './hooks.mjs'
import { readSources, readUninstallSources } from './hooks-utils.mjs'

test('all installs Codex and Claude Code hooks while Antigravity CLI stays explicit opt-in', () => {
  assert.deepEqual(readSources('all'), ['codex', 'claude-code'])
  assert.deepEqual(readSources('all,antigravity-cli'), ['codex', 'claude-code', 'antigravity-cli'])
  assert.deepEqual(readUninstallSources('all'), ['codex', 'claude-code', 'antigravity-cli'])
})

test('installs and restores Antigravity statusLine command without notify handler', () => {
  const paths = createPaths()
  const originalSettings = {
    statusLine: {
      enabled: false,
      command: 'node /custom/statusline.mjs',
      color: 'blue'
    },
    other: true
  }
  const fs = memoryFs({
    [paths.antigravitySettingsPath]: JSON.stringify(originalSettings)
  })

  const installed = installHooks({
    paths,
    fs,
    nodePath: '/usr/bin/node',
    flags: { source: 'antigravity-cli' }
  })

  assert.equal(installed.hooks[0].changed, true)
  assert.equal(fs.files.has(paths.notifyPath), false)
  const settings = JSON.parse(fs.files.get(paths.antigravitySettingsPath))
  assert.equal(settings.statusLine.enabled, true)
  assert.match(settings.statusLine.command, /antigravity-statusline\.mjs/)
  assert.match(settings.statusLine.command, /--state-dir/)
  assert.deepEqual(
    JSON.parse(fs.files.get(paths.antigravityOriginalStatuslinePath)).statusLine,
    originalSettings.statusLine
  )
  assert.equal(fs.modes.get(paths.antigravityOriginalStatuslinePath), 0o600)
  assert.equal(hookStatus({ paths, fs }).antigravityCli, 'installed')

  const removed = uninstallHooks({ paths, fs, flags: { source: 'antigravity-cli' } })

  assert.equal(removed.hooks[0].changed, true)
  assert.equal(removed.notifyRemoved, false)
  assert.deepEqual(JSON.parse(fs.files.get(paths.antigravitySettingsPath)), originalSettings)
  assert.equal(fs.files.has(paths.antigravityOriginalStatuslinePath), false)
})

test('re-enables a disabled TokenBoard Antigravity statusLine without replacing original backup', () => {
  const paths = createPaths()
  const installedCommand = `/usr/bin/env node ${paths.statuslineScriptPath} --state-dir ${paths.stateDir}`
  const originalBackup = {
    statusLine: {
      enabled: true,
      command: 'node /custom/statusline.mjs'
    }
  }
  const fs = memoryFs({
    [paths.antigravitySettingsPath]: JSON.stringify({
      statusLine: {
        enabled: false,
        command: installedCommand,
        color: 'blue'
      }
    }),
    [paths.antigravityOriginalStatuslinePath]: `${JSON.stringify(originalBackup)}\n`
  })

  assert.equal(hookStatus({ paths, fs }).antigravityCli, 'not-installed')

  const installed = installHooks({
    paths,
    fs,
    nodePath: '/usr/bin/node',
    flags: { source: 'antigravity-cli' }
  })

  const settings = JSON.parse(fs.files.get(paths.antigravitySettingsPath))
  assert.equal(installed.hooks[0].changed, true)
  assert.equal(installed.hooks[0].detail, 'Antigravity statusline enabled')
  assert.equal(settings.statusLine.enabled, true)
  assert.equal(settings.statusLine.command, installedCommand)
  assert.equal(settings.statusLine.color, 'blue')
  assert.deepEqual(JSON.parse(fs.files.get(paths.antigravityOriginalStatuslinePath)), originalBackup)
  assert.equal(hookStatus({ paths, fs }).antigravityCli, 'installed')
})

test('all uninstall restores an opted-in Antigravity statusLine', () => {
  const paths = createPaths()
  const originalSettings = {
    statusLine: {
      enabled: false,
      command: 'node /custom/statusline.mjs'
    }
  }
  const fs = memoryFs({
    [paths.antigravitySettingsPath]: JSON.stringify(originalSettings)
  })

  installHooks({ paths, fs, nodePath: '/usr/bin/node', flags: { source: 'antigravity-cli' } })
  assert.equal(hookStatus({ paths, fs }).antigravityCli, 'installed')

  const removed = uninstallHooks({ paths, fs, flags: { source: 'all' } })

  assert.equal(
    removed.hooks.some((hook) => hook.source === 'antigravity-cli' && hook.changed),
    true
  )
  assert.deepEqual(JSON.parse(fs.files.get(paths.antigravitySettingsPath)), originalSettings)
  assert.equal(fs.files.has(paths.antigravityOriginalStatuslinePath), false)
})

test('removes TokenBoard Antigravity statusLine when no original command existed', () => {
  const paths = createPaths()
  const fs = memoryFs({
    [paths.antigravitySettingsPath]: JSON.stringify({ other: true }),
    [paths.antigravityOriginalStatuslinePath]: JSON.stringify({ statusLine: { command: 'stale' } })
  })

  installHooks({ paths, fs, nodePath: '/usr/bin/node', flags: { source: 'antigravity-cli' } })
  assert.equal(fs.files.has(paths.antigravityOriginalStatuslinePath), false)

  uninstallHooks({ paths, fs, flags: { source: 'antigravity-cli' } })

  assert.deepEqual(JSON.parse(fs.files.get(paths.antigravitySettingsPath)), { other: true })
})

// Windows argv quoting: a run of backslashes before the closing quote is read
// as escape characters, so a state dir ending in `\` would swallow the quote
// and merge --original-command-file into the path. The writer must double the
// trailing run so the rendered command still parses into the intended argv.
test('quotes a Windows state dir that ends with a backslash without swallowing the quote', () => {
  const paths = {
    ...createPaths(),
    stateDir: 'C:\\Users\\example\\.tokenboard\\',
    statuslineScriptPath:
      'C:\\Users\\example\\.tokenboard\\TokenBoard\\skills\\tokenboard\\scripts\\antigravity-statusline.mjs',
    antigravitySettingsPath: 'C:\\Users\\example\\.gemini\\antigravity-cli\\settings.json',
    antigravityOriginalStatuslinePath: 'C:\\Users\\example\\.tokenboard\\antigravity_statusline_original.json'
  }
  const fs = memoryFs({
    [paths.antigravitySettingsPath]: JSON.stringify({ statusLine: { enabled: false } })
  })

  installHooks({
    paths,
    fs,
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
    flags: { source: 'antigravity-cli' }
  })

  const command = JSON.parse(fs.files.get(paths.antigravitySettingsPath)).statusLine.command
  // The state-dir argument must carry a doubled trailing backslash so its
  // closing quote survives CommandLineToArgvW parsing.
  assert.ok(
    command.includes(String.raw`\.tokenboard\\"`),
    `state dir should be quoted with a doubled trailing backslash: ${command}`
  )
  assert.ok(command.includes('--original-command-file'))
})

test('detects Windows Antigravity statusLine commands with backslash paths', () => {
  const paths = {
    ...createPaths(),
    stateDir: 'C:\\Users\\example\\.tokenboard',
    statuslineScriptPath:
      'C:\\Users\\example\\.tokenboard\\TokenBoard\\skills\\tokenboard\\scripts\\antigravity-statusline.mjs',
    antigravitySettingsPath: 'C:\\Users\\example\\.gemini\\antigravity-cli\\settings.json',
    antigravityOriginalStatuslinePath: 'C:\\Users\\example\\.tokenboard\\antigravity_statusline_original.json'
  }
  const fs = memoryFs({
    [paths.antigravitySettingsPath]: JSON.stringify({
      statusLine: {
        enabled: true,
        command: String.raw`"C:\Program Files\nodejs\node.exe" "C:\Users\example\.tokenboard\TokenBoard\skills\tokenboard\scripts\antigravity-statusline.mjs" "--state-dir" "C:\Users\example\.tokenboard"`
      }
    })
  })

  assert.equal(hookStatus({ paths, fs }).antigravityCli, 'installed')
})

test('fails visibly when Antigravity statusLine has an unsupported format', () => {
  const paths = createPaths()
  const fs = memoryFs({
    [paths.antigravitySettingsPath]: JSON.stringify({ statusLine: 'bad' })
  })

  assert.throws(
    () => installHooks({ paths, fs, nodePath: '/usr/bin/node', flags: { source: 'antigravity-cli' } }),
    /Unsupported Antigravity statusLine format/
  )
})

function createPaths() {
  return {
    stateDir: '/home/user/.tokenboard',
    binDir: '/home/user/.tokenboard/bin',
    notifyPath: '/home/user/.tokenboard/bin/notify.cjs',
    notifyScriptPath: '/repo/scripts/notify.mjs',
    statuslineScriptPath: '/repo/scripts/antigravity-statusline.mjs',
    codexConfigPath: '/home/user/.codex/config.toml',
    codexOriginalPath: '/home/user/.tokenboard/codex_notify_original.json',
    claudeSettingsPath: '/home/user/.claude/settings.json',
    antigravitySettingsPath: '/home/user/.gemini/antigravity-cli/settings.json',
    antigravityOriginalStatuslinePath: '/home/user/.tokenboard/antigravity_statusline_original.json'
  }
}

function memoryFs(initial = {}) {
  const files = new Map(Object.entries(initial))
  const modes = new Map()
  return {
    files,
    modes,
    exists: (path) => files.has(path),
    mkdir: () => {},
    readFile: (path) => {
      if (!files.has(path)) {
        const error = new Error(`ENOENT: ${path}`)
        error.code = 'ENOENT'
        throw error
      }
      return files.get(path)
    },
    writeFile: (path, value, options = {}) => {
      files.set(path, String(value))
      if (typeof options.mode === 'number') modes.set(path, options.mode)
    },
    chmod: (path, mode) => {
      modes.set(path, mode)
    },
    unlink: (path) => {
      if (!files.delete(path)) {
        const error = new Error(`ENOENT: ${path}`)
        error.code = 'ENOENT'
        throw error
      }
    }
  }
}

test('routes the Antigravity statusline through the launcher when one is installed', () => {
  const paths = { ...createPaths(), launcherPath: '/home/user/.tokenboard/bin/tokenboard-launcher.mjs' }
  const fs = memoryFs({
    [paths.launcherPath]: '#!/usr/bin/env node\n',
    [paths.antigravitySettingsPath]: JSON.stringify({ statusLine: { enabled: true } })
  })
  installHooks({ paths, fs, nodePath: '/usr/bin/node', flags: { source: 'antigravity-cli' } })
  const settings = JSON.parse(fs.files.get(paths.antigravitySettingsPath))
  const command = settings.statusLine.command
  assert.match(command, /tokenboard-launcher\.mjs/)
  assert.match(command, /scripts\/antigravity-statusline\.mjs/)
  // Re-installing must recognise the launcher form and stay idempotent.
  const again = installHooks({ paths, fs, nodePath: '/usr/bin/node', flags: { source: 'antigravity-cli' } })
  assert.equal(again.hooks[0].changed, false)
})

test('falls back to the statusline script when no launcher file has been installed', () => {
  // setup --skip-schedule and a bare install-hook.mjs run never write the
  // launcher; pointing the status line at the missing file would fail on every
  // render, so the command must keep the direct script form.
  const paths = { ...createPaths(), launcherPath: '/home/user/.tokenboard/bin/tokenboard-launcher.mjs' }
  const fs = memoryFs({ [paths.antigravitySettingsPath]: JSON.stringify({ statusLine: { enabled: true } }) })
  installHooks({ paths, fs, nodePath: '/usr/bin/node', flags: { source: 'antigravity-cli' } })
  const settings = JSON.parse(fs.files.get(paths.antigravitySettingsPath))
  const command = settings.statusLine.command
  assert.doesNotMatch(command, /tokenboard-launcher\.mjs/)
  assert.match(command, /antigravity-statusline\.mjs/)
  // The direct form must still be recognised as ours: re-installing never
  // stacks a second hook, and an already-recognised direct command is preserved
  // verbatim even once a launcher file appears (the switch to the launcher form
  // happens on the next fresh install, not by rewriting an enabled entry).
  fs.files.set(paths.launcherPath, '#!/usr/bin/env node\n')
  const again = installHooks({ paths, fs, nodePath: '/usr/bin/node', flags: { source: 'antigravity-cli' } })
  assert.equal(again.hooks[0].changed, false)
})

test('rewrites a launcher-form status line whose launcher file is gone', () => {
  // The stored command is recognised as ours (the launcher form), but the
  // launcher file no longer exists — e.g. an older uninstall removed it. An
  // install that early-returns here would leave the status line failing on
  // every render; it must rewrite the command to the direct form.
  const paths = { ...createPaths(), launcherPath: '/home/user/.tokenboard/bin/tokenboard-launcher.mjs' }
  const staleCommand = `/usr/bin/env node ${paths.launcherPath} scripts/antigravity-statusline.mjs --state-dir ${paths.stateDir} --original-command-file ${paths.antigravityOriginalStatuslinePath}`
  const fs = memoryFs({
    [paths.antigravitySettingsPath]: JSON.stringify({
      statusLine: { enabled: true, command: staleCommand }
    })
  })
  const installed = installHooks({ paths, fs, nodePath: '/usr/bin/node', flags: { source: 'antigravity-cli' } })
  assert.equal(installed.hooks[0].changed, true)
  const command = JSON.parse(fs.files.get(paths.antigravitySettingsPath)).statusLine.command
  assert.doesNotMatch(command, /tokenboard-launcher\.mjs/)
  assert.match(command, /antigravity-statusline\.mjs/)
})

test('heals a Windows launcher-form command whose launcher file is gone', () => {
  // splitCommandArgs mangles backslashes inside double quotes (a pre-existing
  // parser wart), so the stale-form probe must use the same normalized
  // substring test the command recogniser uses — otherwise a Windows install
  // keeps a launcher-form status line pointing at a missing file.
  const launcherPath = 'C:\\Users\\example\\.tokenboard\\bin\\tokenboard-launcher.mjs'
  const paths = {
    ...createPaths(),
    stateDir: 'C:\\Users\\example\\.tokenboard',
    launcherPath,
    statuslineScriptPath:
      'C:\\Users\\example\\.tokenboard\\TokenBoard\\skills\\tokenboard\\scripts\\antigravity-statusline.mjs',
    antigravitySettingsPath: 'C:\\Users\\example\\.gemini\\antigravity-cli\\settings.json',
    antigravityOriginalStatuslinePath: 'C:\\Users\\example\\.tokenboard\\antigravity_statusline_original.json'
  }
  const fs = memoryFs({
    [paths.antigravitySettingsPath]: JSON.stringify({
      statusLine: {
        enabled: true,
        command: String.raw`"C:\Program Files\nodejs\node.exe" "C:\Users\example\.tokenboard\bin\tokenboard-launcher.mjs" scripts/antigravity-statusline.mjs`
      }
    })
  })
  const installed = installHooks({
    paths,
    fs,
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
    flags: { source: 'antigravity-cli' }
  })
  assert.equal(installed.hooks[0].changed, true)
  const command = JSON.parse(fs.files.get(paths.antigravitySettingsPath)).statusLine.command
  assert.doesNotMatch(command, /tokenboard-launcher\.mjs/)
  assert.match(command, /antigravity-statusline\.mjs/)
})
