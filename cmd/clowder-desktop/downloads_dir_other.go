//go:build !windows

package main

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func defaultDesktopDownloadsDir() string {
	home := strings.TrimSpace(procutil.HostHomeDir())
	if home == "" {
		return ""
	}
	candidate := filepath.Clean(filepath.Join(home, "Downloads"))
	info, err := os.Stat(candidate)
	if err != nil || !info.IsDir() {
		return ""
	}
	return candidate
}
