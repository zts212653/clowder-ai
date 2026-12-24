//go:build windows

package procutil

import (
	"os/exec"
	"syscall"
	"testing"
)

func TestHideWindowSetsCreateNoWindowAndPreservesFlags(t *testing.T) {
	t.Parallel()
	cmd := exec.Command("cmd.exe", "/c", "echo", "hi")
	HideWindow(cmd)
	if cmd.SysProcAttr == nil {
		t.Fatal("SysProcAttr is nil")
	}
	if !cmd.SysProcAttr.HideWindow {
		t.Error("expected HideWindow=true")
	}
	if cmd.SysProcAttr.CreationFlags&CreateNoWindow == 0 {
		t.Errorf("expected CREATE_NO_WINDOW (0x%x) in CreationFlags, got 0x%x", CreateNoWindow, cmd.SysProcAttr.CreationFlags)
	}

	// Preserves pre-existing flags such as CREATE_NEW_PROCESS_GROUP.
	cmd2 := exec.Command("cmd.exe", "/c", "echo", "hi")
	cmd2.SysProcAttr = &syscall.SysProcAttr{CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP}
	HideWindow(cmd2)
	want := uint32(syscall.CREATE_NEW_PROCESS_GROUP | CreateNoWindow)
	if cmd2.SysProcAttr.CreationFlags != want {
		t.Errorf("CreationFlags = 0x%x, want 0x%x", cmd2.SysProcAttr.CreationFlags, want)
	}
}
