//go:build windows

package handoff

import (
	"errors"
	"os"
	"path/filepath"
	"sync"

	"golang.org/x/sys/windows"
)

const winStillActive uint32 = 259

// ServerLock holds an OS-enforced exclusive lock for a Clowder data directory.
type ServerLock struct {
	mu   sync.Mutex
	file *os.File
}

// AcquireServerLock acquires a non-blocking exclusive LockFileEx on <dataDir>/server.lock.
func AcquireServerLock(dataPath string) (*ServerLock, error) {
	p := ServerLockPath(dataPath)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	var ov windows.Overlapped
	err = windows.LockFileEx(
		windows.Handle(f.Fd()),
		windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY,
		0,
		1,
		0,
		&ov,
	)
	if err != nil {
		_ = f.Close()
		if errors.Is(err, windows.ERROR_LOCK_VIOLATION) || errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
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
		var ov windows.Overlapped
		_ = windows.UnlockFileEx(windows.Handle(f.Fd()), 0, 1, 0, &ov)
		_ = f.Close()
	}
}

// IsProcessAlive reports whether a process with the given PID currently exists.
func IsProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return errors.Is(err, windows.ERROR_ACCESS_DENIED)
	}
	defer windows.CloseHandle(h)
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	return code == winStillActive
}
