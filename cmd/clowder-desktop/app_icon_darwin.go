//go:build darwin && !ios && !purego

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa

#import <Cocoa/Cocoa.h>
#include <dispatch/dispatch.h>

static void clowderSetApplicationIconPNG(const void *bytes, size_t len) {
    if (bytes == NULL || len == 0) {
        return;
    }
    NSData *data = [NSData dataWithBytes:bytes length:len];
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            if (NSApp == nil) {
                return;
            }
            NSImage *img = [[NSImage alloc] initWithData:data];
            if (img == nil) {
                return;
            }
            [NSApp setApplicationIconImage:img];
            [[NSApp dockTile] display];
        }
    });
}
*/
import "C"

import (
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func applyPlatformAppIcon(_ *application.WebviewWindow, dark bool) {
	pngData := dockIconForTheme(dark)
	if len(pngData) == 0 {
		return
	}
	C.clowderSetApplicationIconPNG(unsafe.Pointer(&pngData[0]), C.size_t(len(pngData)))
}

func cleanupPlatformAppIcon() {}
