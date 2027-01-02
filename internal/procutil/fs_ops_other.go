//go:build !windows

package procutil

import (
	"errors"
	"io/fs"
	"os"
)

func removeOS(path string) error {
	return os.Remove(path)
}

func removeAllOS(path string) error {
	return os.RemoveAll(path)
}

// RemoveAllInRoot removes name within root, repairing read-only modes on
// non-symlink entries (such as Go module cache 0555 directories) if initial
// removal fails with permission denied.
func RemoveAllInRoot(root *os.Root, name string) error {
	err := root.RemoveAll(name)
	if err == nil || !errors.Is(err, fs.ErrPermission) {
		return err
	}
	if !chmodWritableInRoot(root, name) {
		return err
	}
	_ = fs.WalkDir(root.FS(), name, func(p string, d fs.DirEntry, _ error) error {
		if !chmodWritableInRoot(root, p) && d != nil && d.IsDir() {
			return fs.SkipDir
		}
		return nil
	})
	return root.RemoveAll(name)
}

// chmodWritableInRoot adds owner write/traverse bits on a non-symlink entry inside root.
// Returns true if the entry is a non-symlink directory that may contain children.
func chmodWritableInRoot(root *os.Root, name string) bool {
	fi, err := root.Lstat(name)
	if err != nil || IsLinkInfo(fi) {
		return false
	}
	if fi.IsDir() {
		if fi.Mode().Perm()&0o700 != 0o700 {
			_ = root.Chmod(name, fi.Mode().Perm()|0o700)
		}
		return true
	}
	if fi.Mode().Perm()&0o200 == 0 {
		_ = root.Chmod(name, fi.Mode().Perm()|0o200)
	}
	return false
}
