//go:build !windows

package handoff

import (
	"os/exec"
	"syscall"
)

func configureDetachedServeProcess(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setsid = true
}
