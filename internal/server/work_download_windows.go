//go:build windows

package server

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// defaultWorkDownloadsDir resolves the user's Downloads folder on Windows.
// It uses KF_FLAG_DONT_VERIFY so redirected Downloads folders and profiles
// whose Downloads directory has not been created yet still return a path
// (allowing create=true to MkdirAll and create=false to return os.ErrNotExist),
// falling back to <home>\Downloads if the shell API cannot resolve an absolute
// folder path.
func defaultWorkDownloadsDir() (string, error) {
	return resolveWindowsWorkDownloadsDir(
		func() (string, error) {
			return windows.KnownFolderPath(windows.FOLDERID_Downloads, windows.KF_FLAG_DONT_VERIFY)
		},
		userHomeDownloadsDir,
	)
}

func resolveWindowsWorkDownloadsDir(knownFn, fallbackFn func() (string, error)) (string, error) {
	dir, knownErr := knownFn()
	if knownErr == nil {
		if dir = strings.TrimSpace(dir); dir != "" && filepath.IsAbs(dir) {
			return dir, nil
		}
	}
	fallback, fallbackErr := fallbackFn()
	if fallbackErr == nil {
		if fallback = strings.TrimSpace(fallback); fallback != "" {
			return fallback, nil
		}
		fallbackErr = errors.New("fallback downloads directory unavailable")
	}
	if knownErr != nil {
		return "", fmt.Errorf("%w (fallback: %v)", knownErr, fallbackErr)
	}
	return "", fallbackErr
}
