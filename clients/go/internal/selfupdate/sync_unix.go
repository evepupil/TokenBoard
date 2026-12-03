//go:build !windows

package selfupdate

import "os"

// syncDir flushes a directory entry after a rename, so a power loss right
// after the swap cannot leave the new binary unreachable by name.
func syncDir(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
