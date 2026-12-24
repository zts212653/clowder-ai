#import <Cocoa/Cocoa.h>

void clowderEnableOverlayScrollbars(void) {
    @autoreleasepool {
        // App-local user defaults domain only (does not alter global macOS settings).
        // Tells AppKit and WKWebView to use sleek auto-hiding overlay scrollbars
        // even when an external mouse is connected.
        [[NSUserDefaults standardUserDefaults] setObject:@"WhenScrolling" forKey:@"AppleShowScrollBars"];
    }
}
