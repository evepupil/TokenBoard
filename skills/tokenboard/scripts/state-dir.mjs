import { lstatSync } from 'node:fs'
import { cleanStateDirPath } from './config.mjs'

// assertStateDirNotSymlink refuses a state directory that resolves through a symlink, before
// an entrypoint creates it or writes its own lock. The self-update entrypoints take
// `self-update.lock` before any sync runs, so sync.mjs's guard has not fired yet when they
// first touch the directory; a `link/` or `link/.` state directory would otherwise put the lock
// in the link target. The probe is cleaned the way Go's filepath.Clean cleans it — those two
// shapes both resolve through the final link — mirroring state.EnsurePrivateDir. A missing
// directory is fine here: the caller's mkdir creates it, and it cannot be a link yet.
export function assertStateDirNotSymlink(stateDir, { lstat = lstatSync } = {}) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new Error('TokenBoard state directory is required')
  }
  const probe = cleanStateDirPath(stateDir.trim())
  let info
  try {
    info = lstat(probe)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (info.isSymbolicLink()) {
    throw new Error(`TokenBoard state directory must not be a symbolic link: ${stateDir}`)
  }
  if (typeof info.isDirectory === 'function' && !info.isDirectory()) {
    throw new Error(`TokenBoard state directory is not a directory: ${stateDir}`)
  }
}
