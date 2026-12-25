//go:build windows

package updater

import (
	"os"
	"os/exec"
	"strconv"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func termDesktopPIDOS(pid int) {
	if pid <= 0 {
		return
	}
	cmd := exec.Command("taskkill", "/PID", strconv.Itoa(pid))
	procutil.HideWindow(cmd)
	_ = cmd.Run()
}

func killDesktopPIDOS(pid int) {
	if pid <= 0 {
		return
	}
	if p, err := os.FindProcess(pid); err == nil {
		_ = p.Kill()
	}
}

func isDesktopLockHeldOS(_ string) (bool, bool) {
	return false, false
}
