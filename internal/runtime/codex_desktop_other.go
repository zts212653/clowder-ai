//go:build !windows

package runtime

import (
	"os"
	"path/filepath"
	goruntime "runtime"
)

func platformCodexDesktopBinary(root string) (string, bool) {
	var roots []string
	if root != "" {
		roots = append(roots, root, filepath.Join(root, "Codex.app"))
	}
	if goruntime.GOOS == "darwin" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			roots = append(roots, filepath.Join(home, "Applications", "Codex.app"))
		}
		if pathIncludesSystemDirs(os.Getenv("PATH")) {
			roots = append(roots, "/Applications/Codex.app")
		}
	}
	for _, r := range roots {
		if p := filepath.Join(r, "Contents", "Resources", "codex"); isExecutableFile(p) {
			return p, true
		}
	}
	return "", false
}
