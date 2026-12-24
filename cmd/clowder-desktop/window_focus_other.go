//go:build !windows

package main

import "github.com/wailsapp/wails/v3/pkg/application"

func registerDeferredActivationFocus(*application.WebviewWindow, bool, func(), func() bool) {}

func embeddedBrowserOwnsActivation() bool { return false }

func desktopWindowProc(hwnd uintptr, msg uint32, wp, lp uintptr) (uintptr, bool) {
	return browserWindowProc(hwnd, msg, wp, lp)
}
