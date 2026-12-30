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

// ProcessTreeGuard tracks a started process group so callers can signal graceful
// shutdown (SIGTERM), force-kill the entire tree (SIGKILL), and reap lingering
// descendants without blocking on inherited stdio pipes.
type ProcessTreeGuard struct {
	pgid int
}

// AttachProcessTreeGuard binds a guard to a started command configured with ConfigureProcessTree.
func AttachProcessTreeGuard(cmd *exec.Cmd) *ProcessTreeGuard {
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 0 {
		return &ProcessTreeGuard{}
	}
	return &ProcessTreeGuard{pgid: cmd.Process.Pid}
}

// PrepareStop runs before stdin EOF is sent; Unix relies on process-group signals.
func (g *ProcessTreeGuard) PrepareStop() {}

// Signal sends SIGTERM to the entire process group to request graceful shutdown.
func (g *ProcessTreeGuard) Signal() {
	if g == nil || g.pgid <= 0 {
		return
	}
	_ = syscall.Kill(-g.pgid, syscall.SIGTERM)
}

// KillNow forcefully terminates the entire process group with SIGKILL.
func (g *ProcessTreeGuard) KillNow() {
	if g == nil || g.pgid <= 0 {
		return
	}
	_ = syscall.Kill(-g.pgid, syscall.SIGKILL)
}

// Close terminates any surviving descendants still in the process group after
// the root process exits (even if they redirected stdout/stderr).
func (g *ProcessTreeGuard) Close() {
	if g == nil || g.pgid <= 0 {
		return
	}
	pgid := g.pgid
	g.pgid = 0
	if errors.Is(syscall.Kill(-pgid, 0), syscall.ESRCH) {
		return
	}
	_ = syscall.Kill(-pgid, syscall.SIGKILL)
	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		if errors.Is(syscall.Kill(-pgid, 0), syscall.ESRCH) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}
