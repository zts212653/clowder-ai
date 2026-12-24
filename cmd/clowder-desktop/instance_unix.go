//go:build darwin || linux

package main

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

var (
	instLockMu   sync.Mutex
	instLockFile *os.File
	instDataPath string
)

func desktopLockPath(dataPath string) string {
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		abs = dataPath
	}
	return filepath.Join(filepath.Dir(abs), "desktop.lock")
}

// holdDesktopInstance acquires a non-blocking exclusive flock for this desktop app instance.
func holdDesktopInstance(dataPath string) (bool, error) {
	p := desktopLockPath(dataPath)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return false, err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return false, err
	}
	err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) {
		_ = f.Close()
		return false, nil
	}
	if err != nil {
		_ = f.Close()
		return false, err
	}
	instLockMu.Lock()
	if instLockFile != nil {
		_ = instLockFile.Close()
	}
	instLockFile = f
	instDataPath = dataPath
	instLockMu.Unlock()
	return true, nil
}

// acquireDesktopInstanceWithWait waits briefly for a predecessor releasing its flock during handover or restart.
func acquireDesktopInstanceWithWait(dataPath string, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		ok, err := holdDesktopInstance(dataPath)
		if ok || err != nil {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// releaseDesktopInstance releases the flock right before handing over to a successor instance.
func releaseDesktopInstance() {
	instLockMu.Lock()
	if instLockFile != nil {
		_ = instLockFile.Close()
		instLockFile = nil
	}
	instLockMu.Unlock()
}

// retakeDesktopInstance re-acquires the flock if a handover rolls back.
func retakeDesktopInstance() {
	instLockMu.Lock()
	dp := instDataPath
	hasLock := instLockFile != nil
	instLockMu.Unlock()
	if hasLock || dp == "" {
		return
	}
	for i := 0; i < 10; i++ {
		if ok, err := holdDesktopInstance(dp); ok || err != nil {
			return
		}
		time.Sleep(80 * time.Millisecond)
	}
}

func waitForPredecessorExit(pid int, maxWait time.Duration) bool {
	if pid <= 0 {
		return true
	}
	deadline := time.Now().Add(maxWait)
	for time.Now().Before(deadline) {
		err := syscall.Kill(pid, 0)
		if err != nil && !errors.Is(err, syscall.EPERM) {
			return true
		}
		time.Sleep(250 * time.Millisecond)
	}
	err := syscall.Kill(pid, 0)
	return err != nil && !errors.Is(err, syscall.EPERM)
}

func useWailsSingleInstance() bool {
	// On macOS/Linux we manage single-instance via releasable flock so hot handover
	// can launch a successor beside the draining predecessor without lock conflict.
	return false
}
