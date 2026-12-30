import { renameSync } from 'node:fs'

// Atomic-rename writer with bounded retries for the transient Windows busy
// errors. A scanner or backup tool can hold a freshly written file long
// enough for rename to answer EPERM or EBUSY, and a short backoff clears it.
//
// Same-source twin of the private `renameWithRetry` in `client-binary.mjs`
// (itself the synchronous twin of the Go client's internal/renameatomic).
// That copy serves the binary-swap recovery path; this module serves the
// credential files (`config.mjs` writeConfig, `device-link.mjs` store write),
// where losing the rename meant losing a paired token whose pairing code is
// already burned — so the retry belongs here even though the delay schedule
// is deliberately identical. Keep the two in step when either changes.
export const renameRetryDelaysMs = [50, 150, 400]

export function isBusyRenameError(error) {
  return error?.code === 'EPERM' || error?.code === 'EBUSY'
}

export function renameWithRetry(from, to, renameFn = renameSync) {
  try {
    renameFn(from, to)
    return
  } catch (error) {
    if (!isBusyRenameError(error)) throw error
    let lastError = error
    for (const delayMs of renameRetryDelaysMs) {
      sleepSync(delayMs)
      try {
        renameFn(from, to)
        return
      } catch (retryError) {
        if (!isBusyRenameError(retryError)) throw retryError
        lastError = retryError
      }
    }
    throw lastError
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms))
}
