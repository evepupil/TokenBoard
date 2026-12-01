import { dirname } from 'node:path'
import {
  codexSource,
  inspectTomlStringArray,
  normalizePathForComparison,
  readOptional,
  removeTomlKey,
  setTomlStringArray,
  timestamp,
  writePrivateFile
} from './hooks-utils.mjs'

export function installCodexHook({ paths, fs, nodePath, platform = process.platform }) {
  const text = readOptional(paths.codexConfigPath, fs)
  if (text === null) {
    return { source: codexSource, action: 'skip', changed: false, detail: 'Codex config.toml not found' }
  }

  const notify = buildCodexNotifyCommand({
    notifyPath: paths.notifyPath,
    nodePath,
    platform
  })
  const current = readCodexNotifyForWrite(text)
  if (isDirectCodexNotifyCommand(current, paths.notifyPath)) {
    // Heal an already-captured backup if an earlier install recorded a
    // `--previous-notify` wrapper pointing back to TokenBoard itself.
    sanitizeExistingOriginalCodexNotify({ paths, fs })
    return { source: codexSource, action: 'install', changed: false, detail: 'Codex hook already installed' }
  }

  const sanitizedCurrent = current ? analyzeCodexNotifyCommand(current, paths.notifyPath).stripped : null
  captureOriginalCodexNotify({ current: sanitizedCurrent, paths, fs })

  fs.mkdir(dirname(paths.codexConfigPath), { recursive: true })
  const backupPath = `${paths.codexConfigPath}.bak.${timestamp()}`
  writePrivateFile(backupPath, text, fs)
  fs.writeFile(paths.codexConfigPath, setTomlStringArray(text, 'notify', notify))
  return { source: codexSource, action: 'install', changed: true, detail: 'Codex hook installed', backupPath }
}

export function uninstallCodexHook({ paths, fs }) {
  const text = readOptional(paths.codexConfigPath, fs)
  if (text === null) {
    return { source: codexSource, action: 'skip', changed: false, detail: 'Codex config.toml not found' }
  }

  const current = readCodexNotifyForWrite(text)
  const analysis = analyzeCodexNotifyCommand(current, paths.notifyPath)
  if (!analysis.containsSelf) {
    return { source: codexSource, action: 'skip', changed: false, detail: 'Codex hook not installed' }
  }

  const rawOriginal = readOriginalCodexNotify(paths, fs)
  const sanitizedOriginal = rawOriginal ? analyzeCodexNotifyCommand(rawOriginal, paths.notifyPath).stripped : null
  const restored = resolveCodexRestoreCommand({
    current,
    analysis,
    sanitizedOriginal
  })
  const next = restored ? setTomlStringArray(text, 'notify', restored) : removeTomlKey(text, 'notify')
  const backupPath = `${paths.codexConfigPath}.bak.${timestamp()}`
  writePrivateFile(backupPath, text, fs)
  fs.writeFile(paths.codexConfigPath, next)
  return {
    source: codexSource,
    action: 'uninstall',
    changed: true,
    detail: restored ? 'Codex hook restored' : 'Codex hook removed',
    backupPath
  }
}

export function getCodexHookStatus({ paths, fs }) {
  const text = readOptional(paths.codexConfigPath, fs)
  if (text === null) return 'not-installed'
  const inspected = inspectTomlStringArray(text, 'notify')
  if (inspected.status === 'invalid') return 'error'
  const current = inspected.value
  return isCodexNotifyCommand(current, paths.notifyPath) ? 'installed' : 'not-installed'
}

export function assertCodexNotifyWritable({ paths, fs }) {
  const text = readOptional(paths.codexConfigPath, fs)
  if (text === null) return
  readCodexNotifyForWrite(text)
}

function readCodexNotifyForWrite(text) {
  const result = inspectTomlStringArray(text, 'notify')
  if (result.status === 'invalid') {
    throw new Error('Unsupported Codex notify format: expected top-level notify to be a TOML string array')
  }
  return result.value
}

export function isCodexNotifyCommand(value, notifyPath) {
  return analyzeCodexNotifyCommand(value, notifyPath).containsSelf
}

export function sanitizeCodexOriginalNotify({ paths, fs }) {
  return sanitizeExistingOriginalCodexNotify({ paths, fs })
}

function isDirectCodexNotifyCommand(value, notifyPath) {
  if (!Array.isArray(value)) return false
  const wanted = normalizePathForComparison(notifyPath)
  const notifyIndex = value.findIndex((part) => normalizePathForComparison(part) === wanted)
  return isNodeExecutingNotify(value, notifyIndex) && hasSourceArg(value, notifyIndex + 1, codexSource)
}

const maxNotifyWrapDepth = 16

function analyzeCodexNotifyCommand(value, notifyPath, depth = 0) {
  if (!Array.isArray(value) || value.length === 0 || !value.every((part) => typeof part === 'string')) {
    return { isDirect: false, containsSelf: false, stripped: null }
  }
  if (depth > maxNotifyWrapDepth) {
    return { isDirect: false, containsSelf: false, stripped: [...value] }
  }
  if (isDirectCodexNotifyCommand(value, notifyPath)) {
    return { isDirect: true, containsSelf: true, stripped: null }
  }

  let containsSelf = false
  const stripped = []
  for (let index = 0; index < value.length; index += 1) {
    const match = parsePreviousNotifyAt(value, index)
    if (match) {
      const innerAnalysis = analyzeCodexNotifyCommand(match.inner, notifyPath, depth + 1)
      if (innerAnalysis.containsSelf) {
        containsSelf = true
        if (innerAnalysis.stripped && innerAnalysis.stripped.length > 0) {
          stripped.push(...match.format(innerAnalysis.stripped))
        }
        index = match.nextIndex
        continue
      }
    }
    stripped.push(value[index])
  }

  return {
    isDirect: false,
    containsSelf,
    stripped: stripped.length > 0 ? stripped : null
  }
}

function resolveCodexRestoreCommand({ current, analysis, sanitizedOriginal }) {
  if (analysis.isDirect) {
    return sanitizedOriginal
  }
  if (!analysis.stripped || analysis.stripped.length === 0) {
    return sanitizedOriginal
  }
  if (
    sanitizedOriginal &&
    sanitizedOriginal.length > 0 &&
    normalizePathForComparison(sanitizedOriginal[0]) !== normalizePathForComparison(analysis.stripped[0])
  ) {
    return replaceSelfPreviousNotify(current, analysis, sanitizedOriginal)
  }
  return analysis.stripped
}

function replaceSelfPreviousNotify(current, analysis, replacement) {
  const out = []
  let replaced = false
  for (let index = 0; index < current.length; index += 1) {
    const match = !replaced ? parsePreviousNotifyAt(current, index) : null
    if (match) {
      out.push(...match.format(replacement))
      replaced = true
      index = match.nextIndex
      continue
    }
    out.push(current[index])
  }
  return replaced ? out : analysis.stripped
}

function parsePreviousNotifyAt(args, index) {
  const arg = args[index]
  if (arg === '--previous-notify' && index + 1 < args.length) {
    const inner = parseJsonStringArray(args[index + 1])
    if (inner !== null) {
      return {
        inner,
        nextIndex: index + 1,
        format: (nextInner) => ['--previous-notify', JSON.stringify(nextInner)]
      }
    }
  } else if (typeof arg === 'string' && arg.startsWith('--previous-notify=')) {
    const inner = parseJsonStringArray(arg.slice('--previous-notify='.length))
    if (inner !== null) {
      return {
        inner,
        nextIndex: index,
        format: (nextInner) => [`--previous-notify=${JSON.stringify(nextInner)}`]
      }
    }
  }
  return null
}

function parseJsonStringArray(raw) {
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed
    }
  } catch {
    // Non-JSON arguments belong to the command verbatim.
  }
  return null
}

function hasSourceArg(args, startIndex, source) {
  for (let index = startIndex; index < args.length; index += 1) {
    if (args[index] === `--source=${source}`) return true
    if (args[index] === '--source' && args[index + 1] === source) return true
  }
  return false
}

function isNodeCommand(value) {
  const command = String(value).split(/[\\/]/).pop().toLowerCase()
  return command === 'node' || command === 'node.exe'
}

function isEnvCommand(value) {
  const command = String(value).split(/[\\/]/).pop().toLowerCase()
  return command === 'env' || command === 'env.exe'
}

function isNodeExecutingNotify(args, notifyIndex) {
  if (notifyIndex === 1) {
    return isNodeCommand(args[0])
  }
  if (notifyIndex === 2) {
    return isEnvCommand(args[0]) && isNodeCommand(args[1])
  }
  return false
}

function buildCodexNotifyCommand({ notifyPath, nodePath, platform }) {
  if (platform === 'win32') {
    return [nodePath, notifyPath, '--source=codex']
  }
  return ['/usr/bin/env', 'node', notifyPath, '--source=codex']
}

function readOriginalCodexNotify(paths, fs) {
  const raw = readOptional(paths.codexOriginalPath, fs)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('invalid backup payload')
    }
    if (!Array.isArray(parsed.notify) || !parsed.notify.every((item) => typeof item === 'string')) {
      throw new Error('invalid notify array')
    }
    return parsed.notify
  } catch (error) {
    throw new Error('Invalid Codex original backup: expected JSON with a notify string array', { cause: error })
  }
}

function sanitizeExistingOriginalCodexNotify({ paths, fs }) {
  const raw = readOptional(paths.codexOriginalPath, fs)
  if (raw === null) return false
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.notify)) return false
  if (!parsed.notify.every((item) => typeof item === 'string')) return false
  const analysis = analyzeCodexNotifyCommand(parsed.notify, paths.notifyPath)
  if (!analysis.containsSelf) return false
  captureOriginalCodexNotify({ current: analysis.stripped, paths, fs })
  return true
}

function captureOriginalCodexNotify({ current, paths, fs }) {
  if (current && current.length > 0) {
    fs.mkdir(dirname(paths.codexOriginalPath), { recursive: true })
    writePrivateFile(
      paths.codexOriginalPath,
      `${JSON.stringify({ notify: current, capturedAt: new Date().toISOString() }, null, 2)}\n`,
      fs
    )
    return
  }

  if (readOptional(paths.codexOriginalPath, fs) === null) return
  try {
    fs.unlink(paths.codexOriginalPath)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}
