//go:build !windows

package procutil

import (
	"io/fs"
	"os"
)

func linkDirWithSymlink(target, linkPath string, symlinkFn func(oldname, newname string) error) error {
	return symlinkFn(target, linkPath)
}

func linkFileWithSymlink(target, linkPath string, symlinkFn func(oldname, newname string) error) error {
	return symlinkFn(target, linkPath)
}

func readLinkFromInfo(path string, fi fs.FileInfo) (string, bool) {
	if fi.Mode()&os.ModeSymlink == 0 {
		return "", false
	}
	target, err := os.Readlink(path)
	if err != nil {
		return "", true
	}
	return target, true
}

func isLinkFileInfo(fi fs.FileInfo) bool {
	return fi.Mode()&os.ModeSymlink != 0
}

func dirEntryIsDirOS(string, fs.DirEntry) bool {
	return false
}

func isWindowsSymlinkPrivilegeErr(error) bool {
	return false
}
