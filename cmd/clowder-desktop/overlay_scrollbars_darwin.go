//go:build darwin && !ios && !purego

package main

/*
#cgo LDFLAGS: -framework Cocoa

void clowderEnableOverlayScrollbars(void);
*/
import "C"

func initPlatformOverlayScrollbars() {
	C.clowderEnableOverlayScrollbars()
}
