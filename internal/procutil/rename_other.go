//go:build !windows

package procutil

import "os"

// RenameWithRetry wraps os.Rename directly on non-Windows platforms.
func RenameWithRetry(oldpath, newpath string) error {
	return os.Rename(oldpath, newpath)
}
