//go:build !windows

package server

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveWithinRootPreservesPOSIXLiteralBackslashFileName(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "a"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"a/b", `a\b`} {
		if err := os.WriteFile(filepath.Join(dir, rel), []byte(rel), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	got, err := resolveWithinRoot(filepath.Join(dir, `a\b`), dir)
	if err != nil {
		t.Fatalf("resolveWithinRoot literal backslash: %v", err)
	}
	body, err := os.ReadFile(got)
	if err != nil || string(body) != `a\b` {
		t.Fatalf("resolveWithinRoot returned %q with body %q (err=%v), want %q", got, string(body), err, `a\b`)
	}
}
