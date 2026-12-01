// Package renameatomic ports packages/collector/src/rename-atomic.ts: an atomic
// write lands via rename, and on Windows a concurrent opener (OneDrive, Defender,
// a backup tool) can hold the destination just long enough for rename to fail
// with EPERM or EBUSY. Those errors are transient, so a short backoff retries
// them instead of failing the state write the whole sync depends on.
package renameatomic

import (
	"os"
	"time"
)

// Delays mirror the TS implementation; each is applied before the retry it
// precedes, so a collision released in milliseconds never fails the write.
var Delays = []time.Duration{50 * time.Millisecond, 150 * time.Millisecond, 400 * time.Millisecond}

// renameFunc is the seam the retry tests inject through, mirroring the TS
// `renameFn` parameter. Production always renames for real.
var renameFunc = os.Rename

// Rename renames tempPath to destinationPath, retrying only the transient
// busy-handle errors. Any other error is returned unchanged on the first try.
func Rename(tempPath, destinationPath string) error {
	err := renameFunc(tempPath, destinationPath)
	if !IsBusy(err) {
		return err
	}
	for _, delay := range Delays {
		time.Sleep(delay)
		retryErr := renameFunc(tempPath, destinationPath)
		if retryErr == nil {
			return nil
		}
		if !IsBusy(retryErr) {
			return retryErr
		}
		err = retryErr
	}
	return err
}

// removeFunc is the seam the retry tests inject through, mirroring renameFunc.
var removeFunc = os.Remove

// Remove deletes path, retrying only the transient busy-handle errors the same
// way Rename does. The callers are state-file cleanups (the upload backoff
// record): a file Defender or OneDrive holds open for a few milliseconds must
// not fail the cleanup a successful upload depends on, because the leftover
// failure count would pause the source on its next error.
func Remove(path string) error {
	err := removeFunc(path)
	if err == nil || !IsBusy(err) {
		return err
	}
	for _, delay := range Delays {
		time.Sleep(delay)
		retryErr := removeFunc(path)
		if retryErr == nil {
			return nil
		}
		if os.IsNotExist(retryErr) {
			// The goal is the file being gone; another process got there first.
			return nil
		}
		if !IsBusy(retryErr) {
			return retryErr
		}
		err = retryErr
	}
	return err
}
