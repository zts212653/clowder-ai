//go:build windows

package runtime

import (
	"os/exec"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

func isTextFileBusy(error) bool {
	return false
}

func configureProcessGroup(cmd *exec.Cmd) {
	procutil.HideWindow(cmd)
	// Replace CommandContext's root-only cancellation for login and probes.
	if cmd.Cancel != nil {
		cmd.Cancel = func() error { return procutil.KillProcessTree(cmd) }
	}
	cmd.SysProcAttr.CreationFlags |= syscall.CREATE_NEW_PROCESS_GROUP
}

// processGuard binds a child process tree to a Windows Job Object configured with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and also snapshots live descendant PIDs (with
// kernel creation timestamps to prevent PID-reuse mistakes). Combining both ensures:
//   - Job Object catches orphaned children whose intermediate parent already exited
//     (e.g. CodeAgent's .bat -> bash -> ping or detached node hooks).
//   - Pre-kill PID snapshots catch Store/MSIX App Execution Aliases (e.g. Relay's
//     WindowsApps\pwsh.EXE -> PING.EXE) that Windows activates outside caller Jobs.
type processGuard struct {
	mu       sync.Mutex
	job      windows.Handle
	root     procutil.ProcessIdentity
	recorded procutil.ProcessTree
}

func attachProcessGuard(cmd *exec.Cmd) *processGuard {
	g := &processGuard{}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.WithHandle(func(handle uintptr) {
			h := windows.Handle(handle)
			g.root = procutil.ProcessIdentity{PID: uint32(cmd.Process.Pid), Created: procutil.ProcessCreation(h)}
			g.job = bindJob(h)
		})
	}
	return g
}

func bindJob(proc windows.Handle) windows.Handle {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil || windows.AssignProcessToJobObject(job, proc) != nil {
		_ = windows.CloseHandle(job)
		return 0
	}
	return job
}

// SnapshotTree captures escapees before protocol cancellation breaks the parent chain.
func (g *processGuard) SnapshotTree(cmd *exec.Cmd) {
	if g == nil || cmd == nil || cmd.Process == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.recorded.Snapshot(cmd.Process, g.root)
}

func (g *processGuard) Terminate(cmd *exec.Cmd, _ time.Duration, _ <-chan struct{}) {
	g.KillNow(cmd)
}

func (g *processGuard) KillNow(cmd *exec.Cmd) {
	if g == nil {
		killProcessTreeNow(cmd)
		return
	}
	g.SnapshotTree(cmd)
	g.Close()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

// Close may run first from waitAndFinish. Drain recorded escapees even when
// Wait has already released the root handle and no new snapshot is possible.
func (g *processGuard) Close() {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.root = procutil.ProcessIdentity{}
	g.recorded.Terminate()
	g.recorded = nil
	if g.job != 0 {
		_ = windows.CloseHandle(g.job) // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
		g.job = 0
	}
}

func terminateProcessTree(cmd *exec.Cmd, _ time.Duration, _ <-chan struct{}) {
	killProcessTreeNow(cmd)
}

func killProcessTreeNow(cmd *exec.Cmd) {
	_ = procutil.KillProcessTree(cmd)
}
