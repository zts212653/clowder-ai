//go:build windows

package main

import (
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

// stubTrayDeps replaces the two Win32 probes for the duration of a subtest.
func stubTrayDeps(t *testing.T, find func() uintptr, probe func(uintptr) (uintptr, error)) {
	t.Helper()
	origFind, origProbe := trayFindWindowW, trayProbeMessage
	trayFindWindowW, trayProbeMessage = find, probe
	t.Cleanup(func() {
		trayFindWindowW, trayProbeMessage = origFind, origProbe
	})
}

func TestPlatformTrayAvailable(t *testing.T) {
	for _, tc := range []struct {
		name      string
		hwnd, ret uintptr
		err       error
		reason    string
	}{
		{"missing", 0, 1, nil, "Shell_TrayWnd not found"},
		{"denied", 1, 0, windows.ERROR_ACCESS_DENIED, "Shell_TrayWnd access denied (UIPI integrity level mismatch)"},
		{"timeout", 1, 0, windows.ERROR_TIMEOUT, "Shell_TrayWnd probe timed out"},
		{"other", 1, 0, windows.ERROR_INVALID_HANDLE, "Shell_TrayWnd probe failed: " + windows.ERROR_INVALID_HANDLE.Error()},
		{"nil", 1, 0, nil, "Shell_TrayWnd probe failed"},
		{"zero error", 1, 0, windows.ERROR_SUCCESS, "Shell_TrayWnd probe failed"},
		{"delivered", 1, 1, nil, ""},
		{"stale error", 1, 1, windows.ERROR_ACCESS_DENIED, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stubTrayDeps(t, func() uintptr { return tc.hwnd }, func(uintptr) (uintptr, error) { return tc.ret, tc.err })
			if ok, reason := platformTrayAvailable(); ok != (tc.reason == "") || reason != tc.reason {
				t.Fatalf("got (%v, %q), want reason %q", ok, reason, tc.reason)
			}
		})
	}
}

func TestTrayRegistrationFailure(t *testing.T) {
	orig := trayRegisterMessage
	t.Cleanup(func() { trayRegisterMessage = orig })
	stubTrayDeps(t, func() uintptr { return 1 }, realTrayProbeMessage)
	for _, err := range []error{nil, windows.ERROR_SUCCESS, windows.ERROR_ACCESS_DENIED} {
		trayRegisterMessage = func() (uintptr, error) { return 0, err }
		want := "RegisterWindowMessageW failed"
		if err == windows.ERROR_ACCESS_DENIED {
			want += ": " + err.Error()
			if _, got := realTrayProbeMessage(1); !errors.Is(got, err) {
				t.Fatalf("lost registration error: %v", got)
			}
		}
		if ok, reason := platformTrayAvailable(); ok || reason != want {
			t.Fatalf("got (%v, %q), want %q", ok, reason, want)
		}
	}
}

// TestTrayProbeMessageIsUIPIProtected pins the producer: the probe must use a
// registered (>= 0xC000, non-exempt) message rather than WM_NULL, whose reply
// UIPI exempts and which therefore hides an integrity mismatch.
func TestTrayProbeMessageIsUIPIProtected(t *testing.T) {
	origSend := traySendMessageTimeoutW
	t.Cleanup(func() { traySendMessageTimeoutW = origSend })

	var sentID uintptr
	traySendMessageTimeoutW = func(hwnd, msg, wParam, lParam, flags, timeout, result uintptr) (uintptr, uintptr, error) {
		if result != 0 {
			t.Fatalf("lpdwResult = %x, want 0", result)
		}
		sentID = msg
		return 1, 0, nil
	}
	if _, err := realTrayProbeMessage(0x100E8); err != nil {
		t.Fatalf("realTrayProbeMessage failed: %v", err)
	}
	msgID := sentID
	if msgID < 0xC000 {
		t.Fatalf("expected realTrayProbeMessage to send a registered message >= 0xC000, got 0x%X", msgID)
	}
}
