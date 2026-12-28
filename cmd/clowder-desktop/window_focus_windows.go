//go:build windows

package main

import (
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	w "github.com/wailsapp/wails/v3/pkg/w32"
)

// lparamWinRect maps WM_NCCALCSIZE lParam (OS-owned NCCALCSIZE_PARAMS.rgrc[0],
// layout-identical to w32.RECT) without converting uintptr directly to unsafe.Pointer.
func lparamWinRect(lp uintptr) *winRect {
	if lp == 0 {
		return nil
	}
	return *(**winRect)(unsafe.Pointer(&lp))
}

var windowsFocusDeferrer = newWinFocusDeferrer(winFocusOps{
	taskbarCreatedMsg: w.RegisterWindowMessage(w.MustStringToUTF16Ptr("TaskbarCreated")),
	defWindowProc: func(hwnd uintptr, msg uint32, wp, lp uintptr) uintptr {
		return w.DefWindowProc(w.HWND(hwnd), msg, wp, lp)
	},
	extendFrame: func(hwnd uintptr) {
		_ = w.ExtendFrameIntoClientArea(hwnd, true)
	},
	postMessage: func(hwnd uintptr, msg uint32, wp, lp uintptr) {
		w.PostMessage(w.HWND(hwnd), msg, wp, lp)
	},
	foregroundWindow: func() uintptr {
		return uintptr(w.GetForegroundWindow())
	},
	isWindowEnabled: func(hwnd uintptr) bool {
		return w.IsWindowEnabled(w.HWND(hwnd))
	},
	isMaximised: func(hwnd uintptr) bool {
		return uint32(w.GetWindowLong(w.HWND(hwnd), w.GWL_STYLE))&w.WS_MAXIMIZE != 0
	},
	isVisible: func(hwnd uintptr) bool {
		return w.IsWindowVisible(w.HWND(hwnd))
	},
	workArea: func(hwnd uintptr, rect *winRect) (winRect, bool) {
		var hMon w.HMONITOR
		if rect != nil {
			rc := w.RECT{Left: rect.Left, Top: rect.Top, Right: rect.Right, Bottom: rect.Bottom}
			hMon = w.MonitorFromRect(&rc, w.MONITOR_DEFAULTTONEAREST)
		}
		if hMon == 0 {
			hMon = w.MonitorFromWindow(w.HWND(hwnd), w.MONITOR_DEFAULTTONEAREST)
		}
		var mi w.MONITORINFO
		mi.CbSize = uint32(unsafe.Sizeof(mi))
		if hMon == 0 || !w.GetMonitorInfo(hMon, &mi) {
			return winRect{}, false
		}
		r := winRect{mi.RcWork.Left, mi.RcWork.Top, mi.RcWork.Right, mi.RcWork.Bottom}
		return r, !r.empty()
	},
	windowRect: func(hwnd uintptr) (winRect, bool) {
		r := w.GetWindowRect(w.HWND(hwnd))
		if r == nil {
			return winRect{}, false
		}
		rect := winRect{r.Left, r.Top, r.Right, r.Bottom}
		return rect, !rect.empty()
	},
	clientScreenRect: func(hwnd uintptr) (winRect, bool) {
		h := w.HWND(hwnd)
		if !w.IsWindow(h) {
			return winRect{}, false
		}
		cr := w.GetClientRect(h)
		sx, sy := w.ClientToScreen(h, 0, 0)
		return winRect{int32(sx), int32(sy), int32(sx) + cr.Right - cr.Left, int32(sy) + cr.Bottom - cr.Top}, true
	},
	nccalcRect: lparamWinRect,
	setWindowRect: func(hwnd uintptr, r winRect) {
		w.SetWindowPos(w.HWND(hwnd), 0, int(r.Left), int(r.Top), int(r.Right-r.Left), int(r.Bottom-r.Top),
			w.SWP_NOZORDER|w.SWP_NOACTIVATE|w.SWP_NOOWNERZORDER|w.SWP_FRAMECHANGED)
	},
})

func registerDeferredActivationFocus(
	win *application.WebviewWindow,
	frameless bool,
	onActivated func(),
	shouldSkipFocus func() bool,
) {
	if win == nil {
		return
	}
	windowsFocusDeferrer.register(&trackedWin{
		resolveHWND: func() uintptr {
			return uintptr(win.NativeWindow())
		},
		frameless:       frameless,
		focus:           win.Focus,
		isMinimised:     win.IsMinimised,
		isFullscreen:    win.IsFullscreen,
		onActivated:     onActivated,
		shouldSkipFocus: shouldSkipFocus,
	})
}

func embeddedBrowserOwnsActivation() bool {
	return browser != nil && !browser.closed && !browser.hidden && (browser.restore || browser.focused)
}

func desktopWindowProc(hwnd uintptr, msg uint32, wp, lp uintptr) (uintptr, bool) {
	if ret, handled := browserWindowProc(hwnd, msg, wp, lp); handled {
		return ret, true
	}
	return windowsFocusDeferrer.handleMessage(hwnd, msg, wp, lp)
}
