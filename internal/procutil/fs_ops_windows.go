//go:build windows

package procutil

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

func isTransientWindowsRemoveErr(err error) bool {
	if err == nil {
		return false
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno == windows.ERROR_ACCESS_DENIED ||
			errno == windows.ERROR_SHARING_VIOLATION ||
			errno == windows.ERROR_LOCK_VIOLATION ||
			errno == windows.ERROR_DIR_NOT_EMPTY
	}
	return false
}

func clearReadOnlySingle(path string) {
	if IsLink(path) {
		return
	}
	if fi, err := os.Lstat(path); err == nil && fi.Mode().Perm()&0o200 == 0 {
		_ = os.Chmod(path, fi.Mode()|0o200)
	}
}

func clearReadOnlyTree(root string) {
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if IsLink(p) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if fi, statErr := os.Lstat(p); statErr == nil && fi.Mode().Perm()&0o200 == 0 {
			_ = os.Chmod(p, fi.Mode()|0o200)
		}
		return nil
	})
}

func removeOS(path string) error {
	err := os.Remove(path)
	if err == nil || os.IsNotExist(err) || !isTransientWindowsRemoveErr(err) {
		return err
	}
	clearReadOnlySingle(path)
	if err = os.Remove(path); err == nil || os.IsNotExist(err) || !isTransientWindowsRemoveErr(err) {
		return err
	}
	for _, d := range renameRetryDelays {
		time.Sleep(d)
		clearReadOnlySingle(path)
		err = os.Remove(path)
		if err == nil || os.IsNotExist(err) || !isTransientWindowsRemoveErr(err) {
			return err
		}
	}
	return err
}

func removeAllOS(path string) error {
	err := os.RemoveAll(path)
	if err == nil || !isTransientWindowsRemoveErr(err) {
		return err
	}
	clearReadOnlyTree(path)
	if err = os.RemoveAll(path); err == nil || !isTransientWindowsRemoveErr(err) {
		return err
	}
	for _, d := range renameRetryDelays {
		time.Sleep(d)
		clearReadOnlyTree(path)
		err = os.RemoveAll(path)
		if err == nil || !isTransientWindowsRemoveErr(err) {
			return err
		}
	}
	return err
}

// RemoveAllInRoot keeps retries and read-only repairs confined to root.
func RemoveAllInRoot(root *os.Root, name string) error {
	err := root.RemoveAll(name)
	if !isTransientWindowsRemoveErr(err) {
		return err
	}
	walkErr := fs.WalkDir(root.FS(), name, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		fi, err := root.Lstat(path)
		if err != nil {
			return err
		}
		if IsLinkInfo(fi) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if fi.Mode().Perm()&0200 == 0 {
			return root.Chmod(path, fi.Mode()|0200)
		}
		return nil
	})
	if walkErr != nil && !isTransientWindowsRemoveErr(walkErr) && !errors.Is(walkErr, fs.ErrNotExist) {
		return walkErr
	}
	for _, delay := range renameRetryDelays {
		time.Sleep(delay)
		err = root.RemoveAll(name)
		if !isTransientWindowsRemoveErr(err) {
			break
		}
	}
	return err
}
