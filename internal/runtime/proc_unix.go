//go:build !windows

package runtime

import (
	"errors"
	"os/exec"
	"syscall"
	"time"
)

func isTextFileBusy(err error) bool {
	return errors.Is(err, syscall.ETXTBSY)
}

func configureProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

type processGuard struct{}

func attachProcessGuard(*exec.Cmd) *processGuard {
	return &processGuard{}
}

func (g *processGuard) SnapshotTree(*exec.Cmd) {}

func (g *processGuard) Terminate(cmd *exec.Cmd, grace time.Duration, done <-chan struct{}) {
	terminateProcessTree(cmd, grace, done)
}

func (g *processGuard) KillNow(cmd *exec.Cmd) {
	killProcessTreeNow(cmd)
}

func (g *processGuard) Close() {}

func terminateProcessTree(cmd *exec.Cmd, grace time.Duration, done <-chan struct{}) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pgid := cmd.Process.Pid
	_ = syscall.Kill(-pgid, syscall.SIGTERM)
	if grace <= 0 {
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
		return
	}
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
	}
}

func killProcessTreeNow(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
}
