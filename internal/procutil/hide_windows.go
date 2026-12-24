//go:build windows

package procutil

import (
	"os/exec"
	"syscall"
)

// CreateNoWindow is the Win32 CREATE_NO_WINDOW creation flag (0x08000000).
// Setting HideWindow (SW_HIDE) alone still allocates a console host (conhost.exe
// or Windows Terminal OpenConsole.exe) when a GUI process (-H windowsgui) spawns
// console binaries or .cmd/.bat shims, causing flashing black console windows.
// CREATE_NO_WINDOW suppresses console window creation for the directly launched
// console child process; it is a per-process creation flag and does not enforce
// silence across the entire descendant process tree (e.g. .cmd/.bat shims or
// grandchildren can still create their own windows).
const CreateNoWindow = 0x08000000

// HideWindow configures cmd so it runs without creating or flashing a console
// window on Windows, preserving any existing SysProcAttr fields.
func HideWindow(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= CreateNoWindow
}
