import { join, resolve, win32 as windowsPath } from 'node:path'
import { cpSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { scrubbedChildEnv } from './child-env.mjs'
import { errorMessage } from './error-message.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
export { errorMessage }

// A scheduled upgrade's stdout/stderr are the log files themselves, so a child process that
// inherits them writes straight into a file that outlives the terminal. Capture instead and
// forward to the same stream through the credential redaction the parent's own log lines go
// through, so a git error echoing `https://user:token@host/…` does not land in the log with
// the credential intact. stdout is only forwarded where it was user-facing before; capture-only
// callers (`git-ensure-default-branch`) keep using that output as data.
const childOutputMaxBuffer = 64 * 1024 * 1024

// A scheduled upgrade runs while sync.lock is held. git hooks and credential
// helpers can hang, and pnpm/curl can stall on a network that never times out;
// without a wall-clock bound the lock would stay wedged until the process is
// killed. Ten minutes is far beyond any local fetch or install step, and the
// Go self-update gives its own children the same class of bound.
const childProcessTimeoutMs = 10 * 60 * 1000

function spawnRedacted(runtime, command, args, { forwardStdout = true, stdio, ...options } = {}) {
  const result = runtime.spawn(command, args, {
    timeout: childProcessTimeoutMs,
    ...options,
    // These children are third-party code paths: `git clone`/`fetch` runs
    // credential helpers and hooks, and `pnpm install` runs dependency
    // lifecycle scripts. The parent may carry an upload token or a pairing
    // code in its environment (exporting them is a documented setup usage);
    // neither belongs in this child.
    env: scrubbedChildEnv(options.env ?? process.env),
    // stdin stays on the parent's stream by default, but a capture-only caller reads the
    // child's stdout as data: a git credential helper that prompts on stdin would otherwise
    // read the operator's terminal and hang instead of failing on EOF.
    stdio: stdio ?? ['inherit', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: childOutputMaxBuffer
  })
  if (forwardStdout) forwardCapturedOutput(process.stdout, result.stdout)
  forwardCapturedOutput(process.stderr, result.stderr)
  // A spawn that fails outright (ENOENT) or is killed for exceeding `maxBuffer` (ENOBUFS)
  // reports `status: null`; without this the caller would report a bare "exit code 1" and the
  // real cause — and the diagnostic output, truncated at `childOutputMaxBuffer` — would be lost.
  if (result.error || result.signal) {
    throw spawnFailure(command, result)
  }
  return result
}

function spawnFailure(command, result) {
  if (result.error?.code === 'ENOBUFS') {
    return new Error(`${command} produced more than ${childOutputMaxBuffer} bytes of output and was stopped`)
  }
  if (result.error?.code === 'ETIMEDOUT') {
    return new Error(`${command} did not finish within ${childProcessTimeoutMs}ms and was stopped`)
  }
  if (result.error) {
    return new Error(`${command} failed to start: ${errorMessage(result.error)}`)
  }
  return new Error(`${command} was terminated by ${result.signal}`)
}

function forwardCapturedOutput(stream, text) {
  const message = String(text ?? '').replace(/\r?\n$/, '')
  if (message) stream.write(`${redactUrlCredentials(message)}\n`)
}

export function runStep(step, runtime) {
  if (step.command === 'remove') {
    const { bestEffort, ...removeOptions } = step.options ?? {}
    if (bestEffort) {
      // Leftover-state cleanup must never fail the operation that completed:
      // Windows antivirus or the indexer can hold a file for a moment.
      try {
        runtime.remove(step.args[0], removeOptions)
      } catch (error) {
        runtime.log?.(`cleanup of ${step.args[0]} failed: ${errorMessage(error)}`)
      }
      return
    }
    runtime.remove(step.args[0], step.options)
    return
  }

  if (step.command === 'copy') {
    runtime.copy(step.args[0], step.args[1], step.options)
    return
  }

  if (step.command === 'mark-skill-complete') {
    // Written after the staging copy and before the swap: the presence of this
    // file is what lets the launcher trust a *leftover* staging directory after
    // an interrupted swap. A staging without it is never promoted. Through the
    // injected fs like every other step, so a caller stubbing the filesystem does
    // not get a real directory written into the source tree.
    ;(runtime.mkdir || mkdirSync)(step.args[0], { recursive: true })
    ;(runtime.writeFile || writeFileSync)(
      join(step.args[0], '.tokenboard-skill-complete'),
      `${new Date().toISOString()}\n`,
      {
        mode: 0o600
      }
    )
    return
  }

  if (step.command === 'replace') {
    const swap = () =>
      replaceDirectory({
        replacementDir: step.args[0],
        collectorDir: step.args[1],
        backupDir: step.args[2],
        rename: runtime.rename,
        copy: runtime.copy,
        remove: runtime.remove,
        log: runtime.log,
        keepBackup: step.options?.keepBackup === true
      })
    // A skill-directory swap marks its step `swapLock` so it runs under the same
    // lock the launcher's recovery takes: a launcher must never restore a backup
    // in the middle of the two renames this step performs.
    if (step.options?.swapLock) {
      runtime.withSwapLock(swap)
      return
    }
    swap()
    return
  }

  if (step.command === 'git-ensure-default-branch') {
    ensureDefaultBranch(step, runtime)
    return
  }

  if (step.command === 'git-fetch-branch-or-ref') {
    fetchBranchOrRef(step, runtime)
    return
  }

  if (step.command === 'git-anchor-head') {
    anchorHead(step, runtime)
    return
  }

  const result = spawnRedacted(runtime, step.command, step.args, {
    shell: runtime.platform === 'win32' && step.command.endsWith('.cmd'),
    ...step.options
  })
  if (result.status !== 0) {
    throw new Error(`${step.command} failed with exit code ${result.status ?? 1}`)
  }
}

// Windows briefly holds directory handles (antivirus, search indexer, an open
// Explorer window), so a single rename can fail with EPERM on a directory no
// process obviously uses. Retrying is the documented remedy; the delays match
// client-binary.mjs so both install paths behave the same.
const busyRenameRetryDelaysMs = [50, 150, 400]

function renameWithBusyRetry(rename, source, destination) {
  let attempt = 0
  for (;;) {
    try {
      rename(source, destination)
      return
    } catch (error) {
      const retryable = error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY')
      if (!retryable || attempt >= busyRenameRetryDelaysMs.length) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, busyRenameRetryDelaysMs[attempt])
      attempt += 1
    }
  }
}

export function movePath(source, destination, { rename = renameSync, copy = cpSync, remove = rmSync } = {}) {
  try {
    renameWithBusyRetry(rename, source, destination)
    return
  } catch (error) {
    if (!error || error.code !== 'EXDEV') throw error
  }

  let destinationCreated = false
  try {
    destinationCreated = true
    copy(source, destination, { recursive: true, force: true, verbatimSymlinks: true })
    remove(source, { recursive: true, force: true })
  } catch (error) {
    if (destinationCreated) {
      try {
        remove(destination, { recursive: true, force: true })
      } catch (cleanupError) {
        throw new Error(`${errorMessage(error)}; copied destination cleanup failed: ${errorMessage(cleanupError)}`, {
          cause: error
        })
      }
    }
    throw error
  }
}

export function replaceDirectory({
  replacementDir,
  collectorDir,
  backupDir,
  rename = renameSync,
  copy = cpSync,
  remove = rmSync,
  log = () => {},
  // Windows callers keep the old tree until a post-swap install has relinked
  // the new one (pnpm junctions carry absolute targets); the caller then
  // removes the backup itself after that step succeeds.
  keepBackup = false
}) {
  let backupCreated = false
  let replacementInstalled = false

  try {
    try {
      movePath(collectorDir, backupDir, { rename, copy, remove })
      backupCreated = true
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }

    movePath(replacementDir, collectorDir, { rename, copy, remove })
    replacementInstalled = true
  } catch (error) {
    const rollbackErrors = []
    if (replacementInstalled || backupCreated) {
      try {
        remove(collectorDir, { recursive: true, force: true })
      } catch (cleanupError) {
        rollbackErrors.push(`failed to remove incomplete collector: ${errorMessage(cleanupError)}`)
      }
    }
    if (backupCreated) {
      try {
        movePath(backupDir, collectorDir, { rename, copy, remove })
      } catch (restoreError) {
        rollbackErrors.push(`existing collector restore failed: ${errorMessage(restoreError)}`)
      }
    }
    if (rollbackErrors.length > 0) {
      throw new Error(`${errorMessage(error)}; ${rollbackErrors.join('; ')}`, { cause: error })
    }
    throw error
  }

  if (backupCreated && !keepBackup) {
    try {
      remove(backupDir, { recursive: true, force: true })
    } catch (cleanupError) {
      log(`TokenBoard collector upgraded, but old checkout cleanup failed: ${errorMessage(cleanupError)}`)
    }
  }
}

// A TokenBoard skill tree always carries SKILL.md at its root. The skill swap
// replaces its target wholesale and deletes the backup once it succeeds, so a
// target that cannot be a skill tree must be refused before anything moves: a
// misconfigured TOKENBOARD_SKILL_DIR / --skill-dir (an export pointing at
// ~/.codex, say) would otherwise have that directory replaced and its previous
// contents deleted.
export function assertReplaceableSkillDir(skillDir, { readDir = readdirSync } = {}) {
  let entries
  try {
    entries = readDir(skillDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return // first install: nothing to replace
    if (error?.code === 'ENOTDIR') {
      throw new Error(
        `Refusing to replace ${skillDir} as a TokenBoard skill tree: not a directory. ` +
          'Remove the file or point --skill-dir / TOKENBOARD_SKILL_DIR at the real skill tree.'
      )
    }
    throw error
  }
  if (entries.length === 0 || entries.includes('SKILL.md')) return
  throw new Error(
    `Refusing to replace ${skillDir} as a TokenBoard skill tree: the directory is not empty and has no SKILL.md. ` +
      'If this is a damaged TokenBoard skill tree, remove it (or run `tokenboard self-update skill`) so the upgrade can install a fresh copy; ' +
      'if it is an unrelated directory, point --skill-dir / TOKENBOARD_SKILL_DIR at the real skill tree instead.'
  )
}

export function escapePowerShellSingleQuoted(value) {
  return String(value).replaceAll("'", "''")
}

export function samePath(leftPath, rightPath, platform = process.platform) {
  const pathApi = platform === 'win32' ? windowsPath : { resolve }
  const left = pathApi.resolve(String(leftPath))
  const right = pathApi.resolve(String(rightPath))
  if (left === right) return true

  // Existing paths can be compared by filesystem identity. This handles
  // symlinks and macOS volumes whose case-sensitivity differs from the host
  // default without treating two distinct case-sensitive paths as aliases.
  try {
    const leftStat = statSync(left)
    const rightStat = statSync(right)
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino
  } catch {
    // A path which is about to be created may not exist yet. Windows and the
    // default macOS filesystem are case-insensitive, so retain a conservative
    // lexical fallback for those platforms to protect the config directory.
    if (platform === 'win32' || platform === 'darwin') {
      return left.toLowerCase() === right.toLowerCase()
    }
    return false
  }
}

// A ref that names a default branch is not a source pin. The deployed install
// page ships TOKENBOARD_COLLECTOR_REF=master, so every official install prompt
// carries `--repo-ref master`; treating that as an explicit choice would force
// those installs onto the git client and keep the binary migration off for
// good.
const defaultBranchRefs = new Set(['master', 'main'])

export function isDefaultBranchRef(repoRef) {
  return typeof repoRef === 'string' && defaultBranchRefs.has(repoRef)
}

// A repo mirror that differs from the project default, or a pinned ref, is an
// explicit source choice wherever it comes from (recorded config, this run's
// flags, or the environment). The GA binary default would silently drop it, so
// the client-type resolvers keep the checkout path for it.
export function hasPinnedSource({ repoUrl, repoRef } = {}, defaultRepoUrl) {
  const pinnedRef = Boolean(repoRef) && !isDefaultBranchRef(repoRef)
  return (typeof repoUrl === 'string' && repoUrl !== '' && repoUrl !== defaultRepoUrl) || pinnedRef
}

export function corepackCommand(platform) {
  return platform === 'win32' ? 'corepack.cmd' : 'corepack'
}

export function buildCloneSteps({ repoUrl, repoRef, dir }) {
  if (!repoRef) {
    return [{ command: 'git', args: ['clone', '--depth', '1', repoUrl, dir], options: {} }]
  }

  return [
    { command: 'git', args: ['clone', '--depth', '1', '--no-checkout', repoUrl, dir], options: {} },
    ...buildFetchAndCheckoutRefSteps({ dir, repoRef })
  ]
}

export function buildFetchAndCheckoutRefSteps({ dir, repoRef, pinLocalHead = false }) {
  if (!repoRef) return []

  const normalizedRef = normalizeRepoRef(repoRef)
  if (normalizedRef.kind === 'branch') {
    return [
      {
        command: 'git',
        args: ['fetch', '--depth', '1', 'origin', `refs/heads/${normalizedRef.name}`],
        options: { cwd: dir }
      },
      // `checkout -B` force-moves the current branch to FETCH_HEAD. A clean
      // worktree can still hold local commits that are not on the remote;
      // without an anchor they would lose their branch reference and be
      // reachable only through the reflog. The anchor step is a no-op when
      // HEAD is unborn (a fresh clone).
      ...(pinLocalHead ? [{ command: 'git-anchor-head', args: [normalizedRef.name], options: { cwd: dir } }] : []),
      { command: 'git', args: ['checkout', '-B', normalizedRef.name, 'FETCH_HEAD'], options: { cwd: dir } },
      { command: 'git', args: ['config', `branch.${normalizedRef.name}.remote`, 'origin'], options: { cwd: dir } },
      {
        command: 'git',
        args: ['config', `branch.${normalizedRef.name}.merge`, `refs/heads/${normalizedRef.name}`],
        options: { cwd: dir }
      }
    ]
  }

  if (normalizedRef.kind === 'branch-or-ref') {
    return [{ command: 'git-fetch-branch-or-ref', args: [normalizedRef.name], options: { cwd: dir } }]
  }

  return [
    { command: 'git', args: ['fetch', '--depth', '1', 'origin', normalizedRef.name], options: { cwd: dir } },
    { command: 'git', args: ['checkout', 'FETCH_HEAD'], options: { cwd: dir } }
  ]
}

export function buildDefaultBranchPullSteps({ dir }) {
  return [
    { command: 'git-ensure-default-branch', args: [], options: { cwd: dir } },
    { command: 'git', args: ['pull', '--ff-only'], options: { cwd: dir } }
  ]
}

function ensureDefaultBranch(step, runtime) {
  const defaultBranch = resolveOriginDefaultBranch(runtime, step.options)
  fetchOriginDefaultBranch(runtime, defaultBranch, step.options)
  runGit(runtime, ['remote', 'set-head', 'origin', '--auto'], step.options)

  const fullRef = runGitCapture(runtime, ['symbolic-ref', 'refs/remotes/origin/HEAD'], step.options).trim()
  // Full-ref check, not --short: --short abbreviates a local branch named
  // origin/x to "origin/x", which must not be mistaken for a remote branch.
  if (!fullRef.startsWith('refs/remotes/origin/') || fullRef === 'refs/remotes/origin/') {
    throw new Error(`Unable to resolve origin default branch: ${fullRef || '(empty)'}`)
  }

  const branchName = fullRef.slice('refs/remotes/origin/'.length)
  const remoteBranch = `origin/${branchName}`
  const currentBranch = runGitCapture(runtime, ['branch', '--show-current'], step.options).trim()
  if (currentBranch !== branchName) {
    checkoutDefaultBranch(runtime, branchName, remoteBranch, step.options)
  }
  configureBranchTracking(runtime, branchName, step.options)
}

function resolveOriginDefaultBranch(runtime, options) {
  const output = runGitCapture(runtime, ['ls-remote', '--symref', 'origin', 'HEAD'], options)
  const headLine = output.split(/\r?\n/).find((line) => line.startsWith('ref: refs/heads/') && line.endsWith('\tHEAD'))
  if (!headLine) {
    throw new Error('Unable to resolve origin default branch from remote HEAD')
  }

  return headLine.slice('ref: refs/heads/'.length, -'\tHEAD'.length)
}

function fetchOriginDefaultBranch(runtime, branchName, options) {
  runGit(runtime, ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], options)
  runGit(runtime, ['fetch', 'origin', `+refs/heads/${branchName}:refs/remotes/origin/${branchName}`], options)
}

function checkoutDefaultBranch(runtime, branchName, remoteBranch, options) {
  const localBranch = spawnRedacted(runtime, 'git', ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
    stdio: 'ignore',
    shell: false,
    ...options
  })
  if (localBranch.status === 0) {
    runGit(runtime, ['checkout', branchName], options)
    return
  }

  runGit(runtime, ['checkout', '-B', branchName, remoteBranch], options)
}

function fetchBranchOrRef(step, runtime) {
  const ref = String(step.args[0] ?? '')
  const branchFetch = spawnRedacted(runtime, 'git', ['fetch', '--depth', '1', 'origin', `refs/heads/${ref}`], {
    stdio: 'ignore',
    shell: false,
    ...step.options
  })
  if (branchFetch.status === 0) {
    anchorHead({ args: [ref], options: step.options }, runtime)
    runGit(runtime, ['checkout', '-B', ref, 'FETCH_HEAD'], step.options)
    configureBranchTracking(runtime, ref, step.options)
    return
  }

  runGit(runtime, ['fetch', '--depth', '1', 'origin', ref], step.options)
  runGit(runtime, ['checkout', 'FETCH_HEAD'], step.options)
}

// anchorHead keeps the current tip under a dedicated ref before a
// `checkout -B` moves the branch to the fetched commit. The upgrade still
// follows the feed (the fetch is shallow, so ahead/behind cannot be computed
// reliably), but local commits in a clean checkout — a fork with unpushed
// work, a development clone — stay reachable by name instead of only through
// the reflog. An unborn HEAD (a fresh clone) has nothing to anchor and is left
// alone; failures to anchor never block the upgrade itself.
function anchorHead(step, runtime) {
  const head = spawnRedacted(runtime, 'git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    forwardStdout: false,
    stdio: ['ignore', 'ignore', 'ignore'],
    shell: false,
    ...step.options
  })
  if (head.status !== 0) {
    return
  }
  const now = typeof runtime.now === 'function' ? runtime.now() : new Date()
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  const ref = `refs/tokenboard/pre-upgrade/${stamp}`
  const anchored = spawnRedacted(runtime, 'git', ['update-ref', ref, 'HEAD'], {
    forwardStdout: false,
    stdio: ['ignore', 'ignore', 'ignore'],
    shell: false,
    ...step.options
  })
  // The anchor exists so a clean-but-unpushed local tip survives the
  // checkout -B. If it could not be written (a held ref lock, a read-only
  // object store), moving the branch would lose the very commits this step
  // preserves, so the upgrade stops here instead.
  if (anchored.status !== 0) {
    throw new Error(`git update-ref ${ref} failed with exit code ${anchored.status ?? 1}`)
  }
  if (typeof runtime.log === 'function') {
    runtime.log(`TokenBoard anchored the pre-upgrade tip at ${ref}`)
  }
  pruneAnchors(runtime, step.options)
}

// The anchor refs accumulate one per upgrade and are never read by the suite;
// their job is keeping a recently moved branch tip reachable by name. Retain
// the newest few so a fresh anchor cannot grow the ref database forever, and
// treat the cleanup as best-effort: the anchor itself is already written.
const anchorRetentionLimit = 20

function pruneAnchors(runtime, options) {
  let listed
  try {
    listed = spawnRedacted(runtime, 'git', ['for-each-ref', '--format=%(refname)', 'refs/tokenboard/pre-upgrade/'], {
      forwardStdout: false,
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: false,
      ...options
    })
  } catch {
    return
  }
  if (listed.status !== 0) return
  const refs = String(listed.stdout ?? '')
    .split(/\r?\n/)
    .filter(Boolean)
    .sort()
  if (refs.length <= anchorRetentionLimit) return
  for (const stale of refs.slice(0, refs.length - anchorRetentionLimit)) {
    try {
      spawnRedacted(runtime, 'git', ['update-ref', '-d', stale], {
        forwardStdout: false,
        stdio: ['ignore', 'ignore', 'ignore'],
        shell: false,
        ...options
      })
    } catch {
      // Best-effort: a failed prune only leaves one more reachable tip.
    }
  }
}

function configureBranchTracking(runtime, branchName, options) {
  runGit(runtime, ['config', `branch.${branchName}.remote`, 'origin'], options)
  runGit(runtime, ['config', `branch.${branchName}.merge`, `refs/heads/${branchName}`], options)
}

function runGit(runtime, args, options) {
  const result = spawnRedacted(runtime, 'git', args, options)
  if (result.status !== 0) {
    throw new Error(`git failed with exit code ${result.status ?? 1}`)
  }
}

function runGitCapture(runtime, args, options) {
  const result = spawnRedacted(runtime, 'git', args, {
    forwardStdout: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options
  })
  if (result.status !== 0) {
    throw new Error(`git failed with exit code ${result.status ?? 1}`)
  }
  return String(result.stdout ?? '')
}

function normalizeRepoRef(repoRef) {
  const ref = String(repoRef)
  if (ref.startsWith('refs/heads/')) return { kind: 'branch', name: ref.slice('refs/heads/'.length) }
  if (ref.startsWith('refs/')) return { kind: 'ref', name: ref }
  return { kind: 'branch-or-ref', name: ref }
}

export function joinForPlatform(base, first, second) {
  const separator = String(base).includes('\\') ? '\\' : '/'
  return [String(base).replace(/[\\/]$/, ''), first, second]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join(separator)
}
