//go:build !windows

package selfupdate

import (
	"errors"
	"os"
	"syscall"
)

// syncDir flushes a directory entry after a rename, so a power loss right
// after the swap cannot leave the new binary unreachable by name.
func syncDir(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	err = dir.Sync()
	// Directory fsync is best-effort: network filesystems (SMB, NFS) and some
	// FUSE mounts reject it with EINVAL/ENOTSUP although the rename itself is
	// durable on the server. Failing the whole swap there would block skill
	// updates on those homes permanently, which is worse than a guarantee the
	// filesystem cannot provide anyway.
	if errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.EOPNOTSUPP) {
		return nil
	}
	return err
}
