//go:build unix

package handoff

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"syscall"
)

// ServerLock holds an OS-enforced exclusive lock for a Clowder data directory.
type ServerLock struct {
	mu   sync.Mutex
	file *os.File
}

// AcquireServerLock acquires a non-blocking exclusive flock on <dataDir>/server.lock.
func AcquireServerLock(dataPath string) (*ServerLock, error) {
	p := ServerLockPath(dataPath)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, ErrServerLockBusy
		}
		return nil, err
	}
	return &ServerLock{file: f}, nil
}

// Release releases the exclusive OS lock. Safe to call multiple times or on nil.
func (l *ServerLock) Release() {
	if l == nil {
		return
	}
	l.mu.Lock()
	f := l.file
	l.file = nil
	l.mu.Unlock()
	if f != nil {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}
}

// IsProcessAlive reports whether a process with the given PID currently exists.
func IsProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}
