//go:build !windows

package state

// refuseReparsePoint is a no-op outside Windows: os.Lstat already reports a
// symbolic link through ModeSymlink there.
func refuseReparsePoint(string) error { return nil }
