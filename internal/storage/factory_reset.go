package storage

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const resetFile = handoff.FactoryResetTicketFile
const resetTTL = handoff.FactoryResetTicketTTL

type resetTicket struct {
	CreatedAt      time.Time `json:"createdAt"`
	TargetDataDir  string    `json:"targetDataDir"`
	DBBase         string    `json:"dbBase"`
	PredecessorPID int       `json:"predecessorPid"`
	Nonce          string    `json:"nonce"`
}

func resetDir(db string) (string, error) {
	dir := filepath.Dir(db)
	if !filepath.IsAbs(db) || filepath.Clean(db) != db || dir == filepath.Dir(dir) || procutil.SamePath(filepath.Base(db), resetFile) {
		return "", ErrUnsafe
	}
	if testing.Testing() && procutil.SamePath(dir, filepath.Join(procutil.HostHomeDir(), ".clowder-l")) {
		return "", ErrUnsafe
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return "", err
	}
	if !fi.IsDir() || link(fi) {
		return "", ErrUnsafe
	}
	return dir, nil
}

// FactoryResetPending prevents a second launcher from opening the database
// while the authorized successor waits for the predecessor or retries a lock.
// An abandoned ticket expires without triggering any deletion.
func FactoryResetPending(db string) bool {
	_, ok := ResetDeadline(db, "")
	return ok
}

func ResetDeadline(db, nonce string) (time.Time, bool) {
	path := filepath.Join(filepath.Dir(db), resetFile)
	fi, err := os.Lstat(path)
	if err != nil || link(fi) || !fi.Mode().IsRegular() {
		return time.Time{}, false
	}
	data, err := os.ReadFile(path)
	var t resetTicket
	if err != nil || json.Unmarshal(data, &t) != nil || nonce != "" && t.Nonce != nonce {
		return time.Time{}, false
	}
	deadline := t.CreatedAt.Add(resetTTL)
	return deadline, time.Since(t.CreatedAt) >= 0 && time.Now().Before(deadline)
}

// WriteFactoryReset binds the ticket to the cold successor. A normal launch
// must never execute a stale marker left behind by a failed relaunch.
func WriteFactoryReset(db string) (string, error) {
	dir, err := resetDir(db)
	if err != nil {
		return "", err
	}
	path := filepath.Join(dir, resetFile)
	if fi, err := os.Lstat(path); err == nil {
		if link(fi) || !fi.Mode().IsRegular() {
			return "", ErrUnsafe
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	ticket := resetTicket{time.Now(), dir, filepath.Base(db), os.Getpid(), rand.Text()}
	b, err := json.Marshal(ticket)
	if err != nil {
		return "", err
	}
	if err := procutil.WriteFileAtomic(path, b, 0600); err != nil {
		return "", err
	}
	return ticket.Nonce, nil
}

func CancelFactoryReset(db string) error {
	dir, err := resetDir(db)
	if err != nil {
		return err
	}
	return procutil.Remove(filepath.Join(dir, resetFile))
}

func RunFactoryReset(db, nonce string) error {
	return RunFactoryResetAfter(db, nonce, 0)
}

// A retry must wait for both the recovery window and the original owner.
func RunFactoryResetAfter(db, nonce string, recoveryPID int) error {
	dir, err := resetDir(db)
	if err != nil {
		return err
	}
	if nonce == "" {
		return ErrUnsafe
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	fi, err := root.Lstat(resetFile)
	if err != nil {
		return err
	}
	if link(fi) || !fi.Mode().IsRegular() {
		return ErrUnsafe
	}
	b, err := root.ReadFile(resetFile)
	if err != nil {
		return err
	}
	var ticket resetTicket
	if err := json.Unmarshal(b, &ticket); err != nil {
		return err
	}
	age := time.Since(ticket.CreatedAt)
	if age < 0 || age >= resetTTL || ticket.Nonce != nonce || ticket.PredecessorPID <= 0 || ticket.DBBase != filepath.Base(db) || !procutil.SamePath(ticket.TargetDataDir, dir) {
		return ErrUnsafe
	}
	if recoveryPID != 0 {
		if recoveryPID < 0 {
			return ErrUnsafe
		}
		if err := waitResetExit(recoveryPID, min(20*time.Second, resetTTL-age)); err != nil {
			return fmt.Errorf("recovery PID %d: %w", recoveryPID, err)
		}
		age = time.Since(ticket.CreatedAt)
		if age >= resetTTL {
			return ErrUnsafe
		}
	}
	if err := waitResetExit(ticket.PredecessorPID, min(20*time.Second, resetTTL-age)); err != nil {
		return fmt.Errorf("PID %d: %w", ticket.PredecessorPID, err)
	}
	if time.Since(ticket.CreatedAt) >= resetTTL {
		return ErrUnsafe
	}
	lockWait := min(5*time.Second, max(500*time.Millisecond, resetTTL-time.Since(ticket.CreatedAt)))
	dirLock, err := handoff.AcquireServerLockWithWait(db, lockWait)
	if err != nil {
		return fmt.Errorf("acquire data directory lock before factory reset: %w", err)
	}
	defer dirLock.Release()
	if err := removeResetItems(root, ticket.DBBase); err != nil {
		return err
	}
	return root.Remove(resetFile)
}

var rotatedLog = regexp.MustCompile(`^server\.log\.[0-9]+$`)

func removeResetItems(root *os.Root, base string) error {
	files := []string{base, base + "-wal", base + "-shm", base + ".window.json", "memory.db", "memory.db-wal", "memory.db-shm", "accounts.json", "friends.json", "relay.json", "feedback.json", "server.json", "storage-cache.json", "server.log", "quiet-restart.json", "handover.json"}
	dirs := []string{base + ".commons", base + ".attachments", base + ".works", base + ".visuals", base + ".scratch", "account-profiles", "library", "companion", "plugins"}
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if rotatedLog.MatchString(entry.Name()) {
			files = append(files, entry.Name())
		}
	}
	// Preflight every top-level entry before making any change. In particular,
	// never treat a directory named like a database or log as a removable tree.
	var targets []string
	for i, name := range append(files, dirs...) {
		fi, err := root.Lstat(name)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if link(fi) || (i < len(files) && !fi.Mode().IsRegular()) || (i >= len(files) && !fi.IsDir()) {
			return fmt.Errorf("%s: %w", name, ErrUnsafe)
		}
		targets = append(targets, name)
	}
	for _, name := range targets {
		if err := procutil.RemoveAllInRoot(root, name); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
	}
	return nil
}
