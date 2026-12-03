import assert from 'node:assert/strict'
import test from 'node:test'
import { getCodexHookStatus, installCodexHook, isCodexNotifyCommand, uninstallCodexHook } from './codex-hook.mjs'

// The Codex half of the same defect ca13a21 fixed for Claude: `path.join` yields backslashes
// on Windows while a config written elsewhere (the macOS side of a shared setup, a hand-edit,
// an older install) spells the same file with forward slashes. Comparing them as plain
// strings made `installCodexHook` append a second `notify` array entry — every hook event then
// dispatched the sync twice — and made `uninstallCodexHook` unable to find the stale one.
const notifyPathBackslash = 'C:\\Users\\me\\.tokenboard\\bin\\notify.cjs'
const notifyPathForward = 'C:/Users/me/.tokenboard/bin/notify.cjs'

const codexConfigPath = 'C:\\Users\\me\\.codex\\config.toml'

function tomlNotify(executable, notifyPath) {
  const quote = (value) => JSON.stringify(value).replaceAll('"', '\\"')
  return `notify = ["${executable.replaceAll('\\', '\\\\')}", "${notifyPath.replaceAll('"', '\\"')}", "--source=codex"]`
}

function memoryFs(files) {
  const read = (path) => {
    const value = files.get(path)
    if (value === undefined) {
      const error = new Error(`ENOENT: ${path}`)
      error.code = 'ENOENT'
      throw error
    }
    return value
  }
  return {
    exists: (path) => files.has(path),
    existsSync: (path) => files.has(path),
    readFile: read,
    readFileSync: read,
    writeFile: (path, value) => files.set(path, String(value)),
    writeFileSync: (path, value) => files.set(path, String(value)),
    mkdir: () => {},
    mkdirSync: () => {},
    copyFile: (from, to) => files.set(to, files.get(from)),
    copyFileSync: (from, to) => files.set(to, files.get(from)),
    rename: (from, to) => {
      files.set(to, files.get(from))
      files.delete(from)
    },
    renameSync: (from, to) => {
      files.set(to, files.get(from))
      files.delete(from)
    },
    unlink: (path) => files.delete(path),
    unlinkSync: (path) => files.delete(path),
    rm: (path) => files.delete(path),
    rmSync: (path) => files.delete(path),
    chmod: () => {},
    chmodSync: () => {}
  }
}

const nodeExe = 'C:\\Program Files\\nodejs\\node.exe'

test('a codex notify path written with forward slashes is recognised', () => {
  const value = [nodeExe, notifyPathForward, '--source=codex']
  assert.equal(isCodexNotifyCommand(value, notifyPathBackslash), true)
})

test('a codex notify path written with backslashes is recognised', () => {
  const value = [nodeExe, notifyPathBackslash, '--source=codex']
  assert.equal(isCodexNotifyCommand(value, notifyPathForward), true)
})

test('the codex path comparison ignores case, as Windows paths do', () => {
  const value = [nodeExe, 'c:/users/ME/.tokenboard/bin/Notify.cjs', '--source=codex']
  assert.equal(isCodexNotifyCommand(value, notifyPathBackslash), true)
})

test('a different codex notify path is not the hook', () => {
  const value = [nodeExe, 'C:/Users/me/other/bin/notify.cjs', '--source=codex']
  assert.equal(isCodexNotifyCommand(value, notifyPathBackslash), false)
})

test('installing over a forward-slash codex notify does not append a duplicate', () => {
  const files = new Map([[codexConfigPath, `${tomlNotify(nodeExe, notifyPathForward)}\n`]])
  const result = installCodexHook({
    paths: {
      codexConfigPath,
      codexOriginalPath: 'C:\\Users\\me\\.tokenboard\\codex_notify_original.json',
      notifyPath: notifyPathBackslash
    },
    fs: memoryFs(files),
    nodePath: nodeExe,
    platform: 'win32'
  })

  assert.equal(result.changed, false)
  const written = files.get(codexConfigPath)
  assert.equal(written.match(/^notify\s*=/gm).length, 1)
})

test('the codex hook status is installed for a forward-slash notify path', () => {
  const files = new Map([[codexConfigPath, `${tomlNotify(nodeExe, notifyPathForward)}\n`]])
  const status = getCodexHookStatus({
    paths: { codexConfigPath, notifyPath: notifyPathBackslash },
    fs: memoryFs(files)
  })
  assert.equal(status, 'installed')
})

test('uninstalling finds a forward-slash codex notify and removes it', () => {
  const files = new Map([[codexConfigPath, `${tomlNotify(nodeExe, notifyPathForward)}\n`]])
  const result = uninstallCodexHook({
    paths: {
      codexConfigPath,
      codexOriginalPath: 'C:\\Users\\me\\.tokenboard\\codex_notify_original.json',
      notifyPath: notifyPathBackslash
    },
    fs: memoryFs(files)
  })

  assert.equal(result.changed, true)
  assert.doesNotMatch(files.get(codexConfigPath) ?? '', /notify\s*=\s*\[/)
})

const computerUseExe =
  'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0\\app\\resources\\cua_node\\bin\\node_modules\\@oai\\sky\\bin\\windows\\codex-computer-use.exe'
const codexOriginalPath = 'C:\\Users\\me\\.tokenboard\\codex_notify_original.json'

test('recognises TokenBoard wrapped inside codex-computer-use --previous-notify', () => {
  const wrapped = [
    computerUseExe,
    'turn-ended',
    '--previous-notify',
    JSON.stringify([nodeExe, notifyPathForward, '--source=codex'])
  ]
  assert.equal(isCodexNotifyCommand(wrapped, notifyPathBackslash), true)

  const wrappedEquals = [
    computerUseExe,
    'turn-ended',
    `--previous-notify=${JSON.stringify([nodeExe, 'c:/users/ME/.tokenboard/bin/Notify.cjs', '--source=codex'])}`
  ]
  assert.equal(isCodexNotifyCommand(wrappedEquals, notifyPathBackslash), true)

  const wrappedOther = [computerUseExe, 'turn-ended', '--previous-notify', JSON.stringify(['other-tool', '--ok'])]
  assert.equal(isCodexNotifyCommand(wrappedOther, notifyPathBackslash), false)
})

test('installing over a --previous-notify wrapped TokenBoard strips self from original backup', () => {
  const wrapped = [
    computerUseExe,
    'turn-ended',
    '--previous-notify',
    JSON.stringify(['C:\\Users\\me\\old-fnm\\node.exe', notifyPathBackslash, '--source=codex'])
  ]
  const files = new Map([[codexConfigPath, `notify = ${JSON.stringify(wrapped)}\n`]])
  const result = installCodexHook({
    paths: {
      codexConfigPath,
      codexOriginalPath,
      notifyPath: notifyPathBackslash
    },
    fs: memoryFs(files),
    nodePath: nodeExe,
    platform: 'win32'
  })

  assert.equal(result.changed, true)
  const original = JSON.parse(files.get(codexOriginalPath))
  assert.deepEqual(original.notify, [computerUseExe, 'turn-ended'])
  assert.doesNotMatch(files.get(codexConfigPath), /codex-computer-use\.exe/)
  assert.match(files.get(codexConfigPath), /notify\.cjs/)
})

test('reinstalling over direct TokenBoard heals a poisoned codex_notify_original.json backup', () => {
  const direct = [nodeExe, notifyPathBackslash, '--source=codex']
  const poisonedOriginal = [
    computerUseExe,
    'turn-ended',
    '--previous-notify',
    JSON.stringify(['C:\\Users\\me\\old-fnm\\node.exe', notifyPathForward, '--source=codex'])
  ]
  const files = new Map([
    [codexConfigPath, `notify = ${JSON.stringify(direct)}\n`],
    [codexOriginalPath, JSON.stringify({ notify: poisonedOriginal })]
  ])

  const result = installCodexHook({
    paths: {
      codexConfigPath,
      codexOriginalPath,
      notifyPath: notifyPathBackslash
    },
    fs: memoryFs(files),
    nodePath: nodeExe,
    platform: 'win32'
  })

  assert.equal(result.changed, false)
  assert.deepEqual(JSON.parse(files.get(codexOriginalPath)).notify, [computerUseExe, 'turn-ended'])
})

test('reinstalling removes codex_notify_original.json if the poisoned backup was only TokenBoard', () => {
  const direct = [nodeExe, notifyPathBackslash, '--source=codex']
  const files = new Map([
    [codexConfigPath, `notify = ${JSON.stringify(direct)}\n`],
    [codexOriginalPath, JSON.stringify({ notify: [nodeExe, notifyPathForward, '--source=codex'] })]
  ])

  installCodexHook({
    paths: {
      codexConfigPath,
      codexOriginalPath,
      notifyPath: notifyPathBackslash
    },
    fs: memoryFs(files),
    nodePath: nodeExe,
    platform: 'win32'
  })

  assert.equal(files.has(codexOriginalPath), false)
})

test('status and uninstall handle Codex wrapping TokenBoard inside --previous-notify', () => {
  const wrapped = [
    computerUseExe,
    'turn-ended',
    '--previous-notify',
    JSON.stringify([nodeExe, notifyPathBackslash, '--source=codex'])
  ]
  const files = new Map([
    [codexConfigPath, `notify = ${JSON.stringify(wrapped)}\n`],
    [codexOriginalPath, JSON.stringify({ notify: [computerUseExe, 'turn-ended'] })]
  ])
  const paths = {
    codexConfigPath,
    codexOriginalPath,
    notifyPath: notifyPathBackslash
  }

  assert.equal(getCodexHookStatus({ paths, fs: memoryFs(files) }), 'installed')

  const removed = uninstallCodexHook({ paths, fs: memoryFs(files) })
  assert.equal(removed.changed, true)
  assert.equal(getCodexHookStatus({ paths, fs: memoryFs(files) }), 'not-installed')
  assert.match(files.get(codexConfigPath), /codex-computer-use\.exe/)
  assert.doesNotMatch(files.get(codexConfigPath), /--previous-notify/)
})

test('uninstall preserves pre-existing non-computer-use original notify inside --previous-notify', () => {
  const wrapped = [
    computerUseExe,
    'turn-ended',
    '--previous-notify',
    JSON.stringify([nodeExe, notifyPathBackslash, '--source=codex'])
  ]
  const files = new Map([
    [codexConfigPath, `notify = ${JSON.stringify(wrapped)}\n`],
    [codexOriginalPath, JSON.stringify({ notify: ['C:\\Users\\me\\custom-notify.exe', '--flag'] })]
  ])
  const paths = {
    codexConfigPath,
    codexOriginalPath,
    notifyPath: notifyPathBackslash
  }

  const removed = uninstallCodexHook({ paths, fs: memoryFs(files) })
  assert.equal(removed.changed, true)
  assert.match(files.get(codexConfigPath), /codex-computer-use\.exe/)
  assert.match(files.get(codexConfigPath), /custom-notify\.exe/)
  assert.doesNotMatch(files.get(codexConfigPath), /notify\.cjs/)
})
