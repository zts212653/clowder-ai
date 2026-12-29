//go:build !windows

package storage

import (
	"os"
	"path/filepath"
	"strconv"
	"syscall"

	"golang.org/x/sys/unix"
)

func resolveRoot(p string) (string, error) { return filepath.EvalSymlinks(p) }

func link(fi os.FileInfo) bool { return fi.Mode()&os.ModeSymlink != 0 }

func IsLink(fi os.FileInfo) bool { return link(fi) }
func device(_ string, fi os.FileInfo) string {
	s, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || s == nil {
		return ""
	}
	return strconv.FormatUint(uint64(s.Dev), 10)
}

func duplicate(fi os.FileInfo, seen map[uint64]bool) bool {
	s, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || s == nil {
		return false
	}
	if s.Nlink < 2 {
		return false
	}
	id := uint64(s.Ino)
	if seen[id] {
		return true
	}
	seen[id] = true
	return false
}

func volume(p string) (Volume, error) {
	var s unix.Statfs_t
	if err := unix.Statfs(p, &s); err != nil {
		return Volume{}, err
	}
	// Label the filesystem by its mount point, not the first file scanned.
	fi, err := os.Stat(p)
	if err != nil {
		return Volume{}, err
	}
	for {
		parent := filepath.Dir(p)
		if parent == p {
			break
		}
		info, err := os.Stat(parent)
		if err != nil || device(parent, info) != device(p, fi) {
			break
		}
		p = parent
	}
	return Volume{p, uint64(s.Blocks) * uint64(s.Bsize), uint64(s.Bavail) * uint64(s.Bsize)}, nil
}

func inspectRoot(p string, info *os.FileInfo) (string, error) {
	path, err := resolveRoot(p)
	if err == nil {
		*info, err = os.Lstat(path)
	}
	return path, err
}
