package main

import (
	"os/exec"
	"strings"
	"testing"
)

// TestDesktopExcludesHeavyBackendDeps guards the thin-shell architecture against
// accidental regressions that would re-embed the HTTP server, embedded webdist,
// engine, store, or pure-Go SQLite driver (~32 MB) back into clowder-desktop.
func TestDesktopExcludesHeavyBackendDeps(t *testing.T) {
	t.Parallel()
	out, err := exec.Command("go", "list", "-deps", ".").CombinedOutput()
	if err != nil {
		t.Fatalf("go list -deps failed: %v\n%s", err, string(out))
	}
	forbidden := []string{
		"github.com/meow-club/clowder-ai-air/internal/server",
		"github.com/meow-club/clowder-ai-air/internal/localserver",
		"github.com/meow-club/clowder-ai-air/internal/engine",
		"github.com/meow-club/clowder-ai-air/internal/store",
		"github.com/meow-club/clowder-ai-air/internal/friends",
		"github.com/meow-club/clowder-ai-air/internal/relay",
		"modernc.org/sqlite",
		"modernc.org/libc",
	}
	deps := strings.Fields(string(out))
	depSet := make(map[string]bool, len(deps))
	for _, d := range deps {
		depSet[d] = true
	}
	for _, pkg := range forbidden {
		if depSet[pkg] {
			t.Errorf("clowder-desktop must stay a thin shell and must not link %q", pkg)
		}
	}
}
