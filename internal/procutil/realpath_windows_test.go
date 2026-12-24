//go:build windows

package procutil

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEvalPathWindowsJunction(t *testing.T) {
	t.Parallel()

	proj := t.TempDir()
	outside := t.TempDir()
	outsideSub := filepath.Join(outside, "nested")
	if err := os.MkdirAll(outsideSub, 0o755); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideSub, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	junc := filepath.Join(proj, "junc")
	if out, err := Command("cmd", "/c", "mklink", "/J", junc, outside).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J failed: %v\n%s", err, string(out))
	}

	wantOutside, err := EvalPath(outside)
	if err != nil {
		t.Fatalf("EvalPath(outside): %v", err)
	}
	if strings.HasPrefix(wantOutside, `\\?\`) {
		t.Fatalf("EvalPath(outside) kept extended prefix: %q", wantOutside)
	}

	gotJunc, err := EvalPath(junc)
	if err != nil {
		t.Fatalf("EvalPath(junc): %v", err)
	}
	if !SamePath(gotJunc, wantOutside) {
		t.Fatalf("EvalPath(junc) = %q, want %q", gotJunc, wantOutside)
	}

	gotNested, err := EvalPath(filepath.Join(junc, "nested", "secret.txt"))
	if err != nil {
		t.Fatalf("EvalPath(junc/nested/secret.txt): %v", err)
	}
	wantFile, err := EvalPath(outsideFile)
	if err != nil {
		t.Fatalf("EvalPath(outsideFile): %v", err)
	}
	if !SamePath(gotNested, wantFile) {
		t.Fatalf("EvalPath(junc/nested/secret.txt) = %q, want %q", gotNested, wantFile)
	}

	// Case-insensitive and Win32 trailing-dot path variants resolve to the same canonical path.
	gotLower, err := EvalPath(strings.ToLower(outside))
	if err != nil {
		t.Fatalf("EvalPath(lower): %v", err)
	}
	if !SamePath(gotLower, wantOutside) {
		t.Fatalf("EvalPath(lower) = %q, want %q", gotLower, wantOutside)
	}
	gotDot, err := EvalPath(outside + ".")
	if err != nil {
		t.Fatalf("EvalPath(trailing dot): %v", err)
	}
	if !SamePath(gotDot, wantOutside) {
		t.Fatalf("EvalPath(trailing dot) = %q, want %q", gotDot, wantOutside)
	}

	// Dangling junction must return os.ErrNotExist.
	danglingTarget := filepath.Join(t.TempDir(), "gone")
	if err := os.MkdirAll(danglingTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	dangling := filepath.Join(proj, "dangling")
	if out, err := Command("cmd", "/c", "mklink", "/J", dangling, danglingTarget).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J dangling failed: %v\n%s", err, string(out))
	}
	if err := Remove(danglingTarget); err != nil {
		t.Fatal(err)
	}
	if _, err := EvalPath(dangling); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("EvalPath(dangling) = %v, want os.ErrNotExist", err)
	}
}
