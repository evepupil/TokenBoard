//go:build !windows

package state

import "os"

// refuseReparsePoint is a no-op outside Windows: os.Lstat already reports a
// symbolic link through ModeSymlink there.
func refuseReparsePoint(os.FileInfo, string) error { return nil }
