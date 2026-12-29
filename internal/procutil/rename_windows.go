//go:build windows

package procutil

import (
	"errors"
	"os"
	"syscall"
	"time"
)

const (
	winErrAccessDenied     syscall.Errno = 5
	winErrSharingViolation syscall.Errno = 32
	winErrLockViolation    syscall.Errno = 33
)

var renameRetryDelays = []time.Duration{
	25 * time.Millisecond,
	50 * time.Millisecond,
	100 * time.Millisecond,
	150 * time.Millisecond,
	200 * time.Millisecond,
}

func isTransientWindowsRenameErr(err error) bool {
	if err == nil {
		return false
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno == winErrAccessDenied || errno == winErrSharingViolation || errno == winErrLockViolation
	}
	return false
}

// RenameWithRetry wraps os.Rename with short backoff retries on Windows for transient
// sharing/access locks caused by antivirus scanners, search indexers, or concurrent readers.
func RenameWithRetry(oldpath, newpath string) error {
	err := os.Rename(oldpath, newpath)
	if !isTransientWindowsRenameErr(err) {
		return err
	}
	for _, d := range renameRetryDelays {
		time.Sleep(d)
		err = os.Rename(oldpath, newpath)
		if !isTransientWindowsRenameErr(err) {
			return err
		}
	}
	return err
}

// ReadFile wraps os.ReadFile with short backoff retries on Windows so lock-free readers
// never see transient ACCESS_DENIED / SHARING_VIOLATION while WriteFileAtomic renames path.
func ReadFile(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if !isTransientWindowsRenameErr(err) {
		return data, err
	}
	for _, d := range renameRetryDelays {
		time.Sleep(d)
		data, err = os.ReadFile(path)
		if !isTransientWindowsRenameErr(err) {
			return data, err
		}
	}
	return data, err
}
