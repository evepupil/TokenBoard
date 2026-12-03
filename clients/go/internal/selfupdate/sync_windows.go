//go:build windows

package selfupdate

// syncDir is a no-op on Windows: os.File has no directory fsync there, and the
// per-file sync in writeExecutable is the strongest guarantee the platform
// offers through the standard library.
func syncDir(string) error { return nil }
