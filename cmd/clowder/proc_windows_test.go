//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// TestStopServerProcessDoesNotSelfTerminateChild spawns a real parent->child Windows
// process pair where the child stops its parent PID via stopServerProcess(parentPID, true),
// verifies the parent actually exited, and writes a completion marker proving survival.
func TestStopServerProcessDoesNotSelfTerminateChild(t *testing.T) {
	t.Parallel()
	if role := os.Getenv("CLOWDER_WIN_SELFKILL_ROLE"); role != "" {
		switch role {
		case "parent":
			cmd := exec.Command(os.Args[0], "-test.run=^TestStopServerProcessDoesNotSelfTerminateChild$")
			cmd.Env = append(os.Environ(),
				"CLOWDER_WIN_SELFKILL_ROLE=child",
				"CLOWDER_WIN_SELFKILL_PARENT="+strconv.Itoa(os.Getpid()),
			)
			if err := cmd.Start(); err != nil {
				t.Fatalf("spawn child: %v", err)
			}
			_ = cmd.Process.Release()
			time.Sleep(30 * time.Second)
		case "child":
			parentPID, err := strconv.Atoi(os.Getenv("CLOWDER_WIN_SELFKILL_PARENT"))
			if err != nil {
				t.Fatalf("parse parent pid: %v", err)
			}
			if err := stopServerProcess(parentPID, true); err != nil {
				t.Fatalf("stopServerProcess(parent=%d): %v", parentPID, err)
			}
			if isProcessAlive(parentPID) {
				t.Fatalf("parent pid=%d still alive after stopServerProcess", parentPID)
			}
			if err := os.WriteFile(os.Getenv("CLOWDER_WIN_SELFKILL_MARKER"), []byte("survived"), 0o600); err != nil {
				t.Fatalf("write marker: %v", err)
			}
		}
		return
	}

	marker := filepath.Join(t.TempDir(), "child-survived.txt")
	cmd := exec.Command(os.Args[0], "-test.run=^TestStopServerProcessDoesNotSelfTerminateChild$")
	cmd.Env = append(os.Environ(),
		"CLOWDER_WIN_SELFKILL_ROLE=parent",
		"CLOWDER_WIN_SELFKILL_MARKER="+marker,
	)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start parent: %v", err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill() })

	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(marker); err == nil && string(raw) == "survived" {
			if isProcessAlive(cmd.Process.Pid) {
				t.Fatalf("parent pid=%d still alive after child survival", cmd.Process.Pid)
			}
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("child did not write survival marker after stopping parent pid=%d", cmd.Process.Pid)
}
