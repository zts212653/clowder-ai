package updater

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestQuietRestartMarkerRoundTripAndExpiry(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()

	if quiet, hidden := TakeQuietRestart(dir); quiet || hidden {
		t.Fatalf("expected empty dir to return false,false; got %v,%v", quiet, hidden)
	}

	if err := MarkQuietRestart(dir, true); err != nil {
		t.Fatalf("MarkQuietRestart failed: %v", err)
	}
	quiet, hidden := TakeQuietRestart(dir)
	if !quiet || !hidden {
		t.Fatalf("expected quiet=true, hidden=true; got %v,%v", quiet, hidden)
	}
	// Second read must be consumed (one-shot).
	if quiet2, hidden2 := TakeQuietRestart(dir); quiet2 || hidden2 {
		t.Fatalf("expected one-shot marker consumed; got %v,%v", quiet2, hidden2)
	}

	// Expired marker must be ignored and deleted.
	stale, _ := json.Marshal(quietRestartMarker{
		At:     time.Now().UTC().Add(-10 * time.Minute),
		Hidden: true,
	})
	if err := os.WriteFile(filepath.Join(dir, quietRestartFileName), stale, 0o600); err != nil {
		t.Fatal(err)
	}
	if q, h := TakeQuietRestart(dir); q || h {
		t.Fatalf("expected expired marker to be ignored; got %v,%v", q, h)
	}
}

func TestLatestRetiredWindowsBinaryAndRelaunchRollbackScript(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	exe := filepath.Join(dir, "clowder-desktop.exe")
	retireDir := filepath.Join(dir, retiredDirName)
	if err := os.MkdirAll(retireDir, 0o755); err != nil {
		t.Fatal(err)
	}
	old0 := filepath.Join(retireDir, "clowder-desktop.exe.0.old")
	old1 := filepath.Join(retireDir, "clowder-desktop.exe.1.old")
	other := filepath.Join(retireDir, "clowder.exe.0.old")
	for _, f := range []string{old0, old1, other} {
		if err := os.WriteFile(f, []byte("MZ"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now()
	_ = os.Chtimes(old0, now.Add(-2*time.Minute), now.Add(-2*time.Minute))
	_ = os.Chtimes(old1, now.Add(-10*time.Second), now.Add(-10*time.Second))
	_ = os.Chtimes(other, now, now)

	got := LatestRetiredWindowsBinary(exe)
	if got != old1 {
		t.Fatalf("LatestRetiredWindowsBinary = %q, want %q", got, old1)
	}

	script := WindowsRelaunchScriptWithArgs(4321, 1, exe, old1, nil)
	for _, want := range []string{"-PassThru", "$p.HasExited", "Move-Item -LiteralPath", old1} {
		if !strings.Contains(script, want) {
			t.Fatalf("expected rollback relaunch script to contain %q, got:\n%s", want, script)
		}
	}
}
