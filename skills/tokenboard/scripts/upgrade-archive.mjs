import {
  assertReplaceableSkillDir,
  corepackCommand,
  errorMessage,
  escapePowerShellSingleQuoted,
  joinForPlatform,
  movePath,
  replaceDirectory,
  runStep,
  samePath
} from './upgrade-utils.mjs'
import { mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, win32 as windowsPath } from 'node:path'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { scrubbedChildEnv } from './child-env.mjs'

export function runArchiveFallback({
  archiveUrl,
  archiveUrls,
  collectorDir,
  configDir,
  skillDir,
  workDir,
  platform,
  spawn,
  copy,
  mkdir,
  readDir,
  remove,
  rename = renameSync,
  writeFile = writeFileSync,
  stat = statSync,
  // Provided by the upgrade driver: runs the skill-directory swap under the same
  // lock the launcher's recovery takes, so the two never interleave.
  withSwapLock = (fn) => fn(),
  log = () => {}
}) {
  if (configDir && samePath(skillDir, configDir, platform)) {
    throw new Error(`Refusing to replace TokenBoard config directory as skill install: ${skillDir}`)
  }
  if (configDir && samePath(collectorDir, configDir, platform)) {
    throw new Error(`Refusing to replace TokenBoard config directory as collector checkout: ${collectorDir}`)
  }

  const urls = normalizeArchiveUrls({ archiveUrl, archiveUrls })
  const zipPath = joinForPlatform(workDir, 'tokenboard.zip')
  const extractDir = joinForPlatform(workDir, 'extract')
  const replacementDir = joinForPlatform(workDir, 'TokenBoard')
  recoverOrphanedBackup({ collectorDir, platform, readDir, rename, copy, remove, log })
  const backupDir = selectAvailableBackupPath({ collectorDir, platform, readDir, stat })
  remove(workDir, { recursive: true, force: true })
  mkdir(workDir, { recursive: true })
  let backupCreated = false
  let replacementInstalled = false
  try {
    downloadArchive({ archiveUrls: urls, zipPath, platform, spawn, log })
    extractArchive({ zipPath, extractDir, platform, spawn, mkdir, log })
    const extractedRoot = findExtractedRoot({ extractDir, readDir })
    copy(extractedRoot, replacementDir, { recursive: true, force: true })
    runStep(
      {
        command: corepackCommand(platform),
        args: ['pnpm', 'install', '--frozen-lockfile'],
        options: { cwd: replacementDir }
      },
      { spawn, copy, remove, platform, log }
    )

    try {
      movePath(collectorDir, backupDir, { rename, copy, remove })
      backupCreated = true
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }
    try {
      movePath(replacementDir, collectorDir, { rename, copy, remove })
      replacementInstalled = true
    } catch (error) {
      if (backupCreated) {
        try {
          remove(collectorDir, { recursive: true, force: true })
          movePath(backupDir, collectorDir, { rename, copy, remove })
          backupCreated = false
        } catch (restoreError) {
          throw new Error(`${errorMessage(error)}; existing collector restore failed: ${errorMessage(restoreError)}`, {
            cause: error
          })
        }
      }
      throw error
    }

    // Windows reparse points carry absolute targets: on a machine without
    // developer mode pnpm links node_modules through junctions, and the rename
    // above leaves every one of them pointing at the extraction path. One more
    // install in the final location re-links them; a failure here throws into
    // the rollback below, which still has the old tree at the backup path.
    // POSIX symlinks are relative and survive the rename, so this is win32-only.
    if (platform === 'win32') {
      runStep(
        {
          command: corepackCommand(platform),
          args: ['pnpm', 'install', '--frozen-lockfile'],
          options: { cwd: collectorDir }
        },
        { spawn, copy, remove, platform, log }
      )
    }

    const collectorSkillDir = joinForPlatform(collectorDir, 'skills', 'tokenboard')
    if (!samePath(collectorSkillDir, skillDir, platform)) {
      withSwapLock(() =>
        installSkillFromCopy({ collectorSkillDir, skillDir, copy, remove, rename, mkdir, writeFile, log })
      )
    }
  } catch (error) {
    const rollbackErrors = []
    if (backupCreated) {
      try {
        remove(collectorDir, { recursive: true, force: true })
        movePath(backupDir, collectorDir, { rename, copy, remove })
        backupCreated = false
        replacementInstalled = false
      } catch (restoreError) {
        rollbackErrors.push(`existing collector restore failed: ${errorMessage(restoreError)}`)
      }
    } else if (replacementInstalled) {
      try {
        remove(collectorDir, { recursive: true, force: true })
        replacementInstalled = false
      } catch (cleanupError) {
        rollbackErrors.push(`failed to remove incomplete collector: ${errorMessage(cleanupError)}`)
      }
    }
    try {
      remove(workDir, { recursive: true, force: true })
    } catch (cleanupError) {
      rollbackErrors.push(`upgrade workspace cleanup failed: ${errorMessage(cleanupError)}`)
    }
    if (rollbackErrors.length > 0) {
      throw new Error(`${errorMessage(error)}; ${rollbackErrors.join('; ')}`, { cause: error })
    }
    throw error
  }

  // The replacement is committed once the new collector and installed skill
  // are in place. Temporary workspace cleanup must not roll that replacement
  // back when Windows still has a file open in the extracted checkout.
  try {
    remove(workDir, { recursive: true, force: true })
  } catch (error) {
    log(`TokenBoard collector upgraded, but temporary workspace cleanup failed: ${errorMessage(error)}`)
  }

  if (replacementInstalled && backupCreated) {
    try {
      remove(backupDir, { recursive: true, force: true })
      backupCreated = false
    } catch (error) {
      log(`TokenBoard collector upgraded, but old checkout cleanup failed: ${errorMessage(error)}`)
    }
  }
}

export function recoverOrphanedBackup({ collectorDir, platform, readDir, rename, copy, remove, stat = statSync, log }) {
  const pathApi = platform === 'win32' ? windowsPath : { dirname, basename }
  const parentDir = pathApi.dirname(collectorDir)
  const collectorName = pathApi.basename(collectorDir)
  const backupPrefix = `${collectorName}.tokenboard-upgrade-backup-`
  let entries
  try {
    entries = readDir(parentDir, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') return
    throw error
  }

  const normalizedCollectorName = normalizeEntryName(collectorName, platform)
  if (entries.some((entry) => normalizeEntryName(entry.name, platform) === normalizedCollectorName)) return
  const backups = entries
    .filter(
      (entry) => entry.name.startsWith(backupPrefix) && (typeof entry.isDirectory !== 'function' || entry.isDirectory())
    )
    .map((entry) => entry.name)
  if (backups.length === 0) return
  const orderedBackups = backups
    .map((name) => ({ name, mtimeMs: readBackupMtime({ parentDir, name, platform, stat }) }))
    .sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name))
  const selectedBackup = orderedBackups[0].name
  const backupPath = joinForPlatform(parentDir, selectedBackup)
  movePath(backupPath, collectorDir, { rename, copy, remove })
  if (orderedBackups.length > 1) {
    log(
      `Recovered newest orphaned TokenBoard collector backup before upgrade: ${selectedBackup}; retained ${orderedBackups.length - 1} older backup(s)`
    )
  } else {
    log(`Recovered orphaned TokenBoard collector backup before upgrade: ${selectedBackup}`)
  }
}

export function selectAvailableBackupPath({ collectorDir, platform, readDir, stat = statSync }) {
  const pathApi = platform === 'win32' ? windowsPath : { dirname, basename }
  const parentDir = pathApi.dirname(collectorDir)
  const baseName = `${pathApi.basename(collectorDir)}.tokenboard-upgrade-backup-${process.pid}`
  let names = new Set()
  try {
    names = new Set(
      readDir(parentDir, { withFileTypes: true }).map((entry) => normalizeEntryName(entry.name, platform))
    )
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
  }

  let suffix = 0
  while (true) {
    const name = suffix === 0 ? baseName : `${baseName}-${suffix}`
    if (!names.has(normalizeEntryName(name, platform))) return joinForPlatform(parentDir, name)
    suffix += 1
  }
}

function readBackupMtime({ parentDir, name, platform, stat }) {
  try {
    const value = stat(joinForPlatform(parentDir, name))
    return Number.isFinite(Number(value?.mtimeMs)) ? Number(value.mtimeMs) : 0
  } catch {
    return 0
  }
}

function normalizeEntryName(value, platform) {
  const name = String(value)
  return platform === 'win32' || platform === 'darwin' ? name.toLowerCase() : name
}

function normalizeArchiveUrls({ archiveUrl, archiveUrls }) {
  const urls = Array.isArray(archiveUrls) && archiveUrls.length > 0 ? archiveUrls : [archiveUrl]
  return urls.filter((url) => typeof url === 'string' && url.trim()).map((url) => url.trim())
}

function downloadArchive({ archiveUrls, zipPath, platform, spawn, log }) {
  const command = platform === 'win32' ? 'powershell.exe' : 'curl'
  let lastError
  for (const archiveUrl of archiveUrls) {
    const args =
      platform === 'win32'
        ? [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            `$ErrorActionPreference='Stop'; Invoke-WebRequest -Uri '${escapePowerShellSingleQuoted(archiveUrl)}' -OutFile '${escapePowerShellSingleQuoted(zipPath)}'`
          ]
        : ['-fL', archiveUrl, '-o', zipPath]
    try {
      runExternal(command, args, { spawn, platform, log })
      return
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('No TokenBoard archive URL candidates were provided')
}

function extractArchive({ zipPath, extractDir, platform, spawn, mkdir, log }) {
  mkdir(extractDir, { recursive: true })
  const command = platform === 'win32' ? 'powershell.exe' : 'unzip'
  const args =
    platform === 'win32'
      ? [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath '${escapePowerShellSingleQuoted(zipPath)}' -DestinationPath '${escapePowerShellSingleQuoted(extractDir)}' -Force`
        ]
      : ['-q', zipPath, '-d', extractDir]
  runExternal(command, args, { spawn, platform, log })
}

// The archive URL is user-configurable and can carry a signed-token query parameter, so its
// output is captured and forwarded through the same redaction as the git steps rather than
// inheriting the scheduled log's file descriptors.
function runExternal(command, args, { spawn, platform, log = () => {} }) {
  const result = spawn(command, args, {
    shell: platform === 'win32' && command.endsWith('.cmd'),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    // A stalled curl/powershell/unzip must not hold sync.lock for the rest of
    // the day; the git steps in upgrade-utils carry the same budget.
    timeout: 10 * 60 * 1000,
    // curl / powershell / unzip fetch and unpack an archive whose URL itself
    // may carry a token. None of them needs the device's credentials, so the
    // same scrub every other upgrade child gets applies here too.
    env: scrubbedChildEnv()
  })
  const stdout = String(result.stdout ?? '')
  const stderr = String(result.stderr ?? '')
  if (stdout) log(redactUrlCredentials(stdout))
  if (stderr) log(redactUrlCredentials(stderr))
  // A spawn that fails outright or is stopped for exceeding `maxBuffer` reports `status: null`;
  // reporting a bare "exit code 1" there would hide the actual cause from the operator.
  if (result.error?.code === 'ENOBUFS') {
    throw new Error(`${command} produced more than 64 MiB of output and was stopped`)
  }
  if (result.error?.code === 'ETIMEDOUT') {
    throw new Error(`${command} did not finish within 10 minutes and was stopped`)
  }
  if (result.error) throw new Error(`${command} failed to start: ${errorMessage(result.error)}`)
  if (result.signal) throw new Error(`${command} was terminated by ${result.signal}`)
  if (result.status !== 0) {
    throw new Error(`${command} failed with exit code ${result.status ?? 1}`)
  }
}

function findExtractedRoot({ extractDir, readDir }) {
  const entries = readDir(extractDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  if (entries.length !== 1) {
    throw new Error(`Expected one extracted TokenBoard directory in ${extractDir}`)
  }
  return joinForPlatform(extractDir, entries[0].name)
}

export const skillCompleteMarkerName = '.tokenboard-skill-complete'

// Installs the checkout's skill tree beside the live one and swaps it in with the
// same two-hop rename the git path uses, instead of copying straight into the
// live directory. Two properties follow:
// - a copy killed midway only ever leaves a staging directory; the completion
//   marker is written after the copy finishes, so the launcher never promotes a
//   half-copied staging, and
// - the live skill directory is never a partially-copied tree, which is what the
//   launcher's "script exists ⇒ healthy" check depends on.
export function installSkillFromCopy({
  collectorSkillDir,
  skillDir,
  copy,
  remove,
  rename,
  mkdir = mkdirSync,
  writeFile = writeFileSync,
  inspectSkillDir = assertReplaceableSkillDir,
  log = () => {}
}) {
  inspectSkillDir(skillDir)
  const stagingDir = `${skillDir}.tokenboard-upgrade-staging-${process.pid}`
  const backupDir = `${skillDir}.tokenboard-upgrade-backup-${process.pid}`
  remove(stagingDir, { recursive: true, force: true })
  // A PID-reused leftover at the backup name would fail the swap's first
  // rename. Best-effort: when the removal itself is blocked, the replace
  // reports the real error.
  try {
    remove(backupDir, { recursive: true, force: true })
  } catch (error) {
    log(`cleanup of ${backupDir} failed: ${error?.message ?? error}`)
  }
  copy(collectorSkillDir, stagingDir, { recursive: true, force: true })
  writeCompletionMarker({ stagingDir, mkdir, writeFile })
  replaceDirectory({
    replacementDir: stagingDir,
    collectorDir: skillDir,
    backupDir,
    rename,
    copy,
    remove,
    log
  })
}

function writeCompletionMarker({ stagingDir, mkdir, writeFile }) {
  const markerPath = joinForPlatform(stagingDir, skillCompleteMarkerName)
  mkdir(stagingDir, { recursive: true })
  writeFile(markerPath, `${new Date().toISOString()}\n`, { mode: 0o600 })
}
