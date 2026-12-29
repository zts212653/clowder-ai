//go:build windows

package procutil

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestWindowsRemoveAllClearsReadOnlyGitStyleTreeAndPreservesJunctionTarget(t *testing.T) {
	t.Parallel()
	base := filepath.Join(t.TempDir(), "只读 树 清理")
	tree := filepath.Join(base, "repo")
	objDir := filepath.Join(tree, ".git", "objects", "ab")
	if err := os.MkdirAll(objDir, 0o755); err != nil {
		t.Fatal(err)
	}
	packFile := filepath.Join(objDir, "cdef0123456789")
	if err := os.WriteFile(packFile, []byte("git-pack-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(packFile, 0o444); err != nil {
		t.Fatal(err)
	}

	extTarget := filepath.Join(base, "外部 保护目录")
	if err := os.MkdirAll(extTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(extTarget, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("must-survive"), 0o644); err != nil {
		t.Fatal(err)
	}
	nestedJunc := filepath.Join(tree, "linked-skills")
	if err := CreateWindowsJunction(extTarget, nestedJunc); err != nil {
		t.Fatalf("CreateWindowsJunction: %v", err)
	}

	if err := os.Chmod(sentinel, 0444); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(sentinel, 0644)
	clearReadOnlyTree(tree)
	if fi, err := os.Stat(sentinel); err != nil || fi.Mode().Perm()&0200 != 0 {
		t.Fatal("junction target changed", err)
	}
	if err := RemoveAll(tree); err != nil {
		t.Fatalf("RemoveAll(read-only tree with nested junction) failed: %v", err)
	}
	if _, err := os.Lstat(tree); !os.IsNotExist(err) {
		t.Fatalf("expected tree removed, lstat err=%v", err)
	}
	if got, err := os.ReadFile(sentinel); err != nil || string(got) != "must-survive" {
		t.Fatalf("RemoveAll damaged nested junction target: err=%v body=%q", err, string(got))
	}
}

func TestWindowsRemoveClearsReadOnlyAndRetriesTransientLock(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "单文件 删除")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Read-only file removal.
	roFile := filepath.Join(dir, "readonly.txt")
	if err := os.WriteFile(roFile, []byte("ro"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(roFile, 0o444); err != nil {
		t.Fatal(err)
	}
	if err := Remove(roFile); err != nil {
		t.Fatalf("Remove(read-only) failed: %v", err)
	}

	// 2. Transient exclusive lock released after 60ms.
	locked := filepath.Join(dir, "locked.dat")
	if err := os.WriteFile(locked, []byte("busy"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := lockFileExclusively(t, locked)
	released := make(chan struct{})
	go func() {
		time.Sleep(60 * time.Millisecond)
		_ = windows.CloseHandle(h)
		close(released)
	}()
	err := Remove(locked)
	<-released
	if err != nil {
		t.Fatalf("Remove(transient lock) failed: %v", err)
	}
	if _, err := os.Lstat(locked); !os.IsNotExist(err) {
		t.Fatalf("expected locked file removed, lstat err=%v", err)
	}
}

func TestWindowsRemoveAllRetriesTransientLock(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "目录 占用锁")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	busy := filepath.Join(dir, "busy.db")
	if err := os.WriteFile(busy, []byte("db"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := lockFileExclusively(t, busy)
	released := make(chan struct{})
	go func() {
		time.Sleep(60 * time.Millisecond)
		_ = windows.CloseHandle(h)
		close(released)
	}()
	err := RemoveAll(dir)
	<-released
	if err != nil {
		t.Fatalf("RemoveAll(transient lock) failed: %v", err)
	}
	if _, err := os.Lstat(dir); !os.IsNotExist(err) {
		t.Fatalf("expected dir removed, lstat err=%v", err)
	}
}

func TestWindowsWriteFileAtomicConcurrentUnderContention(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "并发 原子写")
	target := filepath.Join(dir, "config.json")
	if err := WriteFileAtomic(target, []byte(`{"round":0}`), 0o600); err != nil {
		t.Fatal(err)
	}

	const workers = 16
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			payload := fmt.Sprintf(`{"worker":%d,"status":"ok"}`, id)
			if err := WriteFileAtomic(target, []byte(payload), 0o600); err != nil {
				errs <- err
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent WriteFileAtomic on Windows failed: %v", err)
	}

	raw, err := os.ReadFile(target)
	if err != nil || !strings.HasPrefix(string(raw), `{"worker":`) || !strings.HasSuffix(string(raw), `"status":"ok"}`) {
		t.Fatalf("corrupted final payload: err=%v body=%q", err, string(raw))
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".clowder-tmp-") {
			t.Fatalf("leftover temp file after atomic write: %s", e.Name())
		}
	}
}
