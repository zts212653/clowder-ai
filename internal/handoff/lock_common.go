package handoff

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"
)

// ErrServerLockBusy indicates another live clowder server already owns the data directory lock.
var ErrServerLockBusy = errors.New("another clowder server is already running for this data directory")

const (
	// FactoryResetTicketFile is the on-disk ticket written by desktop factory reset.
	FactoryResetTicketFile = "factory-reset.json"
	// FactoryResetTicketTTL bounds how long an unexecuted reset ticket stays active.
	FactoryResetTicketTTL = 2 * time.Minute
)

// ServerLockPath returns the per-data-directory exclusive lock file path (server.lock).
func ServerLockPath(dataPath string) string {
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		abs = dataPath
	}
	return filepath.Join(filepath.Dir(abs), "server.lock")
}

// AcquireServerLockWithWait retries AcquireServerLock until timeout elapses (used during
// hot handover while the predecessor releases its directory lock, or during factory reset).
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

// HasFreshFactoryResetTicket reports whether dataPath's directory holds an unexpired
// factory-reset ticket. Checked while holding ServerLock to keep engine startup and
// factory-reset deletion strictly mutually exclusive.
func HasFreshFactoryResetTicket(dataPath string) bool {
	if dataPath == "" {
		return false
	}
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		abs = dataPath
	}
	p := filepath.Join(filepath.Dir(abs), FactoryResetTicketFile)
	fi, err := os.Lstat(p)
	if err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular() {
		return false
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return false
	}
	var ticket struct {
		CreatedAt time.Time `json:"createdAt"`
	}
	if json.Unmarshal(raw, &ticket) != nil {
		return false
	}
	age := time.Since(ticket.CreatedAt)
	return age >= 0 && age < FactoryResetTicketTTL
}
