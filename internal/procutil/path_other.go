//go:build !windows

package procutil

import (
	"path/filepath"
	"runtime"
	"strings"
)

func osPathKey(p string) string {
	return PathKeyForOS(p, runtime.GOOS)
}

func canonicalPathOS(trimmed string) string {
	if trimmed == "" || IsUNCOrDevicePath(trimmed) {
		return trimmed
	}
	return filepath.Clean(trimmed)
}

func canonicalPathKeyOS(trimmed string) string {
	if trimmed == "" {
		return ""
	}
	return PathKeyForOS(strings.TrimSpace(trimmed), runtime.GOOS)
}
