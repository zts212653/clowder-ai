//go:build !windows

package runtime

import (
	"os"
	"path/filepath"
	goruntime "runtime"
)

func platformDSHDesktopRoots() []string {
	if goruntime.GOOS != "darwin" {
		return nil
	}
	var roots []string
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		roots = append(roots, filepath.Join(home, "Applications", "DeepSeek Harness.app"))
	}
	if pathIncludesSystemDirs(os.Getenv("PATH")) {
		roots = append(roots, "/Applications/DeepSeek Harness.app")
	}
	return roots
}
