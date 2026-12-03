//go:build windows

package state

import (
	"fmt"
	"os"
	"syscall"
)

// refuseReparsePoint rejects a state directory that is a Windows reparse
// point. A directory junction carries no ModeSymlink bit through os.Lstat, but
// the file attributes os.Lstat reports do: Sys() returns a
// *syscall.Win32FileAttributeData whose FileAttributes are the ones this Lstat
// saw (the reparse path fills them from GetFileInformationByHandle rather than
// the fast-path attribute query). Node's lstat reports the same shape as a
// link, so both clients refuse it. Reusing that result instead of a second
// GetFileAttributesEx keeps one lookup — the os package applies its long-path
// handling to it, which a raw attribute query bypasses — and leaves no window
// between the guard and the Lstat it guards.
func refuseReparsePoint(info os.FileInfo, dir string) error {
	data, ok := info.Sys().(*syscall.Win32FileAttributeData)
	if !ok {
		// Lstat results always carry this on Windows; refusing rather than
		// guessing keeps an unexpected shaping of FileInfo from disabling the
		// check.
		return fmt.Errorf("state directory %s: file attributes unavailable", dir)
	}
	if data.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("state directory %s must not be a reparse point", dir)
	}
	return nil
}
