package storage

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func resetFixture(t *testing.T, db string, created time.Time) string {
	t.Helper()
	nonce, err := WriteFactoryReset(db)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(filepath.Dir(db), resetFile)
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var ticket resetTicket
	if err := json.Unmarshal(b, &ticket); err != nil {
		t.Fatal(err)
	}
	ticket.CreatedAt = created
	// Outside the kernel PID range on Unix and not a multiple of four on Windows.
	ticket.PredecessorPID = 2147483647
	b, err = json.Marshal(ticket)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, b, 0600); err != nil {
		t.Fatal(err)
	}
	return nonce
}

func TestFactoryResetScope(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	db := filepath.Join(dir, "custom.db")
	keep := []string{"server.log.bak", "other.db", "other.db.window.json", "EBWebView/token", "QuickBrowser/site", "project/.git/config"}
	remove := []string{"custom.db", "custom.db-wal", "custom.db-shm", "custom.db.window.json", "memory.db", "memory.db-shm", "memory.db-wal", "custom.db.commons/a", "custom.db.attachments/a", "custom.db.works/a", "custom.db.visuals/a", "custom.db.scratch/a", "account-profiles/a", "library/backups/a", "companion/a", "plugins/a", "accounts.json", "friends.json", "relay.json", "feedback.json", "server.json", "storage-cache.json", "server.log", "server.log.12", "quiet-restart.json", "handover.json"}
	for _, name := range append(keep, remove...) {
		file(t, filepath.Join(dir, name))
	}
	nonce := resetFixture(t, db, time.Now())
	if err := RunFactoryReset(db, nonce); err != nil {
		t.Fatal(err)
	}
	for _, name := range keep {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range append(remove, resetFile) {
		if _, err := os.Stat(filepath.Join(dir, name)); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("%s: %v", name, err)
		}
	}
	file(t, db)
	if err := RunFactoryReset(db, nonce); err == nil {
		t.Fatal("replayed consumed ticket")
	}
	if _, err := os.Stat(db); err != nil {
		t.Fatal(err)
	}
}

func TestFactoryResetRejects(t *testing.T) {
	dir := t.TempDir()
	db := filepath.Join(dir, "data.db")
	file(t, db)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	if _, err := WriteFactoryReset(filepath.Join(procutil.HostHomeDir(), ".clowder-l", "db")); !errors.Is(err, ErrUnsafe) {
		t.Fatal(err)
	}
	nonce := resetFixture(t, db, time.Now().Add(-time.Hour))
	if err := RunFactoryReset(db, nonce); !errors.Is(err, ErrUnsafe) {
		t.Fatal(err)
	}
	nonce = resetFixture(t, db, time.Now())
	if err := RunFactoryReset(db, "wrong"); !errors.Is(err, ErrUnsafe) {
		t.Fatal(err)
	}
	if err := RunFactoryReset(db+"2", nonce); !errors.Is(err, ErrUnsafe) {
		t.Fatal(err)
	}
	if !FactoryResetPending(db) {
		t.Fatal("pending reset did not block another launch")
	}
	if err := CancelFactoryReset(db); err != nil {
		t.Fatal(err)
	}
	if FactoryResetPending(db) {
		t.Fatal("cancelled reset still blocks startup")
	}
	if err := RunFactoryReset(db, nonce); err == nil {
		t.Fatal("cancelled ticket executed")
	}
	if _, err := os.Stat(db); err != nil {
		t.Fatal(err)
	}
	if err := waitResetExit(os.Getpid(), time.Millisecond); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}

func TestFactoryResetRetryExpiry(t *testing.T) {
	t.Parallel()
	db := filepath.Join(t.TempDir(), "custom.db")
	file(t, db)
	nonce := resetFixture(t, db, time.Now().Add(-time.Hour))
	if FactoryResetPending(db) {
		t.Fatal("expired ticket blocks startup")
	}
	if err := RunFactoryResetAfter(db, nonce, os.Getpid()); !errors.Is(err, ErrUnsafe) {
		t.Fatal(err)
	}
	nonce = resetFixture(t, db, time.Now())
	if _, ok := ResetDeadline(db, "wrong"); ok {
		t.Fatal("unrelated ticket accepted")
	}
	if err := RunFactoryResetAfter(db, nonce, -1); !errors.Is(err, ErrUnsafe) {
		t.Fatal(err)
	}
	if _, err := os.Stat(db); err != nil {
		t.Fatal(err)
	}
	nonce = resetFixture(t, db, time.Now().Add(-resetTTL+300*time.Millisecond))
	if err := RunFactoryResetAfter(db, nonce, os.Getpid()); err == nil {
		t.Fatal("live recovery process was ignored")
	}
	if _, err := os.Stat(db); err != nil {
		t.Fatal(err)
	}
	nonce = resetFixture(t, db, time.Now())
	if err := RunFactoryResetAfter(db, nonce, 2147483647); err != nil {
		t.Fatal(err)
	}
}

func TestFactoryResetRefusesDeletionWhileServerLockHeld(t *testing.T) {
	t.Parallel()
	db := filepath.Join(t.TempDir(), "locked.db")
	file(t, db)
	// Use a short remaining TTL so AcquireServerLockWithWait fails quickly without waiting 5s.
	nonce := resetFixture(t, db, time.Now().Add(-resetTTL+700*time.Millisecond))

	lock, err := handoff.AcquireServerLock(db)
	if err != nil {
		t.Fatalf("AcquireServerLock: %v", err)
	}
	defer lock.Release()

	err = RunFactoryResetAfter(db, nonce, 2147483647)
	if !errors.Is(err, handoff.ErrServerLockBusy) {
		t.Fatalf("expected ErrServerLockBusy when server.lock is held, got %v", err)
	}
	if _, statErr := os.Stat(db); statErr != nil {
		t.Fatalf("database must NOT be deleted while server.lock is held: %v", statErr)
	}
}
