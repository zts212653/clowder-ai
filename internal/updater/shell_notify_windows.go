//go:build windows

package updater

import (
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

// notifyWindowsShellIconUpdated nudges Windows Explorer to refresh cached
// icons for the replaced desktop executable (desktop/Start Menu/taskbar).
func notifyWindowsShellIconUpdated(exePath string) {
	if err := procSHChangeNotify.Find(); err != nil {
		return
	}
	if trimmed := strings.TrimSpace(exePath); trimmed != "" {
		if ptr, err := syscall.UTF16PtrFromString(trimmed); err == nil {
			_, _, _ = procSHChangeNotify.Call(
				shcneUpdateItem,
				shcnfPathW|shcnfFlushNoWait,
				uintptr(unsafe.Pointer(ptr)),
				0,
			)
		}
	}
	_, _, _ = procSHChangeNotify.Call(
		shcneAssocChanged,
		shcnfIDList|shcnfFlushNoWait,
		0,
		0,
	)
}
