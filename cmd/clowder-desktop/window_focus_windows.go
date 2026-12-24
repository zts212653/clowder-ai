//go:build windows

package main

import (
	"github.com/wailsapp/wails/v3/pkg/application"
	w "github.com/wailsapp/wails/v3/pkg/w32"
)

var windowsFocusDeferrer = newWinFocusDeferrer(winFocusOps{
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
