//go:build darwin || linux

package updater

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

func isDesktopPIDAliveOS(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

func termDesktopPIDOS(pid int) {
	if pid > 0 {
		_ = syscall.Kill(pid, syscall.SIGTERM)
	}
}

func killDesktopPIDOS(pid int) {
	if pid > 0 {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
}

// isDesktopLockHeldOS probes <dataDir>/desktop.lock via non-blocking flock without
// creating the file. Returns known=false when no lock file exists yet.
func isDesktopLockHeldOS(dataPath string) (held bool, known bool) {
	trimmed := strings.TrimSpace(dataPath)
	if trimmed == "" {
		return false, false
	}
	abs, err := filepath.Abs(trimmed)
	if err == nil {
		trimmed = abs
	}
	lockPath := filepath.Join(filepath.Dir(trimmed), "desktop.lock")
	f, err := os.OpenFile(lockPath, os.O_RDWR, 0)
	if err != nil {
		return false, false
	}
	defer f.Close()
	err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return true, true
	}
	if err != nil {
		return false, false
	}
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return false, true
}
