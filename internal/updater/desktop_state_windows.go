//go:build windows

package updater

import (
	"errors"
	"os/exec"
	"strconv"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

const winProcessStillActive = 259

func isDesktopPIDAliveOS(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return errors.Is(err, windows.ERROR_ACCESS_DENIED)
	}
	defer windows.CloseHandle(h)
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	return code == winProcessStillActive
}

func termDesktopPIDOS(pid int) {
	if pid <= 0 {
		return
	}
	cmd := exec.Command("taskkill", "/T", "/PID", strconv.Itoa(pid))
	procutil.HideWindow(cmd)
	_ = cmd.Run()
}

func killDesktopPIDOS(pid int) {
	if pid <= 0 {
		return
	}
	cmd := exec.Command("taskkill", "/F", "/T", "/PID", strconv.Itoa(pid))
	procutil.HideWindow(cmd)
	_ = cmd.Run()
}

func isDesktopLockHeldOS(_ string) (bool, bool) {
	return false, false
}
