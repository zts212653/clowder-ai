//go:build !windows

package procutil

import (
	"errors"
	"os/exec"
	"syscall"
	"time"
)

// ConfigureProcessTree puts cmd in its own process group so the whole process
// tree can be terminated together on Unix.
func ConfigureProcessTree(cmd *exec.Cmd) {
	HideWindow(cmd)
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setpgid = true
}

// KillProcessTree terminates cmd and every process in its process group.
func KillProcessTree(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pid := cmd.Process.Pid
	if pid <= 0 {
		return nil
	}
	termErr := syscall.Kill(-pid, syscall.SIGTERM)
	if termErr == nil {
		time.Sleep(300 * time.Millisecond)
	}
	killErr := syscall.Kill(-pid, syscall.SIGKILL)
	if errors.Is(killErr, syscall.ESRCH) {
		killErr = nil
	}
	if killErr != nil {
		return killErr
	}
	if errors.Is(termErr, syscall.ESRCH) {
		return nil
	}
	return termErr
}
