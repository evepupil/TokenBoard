//go:build windows

package state

import (
	"errors"
	"fmt"
	"io/fs"
	"unsafe"

	"golang.org/x/sys/windows"
)

// refuseReparsePoint rejects a state directory that is a reparse point. A
// directory junction carries no ModeSymlink bit through os.Lstat, but the file
// attribute marks it, and Node's lstat (the skill side) reports it as a link —
// so this keeps both clients refusing the same shape.
func refuseReparsePoint(dir string) error {
	pointer, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	var data windows.Win32FileAttributeData
	if err := windows.GetFileAttributesEx(
		pointer,
		windows.GetFileExInfoStandard,
		(*byte)(unsafe.Pointer(&data)),
	); err != nil {
		// Only a path that does not exist yet has no reparse attribute, and
		// MkdirAll creates it. Every other error (ERROR_SHARING_VIOLATION,
		// ERROR_ACCESS_DENIED, …) leaves the attribute unknown; treating that
		// as "not a reparse point" would let a junction through the check this
		// function exists to enforce, so those fail closed instead.
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
			errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			return nil
		}
		return fmt.Errorf("state directory %s: inspect reparse attribute: %w", dir, err)
	}
	if data.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("state directory %s must not be a reparse point", dir)
	}
	return nil
}
