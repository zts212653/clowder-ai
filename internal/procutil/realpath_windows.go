//go:build windows

package procutil

import (
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

const (
	winVolumeNameDOS uint32 = 0x0
	winVolumeNameNT  uint32 = 0x2
)

// Test hooks for exercising the unregistered-volume fallback entry path with real
// Windows handles and files when WinFsp/SSHFS is unavailable on the host.
var (
	windowsFinalPathByHandle = finalPathByHandle
	windowsVolumeReadLink    = ReadLink
)

func evalPathOS(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", &os.PathError{Op: "evalpath", Path: p, Err: err}
	}
	if IsUNCOrDevicePath(abs) {
		return "", &os.PathError{Op: "evalpath", Path: p, Err: os.ErrPermission}
	}

	h, err := openFinalPathHandle(abs, false)
	if err != nil {
		return "", &os.PathError{Op: "evalpath", Path: p, Err: err}
	}
	defer windows.CloseHandle(h)

	raw, dosErr := windowsFinalPathByHandle(h, winVolumeNameDOS)
	var cleaned string
	if dosErr == nil {
		cleaned = filepath.Clean(stripWindowsFinalPathPrefix(raw))
		if !isWindowsVolumeGUIDPath(cleaned) {
			return cleaned, nil
		}
	} else if !isUnrecognizedVolumeFinalPathErr(dosErr) {
		return "", &os.PathError{Op: "evalpath", Path: p, Err: dosErr}
	}

	if targetNT, ntErr := windowsFinalPathByHandle(h, winVolumeNameNT); ntErr == nil {
		if resolved, rErr := resolveWindowsVolumePath(abs, targetNT, 0, windowsVolumeOps()); rErr == nil {
			return filepath.Clean(resolved), nil
		} else if errors.Is(rErr, os.ErrPermission) {
			return "", &os.PathError{Op: "evalpath", Path: p, Err: os.ErrPermission}
		}
	}
	if dosErr == nil {
		return cleaned, nil
	}
	return "", &os.PathError{Op: "evalpath", Path: p, Err: dosErr}
}

func isUnrecognizedVolumeFinalPathErr(err error) bool {
	return errors.Is(err, windows.ERROR_UNRECOGNIZED_VOLUME) ||
		errors.Is(err, windows.ERROR_INVALID_FUNCTION) ||
		errors.Is(err, windows.ERROR_NOT_SUPPORTED)
}

func finalPathByHandle(h windows.Handle, flags uint32) (string, error) {
	buf := make([]uint16, windows.MAX_PATH)
	for {
		n, err := windows.GetFinalPathNameByHandle(h, &buf[0], uint32(len(buf)), flags)
		if err != nil {
			return "", err
		}
		if int(n) < len(buf) {
			return windows.UTF16ToString(buf[:n]), nil
		}
		buf = make([]uint16, n+1)
	}
}

func finalPathForPath(path string, openReparse bool, flags uint32) (string, error) {
	h, err := openFinalPathHandle(path, openReparse)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(h)
	return windowsFinalPathByHandle(h, flags)
}

func windowsVolumeOps() winVolumeOps {
	return winVolumeOps{
		evalDOS: func(path string) (string, bool, error) {
			h, err := openFinalPathHandle(path, false)
			if err != nil {
				return "", false, err
			}
			defer windows.CloseHandle(h)
			raw, err := windowsFinalPathByHandle(h, winVolumeNameDOS)
			if err != nil {
				return "", isUnrecognizedVolumeFinalPathErr(err), err
			}
			cleaned := filepath.Clean(stripWindowsFinalPathPrefix(raw))
			if isWindowsVolumeGUIDPath(cleaned) {
				return "", true, nil
			}
			return cleaned, false, nil
		},
		evalReparseDOS: func(path string) (string, error) {
			raw, err := finalPathForPath(path, true, winVolumeNameDOS)
			if err != nil {
				return "", err
			}
			return filepath.Clean(stripWindowsFinalPathPrefix(raw)), nil
		},
		finalPathNT: func(path string) (string, error) {
			return finalPathForPath(path, false, winVolumeNameNT)
		},
		readLink: func(path string) (string, bool) {
			return windowsVolumeReadLink(path)
		},
	}
}

func openFinalPathHandle(abs string, openReparse bool) (windows.Handle, error) {
	flags := uint32(windows.FILE_FLAG_BACKUP_SEMANTICS)
	if openReparse {
		flags |= windows.FILE_FLAG_OPEN_REPARSE_POINT
	}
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
			flags,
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
