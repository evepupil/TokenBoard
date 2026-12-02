//go:build windows

package state

import (
	"fmt"
	"os"
	"syscall"
)

// refuseReparsePoint rejects a state directory that is a Windows reparse
// point. A directory junction carries no ModeSymlink bit through os.Lstat, but
// the file attributes os.Lstat already returned mark it — os.fileStat keeps the
// Win32FileAttributeData it was built from and Sys hands it back — and Node's
// lstat reports the same shape as a link, so both clients refuse it. Reusing
// that result instead of a second GetFileAttributesEx keeps one lookup: the os
// package applies its long-path handling to that call, which a raw attribute
// query bypasses, and there is no window between the guard and the Lstat it
// guards.
func refuseReparsePoint(info os.FileInfo, dir string) error {
	data, ok := info.Sys().(*syscall.Win32FileAttributeData)
	if !ok {
		// Lstat results always carry these on Windows; refusing rather than
		// guessing keeps an unexpected shaping of FileInfo from disabling the
		// check.
		return fmt.Errorf("state directory %s: file attributes unavailable", dir)
	}
	if data.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("state directory %s must not be a reparse point", dir)
	}
	return nil
}
