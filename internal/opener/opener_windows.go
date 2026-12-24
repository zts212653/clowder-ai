//go:build windows

package opener

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

func openOS(target string) error {
	verb, err := windows.UTF16PtrFromString("open")
	if err != nil {
		return err
	}
	value, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, verb, value, nil, nil, windows.SW_SHOWNORMAL)
}

// This fixed system action must never be accepted by OpenURL.
func OpenNotificationSettings() error {
	return openOS("ms-settings:notifications")
}

func isWindowsDriveRoot(path string) bool {
	return len(filepath.VolumeName(path)) == 2 && len(path) == 3 && os.IsPathSeparator(path[2])
}

// Explorer uses a non-standard /select, parser. Quote the path separately
// so commas and spaces stay part of the selected item.
func explorerCommandLine(path string) string {
	if isWindowsDriveRoot(path) {
		return fmt.Sprintf(`explorer.exe "%s"`, path)
	}
	return fmt.Sprintf(`explorer.exe /select,"%s"`, path)
}

func revealOS(path string, _ bool) error {
	cmd := exec.Command("explorer.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: explorerCommandLine(path)}
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}

// SHELLEXECUTEINFOW, including the hIcon/hMonitor union.
type shellExecuteInfo struct {
	size, mask                        uint32
	hwnd                              windows.Handle
	verb, file, parameters, directory *uint16
	show                              int32
	instance, idList, class, classKey uintptr
	hotKey                            uint32
	icon                              uintptr
	process                           windows.Handle
}

var shellExecuteEx = windows.NewLazySystemDLL("shell32.dll").NewProc("ShellExecuteExW")

func openURL(target string) error {
	file, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	verb, _ := windows.UTF16PtrFromString("open")
	const (
		seeMaskNoCloseProcess = 0x40
		seeMaskNoAsync        = 0x100
		seeMaskFlagNoUI       = 0x400
	)
	info := shellExecuteInfo{mask: seeMaskNoCloseProcess | seeMaskNoAsync | seeMaskFlagNoUI, verb: verb, file: file, show: windows.SW_SHOWNORMAL}
	info.size = uint32(unsafe.Sizeof(info))
	ok, _, err := shellExecuteEx.Call(uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		return fmt.Errorf("ShellExecuteExW: %w", err)
	}
	return checkLaunch(info.process)
}

func checkLaunch(process windows.Handle) error {
	if process == 0 {
		// Shell activation without a new process.
		return nil
	}
	defer windows.CloseHandle(process)
	state, err := windows.WaitForSingleObject(process, 1000)
	if err != nil {
		return err
	}
	if state != windows.WAIT_OBJECT_0 {
		return nil
	}
	var code uint32
	if err := windows.GetExitCodeProcess(process, &code); err != nil {
		return err
	}
	return launchResult(code)
}

func launchResult(code uint32) error {
	if code == 0 {
		return nil
	}
	reason := ErrBrowserLaunchFailed
	const chromiumProfileInUse = 21
	if code == chromiumProfileInUse {
		reason = ErrBrowserProfileInUse
	}
	return &LaunchError{ExitCode: code, Err: reason}
}
