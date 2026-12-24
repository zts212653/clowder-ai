//go:build windows

package main

import (
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modTrayUser32                 = windows.NewLazySystemDLL("user32.dll")
	procTrayFindWindowW           = modTrayUser32.NewProc("FindWindowW")
	procTraySendMessageTimeoutW   = modTrayUser32.NewProc("SendMessageTimeoutW")
	procTrayRegisterWindowMessage = modTrayUser32.NewProc("RegisterWindowMessageW")
)

const (
	// Messages below WM_USER (0x0400), notably WM_NULL, are exempt from UIPI: a
	// Medium-integrity process still gets a normal reply from a High-integrity
	// Shell_TrayWnd, so probing WM_NULL can never detect an integrity mismatch.
	// A registered (>= 0xC000) message is not exempt, so UIPI blocks it with
	// ERROR_ACCESS_DENIED when the calling process cannot reach the tray.
	trayProbeMessageName = "ClowderTrayUIPIProbe"
	traySmtoAbortIfHung  = 0x0002
	trayProbeTimeoutMs   = 500
)

var (
	// trayFindWindowW locates the Windows taskbar (Shell_TrayWnd). A nil result
	// reports "not found".
	trayFindWindowW func() uintptr = realTrayFindWindowW
	// trayProbeMessage sends the UIPI probe and reports the SendMessageTimeoutW
	// return value plus its GetLastError.
	trayProbeMessage func(hwnd uintptr) (ret uintptr, callErr error) = realTrayProbeMessage
)

func realTrayFindWindowW() uintptr {
	className, err := windows.UTF16PtrFromString("Shell_TrayWnd")
	if err != nil {
		return 0
	}
	hwnd, _, _ := procTrayFindWindowW.Call(uintptr(unsafe.Pointer(className)), 0)
	return hwnd
}

var errTrayRegister = errors.New("RegisterWindowMessageW failed")
var trayRegisterMessage = func() (uintptr, error) {
	msg, err := windows.UTF16PtrFromString(trayProbeMessageName)
	if err != nil {
		return 0, err
	}
	msgID, _, err := procTrayRegisterWindowMessage.Call(uintptr(unsafe.Pointer(msg)))
	return msgID, err
}

func realTrayProbeMessage(hwnd uintptr) (uintptr, error) {
	msgID, err := trayRegisterMessage()
	if msgID == 0 {
		if err != nil && !errors.Is(err, windows.ERROR_SUCCESS) {
			return 0, fmt.Errorf("%w: %w", errTrayRegister, err)
		}
		return 0, errTrayRegister
	}

	ret, _, callErr := traySendMessageTimeoutW(
		hwnd,
		msgID,
		0,
		0,
		traySmtoAbortIfHung,
		trayProbeTimeoutMs,
		0,
	)
	return ret, callErr
}

// traySendMessageTimeoutW is a seam over SendMessageTimeoutW so tests can
// observe the message id the production probe actually sends.
var traySendMessageTimeoutW = realTraySendMessageTimeoutW

func realTraySendMessageTimeoutW(hwnd, msg, wParam, lParam, flags, timeout, result uintptr) (uintptr, uintptr, error) {
	return procTraySendMessageTimeoutW.Call(hwnd, msg, wParam, lParam, flags, timeout, result)
}

func platformTrayAvailable() (bool, string) {
	hwnd := trayFindWindowW()
	if hwnd == 0 {
		return false, "Shell_TrayWnd not found"
	}
	ret, callErr := trayProbeMessage(hwnd)
	if ret != 0 {
		return true, ""
	}
	if errors.Is(callErr, errTrayRegister) {
		return false, callErr.Error()
	}
	if errors.Is(callErr, windows.ERROR_ACCESS_DENIED) {
		return false, "Shell_TrayWnd access denied (UIPI integrity level mismatch)"
	}
	if errors.Is(callErr, windows.ERROR_TIMEOUT) {
		return false, "Shell_TrayWnd probe timed out"
	}
	if callErr != nil && !errors.Is(callErr, windows.ERROR_SUCCESS) {
		return false, "Shell_TrayWnd probe failed: " + callErr.Error()
	}
	return false, "Shell_TrayWnd probe failed"
}
