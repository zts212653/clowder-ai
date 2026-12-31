// Included once, after the private tab declarations and clowderEBAction.

static WKWebView *clowderNavWebViewUnder(NSEvent *event) {
    NSView *content = event.window.contentView;
    NSView *view = [content hitTest:[content.superview convertPoint:event.locationInWindow fromView:nil]];
    while (view != nil && ![view isKindOfClass:[WKWebView class]]) view = view.superview;
    return (WKWebView *)view;
}

// WKWebView does nothing with the mouse side buttons, and some mouse drivers send them as a swipe instead.
// Over a browser tab they move that tab. Over our own UI both become a side-button click on the page, which
// decides what Back means there. That also covers previews, whose frames keep real clicks to themselves.
void clowderNavInstall(void *nsWindowPtr) {
    static id monitor = nil;
    static NSWindow *window = nil;
    window = (NSWindow *)nsWindowPtr;
    if (monitor != nil) return;
    NSEventMask mask = NSEventMaskOtherMouseDown | NSEventMaskOtherMouseUp | NSEventMaskSwipe;
    monitor = [[NSEvent addLocalMonitorForEventsMatchingMask:mask handler:^NSEvent *(NSEvent *event) {
        if (event.window != window || window.attachedSheet != nil) return event;
        NSInteger button = 0;
        if (event.type != NSEventTypeSwipe) button = event.buttonNumber;
        else if (event.deltaX != 0) button = event.deltaX > 0 ? 3 : 4;
        WKWebView *page = clowderNavWebViewUnder(event);
        if ((button != 3 && button != 4) || page == nil) return event;
        if (event.type == NSEventTypeOtherMouseDown) return nil;

        if ([(id)page.navigationDelegate isKindOfClass:[ClowderEBTabDelegate class]]) {
            ClowderEBTabDelegate *owner = (ClowderEBTabDelegate *)page.navigationDelegate;
            // With nowhere to go, the action would report the page still loading as cancelled.
            BOOL canGo = button == 3 ? page.canGoBack : page.canGoForward;
            if (canGo && owner.tab != nil) clowderEBAction(owner.host, owner.tab.tabID.UTF8String, button == 3 ? 2 : 3);
            return nil;
        }
        NSString *click = [NSString stringWithFormat:
            @"for(const [E,type] of [[PointerEvent,'pointerdown'],[MouseEvent,'mousedown'],[MouseEvent,'mouseup']])"
             "document.body.dispatchEvent(new E(type,{button:%ld,bubbles:true,cancelable:true}))", (long)button];
        [page evaluateJavaScript:click completionHandler:nil];
        return nil;
    }] retain];
}
