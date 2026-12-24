//go:build !darwin || ios || purego

package main

func initPlatformOverlayScrollbars() {}

func newPlatformQuickBrowserChromeHost() quickBrowserChromeHost {
	return nil
}
