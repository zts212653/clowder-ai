//go:build windows

package main

import (
	"context"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/elevate"
)

func TestWindowsRealElevatedHelperProcessEndToEnd(t *testing.T) {
	t.Parallel()
	if !elevate.IsElevated() {
		t.Log("non-elevated Windows host: skipping real clowder.exe __elevated-helper spawn to avoid interactive UAC prompt")
		return
	}

	// Build a real clowder.exe binary in a temp dir so the real __elevated-helper
	// subcommand, bootstrap SDDL file, named pipe, PID/creation verification,
	// SECURITY_IDENTIFICATION, and Job Object execution are exercised end-to-end.
	exePath := filepath.Join(t.TempDir(), "clowder.exe")
	build := exec.Command("go", "build", "-trimpath", "-o", exePath, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build clowder.exe failed: %v\n%s", err, string(out))
	}

	mgr := elevate.NewManagerWithLauncher(elevate.NewWindowsLauncherForExecutable(exePath))
	defer mgr.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	// 1. Single-shot elevated execution via real child helper binary.
	once, err := mgr.RunOnce(ctx, "win-e2e-once", elevate.ExecRequest{
		Command: "cmd.exe",
		Args:    []string{"/d", "/c", "echo real-helper-once-ok"},
		Cwd:     t.TempDir(),
		Timeout: 20 * time.Second,
	})
	if err != nil {
		t.Fatalf("RunOnce via real clowder.exe failed: %v", err)
	}
	if once.Result.ExitCode != 0 || !strings.Contains(once.Result.Stdout, "real-helper-once-ok") {
		t.Fatalf("unexpected RunOnce result: %+v", once)
	}

	// 2. Topic-scoped 5-minute session grant + follow-up reuse + revoke.
	granted, err := mgr.RunOrGrant(ctx, "win-e2e-sess", "用户", 2*time.Minute, elevate.ExecRequest{
		Command: "cmd.exe",
		Args:    []string{"/d", "/c", "echo real-helper-sess-1"},
		Timeout: 20 * time.Second,
	})
	if err != nil {
		t.Fatalf("RunOrGrant via real clowder.exe failed: %v", err)
	}
	if !granted.SessionGranted || granted.Session == nil || granted.Session.CommandCount != 1 {
		t.Fatalf("unexpected RunOrGrant outcome: %+v", granted)
	}

	reused, ok, err := mgr.TryRunInSession(ctx, "win-e2e-sess", elevate.ExecRequest{
		Command: "cmd.exe",
		Args:    []string{"/d", "/c", "echo real-helper-sess-2"},
		Timeout: 20 * time.Second,
	})
	if err != nil || !ok {
		t.Fatalf("TryRunInSession failed: ok=%v err=%v", ok, err)
	}
	if !reused.SessionReused || reused.Session == nil || reused.Session.CommandCount != 2 || !strings.Contains(reused.Result.Stdout, "real-helper-sess-2") {
		t.Fatalf("unexpected TryRunInSession outcome: %+v", reused)
	}

	if !mgr.RevokeTopic("win-e2e-sess") {
		t.Fatal("expected RevokeTopic to revoke active session")
	}
	if _, stillActive := mgr.SessionForTopic("win-e2e-sess"); stillActive {
		t.Fatal("expected session cleared after revoke")
	}
}
