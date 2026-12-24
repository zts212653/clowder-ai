//go:build darwin && !ios && !purego && wkwebviewlive

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

static void *clowderTestCreateHostWindow(void) {
    __block NSWindow *win = nil;
    void (^build)(void) = ^{
        [NSApplication sharedApplication];
        win = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 800, 600)
                                          styleMask:NSWindowStyleMaskTitled
                                            backing:NSBackingStoreBuffered
                                              defer:NO];
        WKWebViewConfiguration *cfg = [[[WKWebViewConfiguration alloc] init] autorelease];
        WKWebView *mainWV = [[[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 800, 600) configuration:cfg] autorelease];
        [[win contentView] addSubview:mainWV];
    };
    if ([NSThread isMainThread]) {
        build();
    } else {
        dispatch_sync(dispatch_get_main_queue(), build);
    }
    return (void *)win;
}

static void clowderTestPumpRunLoop(double seconds) {
    NSDate *until = [NSDate dateWithTimeIntervalSinceNow:seconds];
    [[NSRunLoop currentRunLoop] runMode:NSDefaultRunLoopMode beforeDate:until];
}

static void clowderTestCloseHostWindow(void *winPtr) {
    if (!winPtr) return;
    NSWindow *win = (NSWindow *)winPtr;
    [win close];
    [win release];
}
*/
import "C"
import "unsafe"

func darwinTestCreateHostWindow() unsafe.Pointer { return C.clowderTestCreateHostWindow() }
func darwinTestPumpRunLoop(seconds float64)      { C.clowderTestPumpRunLoop(C.double(seconds)) }
func darwinTestCloseHostWindow(p unsafe.Pointer) { C.clowderTestCloseHostWindow(p) }
