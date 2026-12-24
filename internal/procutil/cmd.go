package procutil

import (
	"context"
	"os/exec"
)

// Command creates an *exec.Cmd configured via HideWindow so background
// subprocesses never flash console windows on Windows.
func Command(name string, args ...string) *exec.Cmd {
	cmd := exec.Command(name, args...)
	HideWindow(cmd)
	return cmd
}

// CommandContext creates a context-bound *exec.Cmd configured via HideWindow
// so background subprocesses never flash console windows on Windows.
func CommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	HideWindow(cmd)
	return cmd
}

// CommandContextTree creates a context-bound *exec.Cmd whose cancellation kills
// the entire process tree. The default exec.CommandContext Cancel function only
// kills the parent process, which can leave descendants alive after reparenting;
// replacing Cancel before Start routes cancellation through KillProcessTree.
func CommandContextTree(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	ConfigureProcessTree(cmd)
	cmd.Cancel = func() error {
		return KillProcessTree(cmd)
	}
	return cmd
}
