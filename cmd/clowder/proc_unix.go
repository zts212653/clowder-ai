//go:build !windows

package main

import (
	"errors"
	"fmt"
	"os/exec"
	"syscall"
	"time"
)

func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

func configureDetachedServer(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}

func stopServerProcess(pid int, force bool) error {
	if err := syscall.Kill(pid, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
		return fmt.Errorf("send SIGTERM to pid %d: %w", pid, err)
	}
	if !waitForProcessExit(pid, 8*time.Second) {
		if force {
			_ = syscall.Kill(pid, syscall.SIGKILL)
			_ = waitForProcessExit(pid, 2*time.Second)
		} else {
			return fmt.Errorf("等待进程 pid=%d 退出超时，可加 --force 强制结束", pid)
		}
	}
	return nil
}
