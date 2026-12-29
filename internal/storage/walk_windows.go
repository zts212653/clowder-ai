//go:build windows

package storage

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

func link(fi os.FileInfo) bool { return IsLink(fi) }

func IsLink(fi os.FileInfo) bool {
	d, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	return !ok || d == nil || d.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

func device(p string, _ os.FileInfo) string           { return strings.ToUpper(filepath.VolumeName(p)) }
func duplicate(_ os.FileInfo, _ map[uint64]bool) bool { return false }
func volume(p string) (Volume, error) {
	v := Volume{Name: filepath.VolumeName(p)}
	root, err := windows.UTF16PtrFromString(v.Name + "\\")
	if err != nil {
		return v, err
	}
	err = windows.GetDiskFreeSpaceEx(root, &v.Free, &v.Total, nil)
	return v, err
}

// EvalSymlinks can leave directory junctions unresolved. Ask Windows for the
// final path of the opened root, including any junctions in its parent chain.
func resolveRoot(p string) (string, error) { return inspectRoot(p, nil) }
func inspectRoot(p string, info *os.FileInfo) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	if info != nil {
		*info, err = f.Stat()
		if err != nil {
			return "", err
		}
	}
	buf := make([]uint16, windows.MAX_PATH)
	for {
		n, err := windows.GetFinalPathNameByHandle(windows.Handle(f.Fd()), &buf[0], uint32(len(buf)), 0)
		if err != nil {
			return "", err
		}
		if int(n) < len(buf) {
			path := windows.UTF16ToString(buf[:n])
			if strings.HasPrefix(path, "\\\\?\\UNC\\") {
				return "\\\\" + path[8:], nil
			}
			return strings.TrimPrefix(path, "\\\\?\\"), nil
		}
		buf = make([]uint16, n+1)
	}
}
