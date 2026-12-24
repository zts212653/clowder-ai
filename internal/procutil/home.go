package procutil

import (
	"os"
	"path/filepath"
	"strings"
)

// HostHomeDir returns the current user's home directory.
func HostHomeDir() string {
	home, _ := os.UserHomeDir()
	return home
}

// ExpandHomePath trims raw, expands a leading "~", "~/", or "~\" against
// os.UserHomeDir(), and cleans the result. Blank input returns "".
func ExpandHomePath(raw string) string {
	p := strings.TrimSpace(raw)
	if p == "" {
		return ""
	}
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if p == "~" {
				return filepath.Clean(home)
			}
			return filepath.Clean(filepath.Join(home, p[2:]))
		}
	}
	return filepath.Clean(p)
}
