//go:build darwin && !ios && !purego

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa

#import <Cocoa/Cocoa.h>
#include <dispatch/dispatch.h>
#include <stdlib.h>
#include <string.h>

static void clowderSetDockBadgeLabel(const char *label) {
    char *copied = NULL;
    if (label != NULL && label[0] != '\0') {
        copied = strdup(label);
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            if (NSApp != nil) {
                NSString *nsLabel = nil;
                if (copied != NULL) {
                    nsLabel = [NSString stringWithUTF8String:copied];
                }
                [[NSApp dockTile] setBadgeLabel:nsLabel];
                [[NSApp dockTile] display];
            }
        }
        if (copied != NULL) {
            free(copied);
        }
    });
}
*/
import "C"

import (
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
)

type darwinDockBadge struct{}

func newPlatformDockBadge(_ *application.WebviewWindow) platformDockBadge {
	return &darwinDockBadge{}
}

func (d *darwinDockBadge) SetLabel(label string) error {
	if label == "" {
		C.clowderSetDockBadgeLabel(nil)
		return nil
	}
	cLabel := C.CString(label)
	defer C.free(unsafe.Pointer(cLabel))
	C.clowderSetDockBadgeLabel(cLabel)
	return nil
}

func (d *darwinDockBadge) Close() {
	C.clowderSetDockBadgeLabel(nil)
}
