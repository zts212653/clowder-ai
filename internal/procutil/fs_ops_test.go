package procutil

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestWriteFileAtomicConcurrentAndOverwrite(t *testing.T) {
	t.Parallel()
	target := filepath.Join(t.TempDir(), "nested", "state.json")
	if err := WriteFileAtomic(target, []byte("init"), 0o600); err != nil {
		t.Fatalf("WriteFileAtomic init: %v", err)
	}
	var wg sync.WaitGroup
	errs := make(chan error, 12)
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := WriteFileAtomic(target, []byte("updated-payload"), 0o600); err != nil {
				errs <- err
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent WriteFileAtomic failed: %v", err)
	}
	got, err := os.ReadFile(target)
	if err != nil || string(got) != "updated-payload" {
		t.Fatalf("final file content: err=%v body=%q", err, string(got))
	}
}

func TestRemoveAllDetachesTopLevelLinkWithoutTouchingTarget(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	src := filepath.Join(root, "real-dir")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(src, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("safe"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "dir-link")
	if err := LinkDir(src, link); err != nil {
		t.Fatalf("LinkDir: %v", err)
	}
	if err := RemoveAll(link); err != nil {
		t.Fatalf("RemoveAll(link): %v", err)
	}
	if _, err := os.Lstat(link); !os.IsNotExist(err) {
		t.Fatalf("expected link removed, lstat err=%v", err)
	}
	if got, err := os.ReadFile(sentinel); err != nil || string(got) != "safe" {
		t.Fatalf("RemoveAll(link) damaged source target: err=%v body=%q", err, string(got))
	}
}

func TestRemoveNonExistentPreservesErrNotExist(t *testing.T) {
	t.Parallel()
	missing := filepath.Join(t.TempDir(), "does-not-exist")
	err := Remove(missing)
	if !os.IsNotExist(err) {
		t.Fatalf("Remove(missing) = %v, want os.IsNotExist", err)
	}
	if err := RemoveAll(missing); err != nil {
		t.Fatalf("RemoveAll(missing) = %v, want nil", err)
	}
}

func TestRemoveAllInRootClearsReadOnlyTreeWithoutTouchingLinkTarget(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	external := t.TempDir()
	sentinel := filepath.Join(external, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("intact"), 0o444); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(sentinel, 0o644) })

	roDir := filepath.Join(base, "victim", "gomod", "pkg@v1")
	if err := os.MkdirAll(roDir, 0o755); err != nil {
		t.Fatal(err)
	}
	roFile := filepath.Join(roDir, "mod.go")
	if err := os.WriteFile(roFile, []byte("package mod"), 0o444); err != nil {
		t.Fatal(err)
	}
	if err := LinkDir(external, filepath.Join(base, "victim", "ext-link")); err != nil {
		t.Fatalf("LinkDir: %v", err)
	}
	if err := os.Chmod(roDir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(roDir, 0o755)
		_ = os.Chmod(roFile, 0o644)
	})

	root, err := os.OpenRoot(base)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	if err := RemoveAllInRoot(root, "victim"); err != nil {
		t.Fatalf("RemoveAllInRoot(victim): %v", err)
	}
	if _, err := os.Lstat(filepath.Join(base, "victim")); !os.IsNotExist(err) {
		t.Fatalf("expected victim removed, lstat err=%v", err)
	}
	if got, err := os.ReadFile(sentinel); err != nil || string(got) != "intact" {
		t.Fatalf("external link target damaged: err=%v body=%q", err, string(got))
	}
}
