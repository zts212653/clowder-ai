//go:build !windows && !(darwin && !ios && !purego)

package main

import "github.com/wailsapp/wails/v3/pkg/application"

func supportsEmbeddedBrowserPlatform() bool { return false }

func installBrowser(*desktopBridge, *application.WebviewWindow) {}

func browserWindowProc(uintptr, uint32, uintptr, uintptr) (uintptr, bool) { return 0, false }

func embeddedBrowserHandleReload() bool { return false }
