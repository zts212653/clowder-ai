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

static WKWebView *clowderTestMainWebView(void *winPtr) {
    return (WKWebView *)[[(NSWindow *)winPtr contentView] subviews].firstObject;
}

static void clowderTestLoadMain(void *winPtr, const char *html) {
    [clowderTestMainWebView(winPtr) loadHTMLString:@(html) baseURL:nil];
}

static char *clowderTestMainTitle(void *winPtr) {
    return strdup(clowderTestMainWebView(winPtr).title.UTF8String ?: "");
}

extern void CGEventSetWindowLocation(CGEventRef event, CGPoint point);

// Same fields as the mouse tools that turn side buttons into navigation swipes.
static CGEventRef clowderTestSwipe(int direction, int phase) {
    CGEventRef event = CGEventCreate(NULL);
    CGEventSetIntegerValueField(event, 55, 29);
    CGEventSetIntegerValueField(event, 110, 16);
    CGEventSetIntegerValueField(event, 115, direction);
    CGEventSetIntegerValueField(event, 132, phase);
    return event;
}

static void clowderTestSideInput(void *winPtr, double x, double yFromTop, int button, int swipe) {
    NSWindow *win = (NSWindow *)winPtr;
    CGEventRef events[2];
    if (swipe) {
        events[0] = clowderTestSwipe(button == 3 ? 4 : 8, 1);
        events[1] = clowderTestSwipe(0, 4);
    } else {
        events[0] = CGEventCreateMouseEvent(NULL, kCGEventOtherMouseDown, CGPointZero, button);
        events[1] = CGEventCreateMouseEvent(NULL, kCGEventOtherMouseUp, CGPointZero, button);
    }
    for (int i = 0; i < 2; i++) {
        CGEventSetIntegerValueField(events[i], 51, win.windowNumber);
        CGEventSetWindowLocation(events[i], CGPointMake(x, yFromTop));
        [NSApp postEvent:[NSEvent eventWithCGEvent:events[i]] atStart:NO];
        CFRelease(events[i]);
        NSEvent *next;
        while ((next = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:nil inMode:NSDefaultRunLoopMode dequeue:YES])) {
            [NSApp sendEvent:next];
        }
    }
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

func darwinTestLoadMain(win unsafe.Pointer, html string) {
	raw := C.CString(html)
	defer C.free(unsafe.Pointer(raw))
	C.clowderTestLoadMain(win, raw)
}

func darwinTestMainTitle(win unsafe.Pointer) string {
	raw := C.clowderTestMainTitle(win)
	defer C.free(unsafe.Pointer(raw))
	return C.GoString(raw)
}

func darwinTestSideInput(win unsafe.Pointer, x, yFromTop float64, button int, swipe bool) {
	flag := C.int(0)
	if swipe {
		flag = 1
	}
	C.clowderTestSideInput(win, C.double(x), C.double(yFromTop), C.int(button), flag)
}

func darwinTestCreateHostWindow() unsafe.Pointer { return C.clowderTestCreateHostWindow() }
func darwinTestPumpRunLoop(seconds float64)      { C.clowderTestPumpRunLoop(C.double(seconds)) }
func darwinTestCloseHostWindow(p unsafe.Pointer) { C.clowderTestCloseHostWindow(p) }
