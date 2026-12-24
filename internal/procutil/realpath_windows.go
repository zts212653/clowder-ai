//go:build windows

package procutil

import (
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

func evalPathOS(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", &os.PathError{Op: "evalpath", Path: p, Err: err}
	}
	if IsUNCOrDevicePath(abs) {
		return "", &os.PathError{Op: "evalpath", Path: p, Err: os.ErrPermission}
	}

	h, err := openFinalPathHandle(abs)
	if err != nil {
		return "", &os.PathError{Op: "evalpath", Path: p, Err: err}
	}
	defer windows.CloseHandle(h)

	buf := make([]uint16, windows.MAX_PATH)
	for {
		n, err := windows.GetFinalPathNameByHandle(h, &buf[0], uint32(len(buf)), 0)
		if err != nil {
			return "", &os.PathError{Op: "evalpath", Path: p, Err: err}
		}
		if int(n) < len(buf) {
			return filepath.Clean(stripWindowsFinalPathPrefix(windows.UTF16ToString(buf[:n]))), nil
		}
		buf = make([]uint16, n+1)
	}
}

func openFinalPathHandle(abs string) (windows.Handle, error) {
	open := func(target string) (windows.Handle, error) {
		p16, err := windows.UTF16PtrFromString(target)
		if err != nil {
			return 0, err
		}
		return windows.CreateFile(
			p16,
			windows.FILE_READ_ATTRIBUTES,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
			nil,
			windows.OPEN_EXISTING,
			windows.FILE_FLAG_BACKUP_SEMANTICS,
			0,
		)
	}

	h, err := open(abs)
	if err == nil {
		return h, nil
	}
	if len(abs) >= 248 && hasWindowsDriveRootPrefix(abs) &&
		(errors.Is(err, windows.ERROR_PATH_NOT_FOUND) || errors.Is(err, windows.ERROR_FILENAME_EXCED_RANGE)) {
		if h2, err2 := open(`\\?\` + filepath.Clean(abs)); err2 == nil {
			return h2, nil
		}
	}
	return 0, err
}
