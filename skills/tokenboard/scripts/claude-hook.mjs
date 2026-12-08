import {
  claudeSource,
  loadJsonObject,
  normalizeArray,
  normalizeObject,
  normalizePathForComparison,
  quoteShellArg,
  writeJsonWithBackup
} from './hooks-utils.mjs'

export function installClaudeHook({ paths, fs, nodePath = process.execPath, platform = process.platform }) {
  const loaded = loadJsonObject(paths.claudeSettingsPath, fs)
  if (loaded.status === 'invalid') {
    throw new Error('Invalid Claude settings.json')
  }
  const settings = loaded.value || {}
  const command = buildClaudeHookCommand({ notifyPath: paths.notifyPath, nodePath, platform })
  const hooks = normalizeObject(settings.hooks)
  const entries = normalizeArray(hooks.SessionEnd)
  if (hasClaudeCommand(entries, paths.notifyPath)) {
    return { source: claudeSource, action: 'install', changed: false, detail: 'Claude hook already installed' }
  }

  const next = {
    ...settings,
    hooks: {
      ...hooks,
      SessionEnd: [...entries, { hooks: [{ type: 'command', command }] }]
    }
  }
  const backupPath = writeJsonWithBackup(paths.claudeSettingsPath, next, loaded.raw, fs)
  return { source: claudeSource, action: 'install', changed: true, detail: 'Claude hook installed', backupPath }
}

export function uninstallClaudeHook({ paths, fs, nodePath = process.execPath, platform = process.platform }) {
  const loaded = loadJsonObject(paths.claudeSettingsPath, fs)
  if (loaded.status === 'missing') {
    return { source: claudeSource, action: 'skip', changed: false, detail: 'Claude settings.json not found' }
  }
  if (loaded.status === 'invalid') {
    throw new Error('Invalid Claude settings.json')
  }

  const settings = loaded.value
  const hooks = normalizeObject(settings.hooks)
  const entries = normalizeArray(hooks.SessionEnd)
  let removed = false
  const nextEntries = entries
    .map((entry) => {
      const hookList = Array.isArray(entry.hooks) ? entry.hooks : []
      const filtered = hookList.filter((hook) => !isClaudeNotifyHook(hook, paths.notifyPath))
      if (filtered.length !== hookList.length) removed = true
      return filtered.length > 0 ? { ...entry, hooks: filtered } : null
    })
    .filter(Boolean)

  if (!removed) {
    return { source: claudeSource, action: 'skip', changed: false, detail: 'Claude hook not installed' }
  }

  const nextHooks = { ...hooks }
  if (nextEntries.length > 0) nextHooks.SessionEnd = nextEntries
  else delete nextHooks.SessionEnd

  const nextSettings = { ...settings }
  if (Object.keys(nextHooks).length > 0) nextSettings.hooks = nextHooks
  else delete nextSettings.hooks

  const backupPath = writeJsonWithBackup(paths.claudeSettingsPath, nextSettings, loaded.raw, fs)
  return { source: claudeSource, action: 'uninstall', changed: true, detail: 'Claude hook removed', backupPath }
}

export function getClaudeHookStatus({ paths, fs, nodePath = process.execPath, platform = process.platform }) {
  const loaded = loadJsonObject(paths.claudeSettingsPath, fs)
  if (loaded.status === 'missing') return 'not-installed'
  if (loaded.status === 'invalid') return 'error'
  return hasClaudeCommand(normalizeArray(normalizeObject(loaded.value.hooks).SessionEnd), paths.notifyPath)
    ? 'installed'
    : 'not-installed'
}

export function assertClaudeSettingsValid({ paths, fs }) {
  const loaded = loadJsonObject(paths.claudeSettingsPath, fs)
  if (loaded.status === 'invalid') {
    throw new Error('Invalid Claude settings.json')
  }
}

function buildClaudeHookCommand({ notifyPath, nodePath, platform }) {
  if (platform === 'win32') {
    return `${quoteWindowsCommandArg(nodePath)} ${quoteWindowsCommandArg(notifyPath)} --source=${claudeSource}`
  }
  return `/usr/bin/env node ${quoteShellArg(notifyPath)} --source=${claudeSource}`
}

function hasClaudeCommand(entries, notifyPath) {
  return entries.some((entry) => {
    const hooks = Array.isArray(entry.hooks) ? entry.hooks : []
    return hooks.some((hook) => isClaudeNotifyHook(hook, notifyPath))
  })
}

export function isClaudeNotifyHook(hook, notifyPath) {
  if (!hook || typeof hook !== 'object' || typeof hook.command !== 'string') return false
  const argv = splitCommandArgs(hook.command)
  const wanted = normalizePathForComparison(notifyPath)
  let notifyIndex = argv.findIndex((arg) => normalizePathForComparison(arg) === wanted)
  if (notifyIndex < 0) {
    // The tokenizer treats every `\\` inside double quotes as an escaped
    // backslash, while CommandLineToArgvW keeps a backslash run literal except
    // directly before a quote: a UNC notify path (`\\server\...`) parses with a
    // single leading backslash and never matches the argv comparison. Re-parse
    // with quote-aware but verbatim quoting and require the path to sit in the
    // script-argument position — a command that merely mentions the path
    // elsewhere (or executes a different script) must not be claimed.
    notifyIndex = splitRawQuotedArgs(hook.command).findIndex((arg) => normalizePathForComparison(arg) === wanted)
    if (notifyIndex < 0) return false
  }
  return isNodeExecutingNotify(argv, notifyIndex) && hasSourceArg(argv, notifyIndex + 1, claudeSource)
}

function hasSourceArg(argv, startIndex, source) {
  for (let index = startIndex; index < argv.length; index += 1) {
    if (argv[index] === `--source=${source}`) return true
    if (argv[index] === '--source' && argv[index + 1] === source) return true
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

function isNodeExecutingNotify(argv, notifyIndex) {
  if (notifyIndex === 1) {
    return isNodeCommand(argv[0])
  }
  if (notifyIndex === 2) {
    return isEnvCommand(argv[0]) && isNodeCommand(argv[1])
  }
  return false
}

export function splitCommandArgs(command) {
  const args = []
  let current = ''
  let quote = ''
  let started = false
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (quote) {
      if (char === quote) {
        quote = ''
        continue
      }
      const parsed = readQuotedChar(command, index, quote)
      current += parsed.value
      index = parsed.nextIndex
      continue
    }
    if (/\s/.test(char)) {
      if (started) args.push(current)
      current = ''
      started = false
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (char === '\\' && command[index + 1]) {
      current += command[index + 1]
      index += 1
      started = true
      continue
    }
    current += char
    started = true
  }
  if (quote) return []
  if (started) args.push(current)
  return args
}

// Same token boundaries as splitCommandArgs, but quoted characters keep their
// raw spelling: `readQuotedChar`'s escape collapsing would turn the written
// `\\server` back into `\server`, hiding exactly the value being compared.
// Escape pairs stay consumed as a pair so quote toggling matches the other
// parser and the two arrays stay index-aligned.
export function splitRawQuotedArgs(command) {
  const args = []
  let current = ''
  let quote = ''
  let started = false
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (quote) {
      if (char === quote) {
        quote = ''
        continue
      }
      if (quote === '"' && char === '\\' && ['"', '\\', '$', '`', '\n'].includes(command[index + 1])) {
        current += char + command[index + 1]
        index += 1
        continue
      }
      current += char
      continue
    }
    if (/\s/.test(char)) {
      if (started) args.push(current)
      current = ''
      started = false
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (char === '\\' && command[index + 1]) {
      current += command[index + 1]
      index += 1
      started = true
      continue
    }
    current += char
    started = true
  }
  if (quote) return []
  if (started) args.push(current)
  return args
}

function readQuotedChar(command, index, quote) {
  const char = command[index]
  const next = command[index + 1]
  if (quote === '"' && char === '\\' && ['"', '\\', '$', '`', '\n'].includes(next)) {
    return { value: next, nextIndex: index + 1 }
  }
  return { value: char, nextIndex: index }
}

function quoteWindowsCommandArg(value) {
  // CommandLineToArgvW reads a run of backslashes before the closing quote as
  // escape characters: a value that ends in `\` would swallow the quote and
  // merge the next argument into this one. Doubling the trailing run keeps it
  // a literal path segment.
  const text = String(value)
  return `"${text.replace(/(\\+)$/, '$1$1').replaceAll('"', '\\"')}"`
}
