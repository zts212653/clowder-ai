//go:build windows

package procutil

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func lockFileExclusively(t *testing.T, p string) windows.Handle {
	t.Helper()
	p16, err := windows.UTF16PtrFromString(p)
	if err != nil {
		t.Fatalf("UTF16PtrFromString: %v", err)
	}
	h, err := windows.CreateFile(
		p16,
		windows.GENERIC_READ|windows.GENERIC_WRITE,
		0, // shareMode=0: block concurrent rename/replace until released
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		t.Fatalf("CreateFile exclusive lock on %s: %v", p, err)
	}
	return h
}

func TestWindowsRenameWithRetryRecoversFromExclusiveLock(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "锁 测 试")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(dir, "state.json")
	tmp := filepath.Join(dir, "state.json.tmp")
	if err := os.WriteFile(dst, []byte(`{"v":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tmp, []byte(`{"v":2}`), 0o600); err != nil {
		t.Fatal(err)
	}

	h := lockFileExclusively(t, dst)
	released := make(chan struct{})
	go func() {
		time.Sleep(60 * time.Millisecond)
		_ = windows.CloseHandle(h)
		close(released)
	}()

	err := RenameWithRetry(tmp, dst)
	<-released
	if err != nil {
		t.Fatalf("RenameWithRetry failed to recover after transient exclusive lock: %v", err)
	}
	got, err := os.ReadFile(dst)
	if err != nil || string(got) != `{"v":2}` {
		t.Fatalf("dst after RenameWithRetry: err=%v body=%q, want v2", err, string(got))
	}
}

func TestWindowsRenameWithRetryFailsCleanlyWhenLockHeld(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dst := filepath.Join(dir, "locked.json")
	tmp := filepath.Join(dir, "locked.json.tmp")
	if err := os.WriteFile(dst, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tmp, []byte("new"), 0o600); err != nil {
		t.Fatal(err)
	}

	h := lockFileExclusively(t, dst)
	defer windows.CloseHandle(h)

	if err := RenameWithRetry(tmp, dst); err == nil {
		t.Fatalf("expected RenameWithRetry to fail while exclusive handle remains held")
	}
	if _, err := os.Stat(tmp); err != nil {
		t.Fatalf("expected source temp file to remain intact after failed rename: %v", err)
	}
}
