//go:build windows

package main

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

func defaultDesktopDownloadsDir() string {
	return resolveDesktopDownloadsDir(
		func() (string, error) {
			return windows.KnownFolderPath(windows.FOLDERID_Downloads, windows.KF_FLAG_DONT_VERIFY)
		},
		fallbackDesktopDownloadsDir,
		existingDirOrEmpty,
	)
}

func resolveDesktopDownloadsDir(
	knownFn func() (string, error),
	fallbackFn func() string,
	checkDir func(string) string,
) string {
	if knownFn != nil {
		if dir, err := knownFn(); err == nil {
			if resolved := checkDir(dir); resolved != "" {
				return resolved
			}
		}
	}
	if fallbackFn != nil {
		if resolved := checkDir(fallbackFn()); resolved != "" {
			return resolved
		}
	}
	return ""
}

func fallbackDesktopDownloadsDir() string {
	home := strings.TrimSpace(procutil.HostHomeDir())
	if home == "" {
		return ""
	}
	return filepath.Join(home, "Downloads")
}

func existingDirOrEmpty(dir string) string {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return ""
	}
	clean := filepath.Clean(trimmed)
	info, err := os.Stat(clean)
	if err != nil || !info.IsDir() {
		return ""
	}
	return clean
}
