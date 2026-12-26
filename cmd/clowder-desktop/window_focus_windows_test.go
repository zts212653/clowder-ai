//go:build windows

package main

import (
	"runtime"
	"syscall"
	"testing"
	"unsafe"

	w "github.com/wailsapp/wails/v3/pkg/w32"
)

// serial: registers a Win32 window class and creates a hidden HWND on a locked OS thread.
func TestWindowsMaximisedFramelessWorkAreaClampLiveHWND(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	var (
		activeDeferrer *winFocusDeferrer
		forceStale     = true
	)
	wndProc := func(hwnd w.HWND, msg uint32, wp, lp uintptr) uintptr {
		if msg == w.WM_NCCALCSIZE && wp != 0 && lp != 0 && forceStale {
			var mi w.MONITORINFO
			mi.CbSize = uint32(unsafe.Sizeof(mi))
			if w.GetMonitorInfo(w.MonitorFromWindow(hwnd, w.MONITOR_DEFAULTTONEAREST), &mi) {
				if rc := lparamWinRect(lp); rc != nil {
					*rc = winRect{mi.RcMonitor.Left, mi.RcMonitor.Top, mi.RcMonitor.Right, mi.RcMonitor.Bottom}
				}
				return 0
			}
		}
		if activeDeferrer != nil {
			if ret, handled := activeDeferrer.handleMessage(uintptr(hwnd), msg, wp, lp); handled {
				return ret
			}
		}
		return w.DefWindowProc(hwnd, msg, wp, lp)
	}

	className := w.MustStringToUTF16Ptr("ClowderWorkAreaTestClass")
	hInst := w.GetModuleHandle("")
	wc := w.WNDCLASSEX{
		Size:      uint32(unsafe.Sizeof(w.WNDCLASSEX{})),
		WndProc:   syscall.NewCallback(wndProc),
		Instance:  hInst,
		ClassName: className,
	}
	w.RegisterClassEx(&wc)

	// Hidden maximized WS_OVERLAPPEDWINDOW (no WS_VISIBLE) avoids flashing/focus theft.
	hwnd := w.CreateWindowEx(0, className, w.MustStringToUTF16Ptr("ClowderWorkAreaTest"),
		w.WS_OVERLAPPEDWINDOW|w.WS_MAXIMIZE, 100, 100, 800, 600, 0, 0, hInst, nil)
	if hwnd == 0 {
		t.Fatal("CreateWindowEx failed")
	}
	defer w.DestroyWindow(hwnd)

	ops := windowsFocusDeferrer.ops
	wantWork, ok := ops.workArea(uintptr(hwnd), nil)
	if !ok || wantWork.empty() {
		t.Fatalf("workArea failed: ok=%v rect=%+v", ok, wantWork)
	}
	var beforeWP w.WINDOWPLACEMENT
	beforeWP.Length = uint32(unsafe.Sizeof(beforeWP))
	if !w.GetWindowPlacement(hwnd, &beforeWP) {
		t.Fatal("GetWindowPlacement failed")
	}

	ops.isVisible = func(uintptr) bool { return true }
	d := newWinFocusDeferrer(ops)
	d.register(&trackedWin{
		hwnd:         uintptr(hwnd),
		frameless:    true,
		isMinimised:  func() bool { return false },
		isFullscreen: func() bool { return false },
	})
	activeDeferrer, forceStale = d, false

	if _, handled := d.handleMessage(uintptr(hwnd), winRefreshMaximisedWorkArea, 0, 0); !handled {
		t.Fatal("expected winRefreshMaximisedWorkArea to be handled")
	}
	gotClient, ok := ops.clientScreenRect(uintptr(hwnd))
	if !ok || gotClient != wantWork {
		t.Fatalf("clientScreenRect = (%+v, %v), want live rcWork %+v", gotClient, ok, wantWork)
	}
	if !ops.isMaximised(uintptr(hwnd)) {
		t.Fatal("expected WS_MAXIMIZE to remain set after work-area refresh")
	}
	var afterWP w.WINDOWPLACEMENT
	afterWP.Length = uint32(unsafe.Sizeof(afterWP))
	if !w.GetWindowPlacement(hwnd, &afterWP) || afterWP.RcNormalPosition != beforeWP.RcNormalPosition {
		t.Fatalf("restore rect changed: got %+v, want %+v", afterWP.RcNormalPosition, beforeWP.RcNormalPosition)
	}
}
