//go:build !windows

package procutil

import "path/filepath"

func evalPathOS(p string) (string, error) {
	return filepath.EvalSymlinks(p)
}
