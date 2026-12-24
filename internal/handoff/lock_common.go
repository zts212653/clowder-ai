package handoff

import (
	"errors"
	"path/filepath"
	"time"
)

// ErrServerLockBusy indicates another live clowder server already owns the data directory lock.
var ErrServerLockBusy = errors.New("another clowder server is already running for this data directory")

// ServerLockPath returns the per-data-directory exclusive lock file path (server.lock).
func ServerLockPath(dataPath string) string {
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		abs = dataPath
	}
	return filepath.Join(filepath.Dir(abs), "server.lock")
}

// AcquireServerLockWithWait retries AcquireServerLock until timeout elapses (used during
// hot handover while the predecessor releases its directory lock).
func AcquireServerLockWithWait(dataPath string, timeout time.Duration) (*ServerLock, error) {
	deadline := time.Now().Add(timeout)
	for {
		lock, err := AcquireServerLock(dataPath)
		if err == nil {
			return lock, nil
		}
		if !errors.Is(err, ErrServerLockBusy) || time.Now().After(deadline) {
			return nil, err
		}
		time.Sleep(40 * time.Millisecond)
	}
}
