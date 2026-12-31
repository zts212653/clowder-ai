//go:build windows

package updater

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

const (
	shcneUpdateItem   = 0x00002000
	shcneAssocChanged = 0x08000000
	shcnfIDList       = 0x0000
	shcnfPathW        = 0x0005
	shcnfFlushNoWait  = 0x2000
)

var (
	shell32DLL         = syscall.NewLazyDLL("shell32.dll")
	procSHChangeNotify = shell32DLL.NewProc("SHChangeNotify")
)

func notifyWindowsShellItem(itemPath string) {
	trimmed := strings.TrimSpace(itemPath)
	if trimmed == "" {
		return
	}
	if ptr, err := syscall.UTF16PtrFromString(trimmed); err == nil {
		_, _, _ = procSHChangeNotify.Call(
			shcneUpdateItem,
			shcnfPathW|shcnfFlushNoWait,
			uintptr(unsafe.Pointer(ptr)),
			0,
		)
	}
}

func existingWindowsDesktopShortcuts() []string {
	var out []string
	if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
		p := filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Clowder AI.lnk")
		if _, err := os.Stat(p); err == nil {
			out = append(out, p)
		}
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		p := filepath.Join(home, "Desktop", "Clowder AI.lnk")
		if _, err := os.Stat(p); err == nil {
			out = append(out, p)
		}
	}
	return out
}

// NotifyWindowsShellIconUpdated nudges Windows Explorer to refresh cached
// icons for the replaced desktop executable and any existing Clowder AI shortcuts.
func NotifyWindowsShellIconUpdated(exePath string) {
	notifyWindowsShellIconUpdated(exePath)
}

func notifyWindowsShellIconUpdated(exePath string) {
	if err := procSHChangeNotify.Find(); err != nil {
		return
	}
	notifyWindowsShellItem(exePath)
	for _, lnk := range existingWindowsDesktopShortcuts() {
		notifyWindowsShellItem(lnk)
	}
	_, _, _ = procSHChangeNotify.Call(
		shcneAssocChanged,
		shcnfIDList|shcnfFlushNoWait,
		0,
		0,
	)
}
