//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	winProcessQueryLimitedInfo = 0x1000
	winStillActive             = 259
)

func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := syscall.OpenProcess(winProcessQueryLimitedInfo, false, uint32(pid))
	if err != nil {
		return false
	}
	defer syscall.CloseHandle(h)

	var code uint32
	if err := syscall.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	return code == winStillActive
}

func configureDetachedServer(cmd *exec.Cmd) {
	procutil.HideWindow(cmd)
	cmd.SysProcAttr.CreationFlags |= syscall.CREATE_NEW_PROCESS_GROUP
}

func runHiddenTaskkill(args ...string) error {
	tk := exec.Command("taskkill", args...)
	procutil.HideWindow(tk)
	return tk.Run()
}

func stopServerProcess(pid int, force bool) error {
	if !isProcessAlive(pid) {
		return nil
	}
	pidStr := strconv.Itoa(pid)
	if !force {
		if err := runHiddenTaskkill("/T", "/PID", pidStr); err == nil {
			if waitForProcessExit(pid, 8*time.Second) {
				return nil
			}
		}
	}
	// Detached headless processes on Windows reject WM_CLOSE from non-forced taskkill;
	// force-terminate the process tree (working-topic guard has already been checked).
	if err := runHiddenTaskkill("/F", "/T", "/PID", pidStr); err != nil {
		if proc, findErr := os.FindProcess(pid); findErr == nil {
			_ = proc.Kill()
		}
	}
	if !waitForProcessExit(pid, 5*time.Second) {
		return fmt.Errorf("等待进程 pid=%d 退出超时", pid)
	}
	return nil
}
