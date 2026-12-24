//go:build darwin && !ios && !purego

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa

#import <Cocoa/Cocoa.h>
#include <dispatch/dispatch.h>

static void clowderHidePredecessorFromDock(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            if (NSApp == nil) {
                return;
            }
            for (NSWindow *win in [NSApp windows]) {
                [win orderOut:nil];
            }
            [[NSApp dockTile] setBadgeLabel:nil];
            [[NSApp dockTile] display];
            if (![NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited]) {
                [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
            }
        }
    });
}
*/
import "C"

func hidePredecessorFromDock() {
	C.clowderHidePredecessorFromDock()
}
