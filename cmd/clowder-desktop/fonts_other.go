//go:build !windows && !(darwin && !ios && !purego)

package main

func supportsSystemFontsPlatform() bool { return false }

func enumerateSystemFontsNative() ([]desktopFontFamily, bool, error) {
	return nil, false, nil
}
