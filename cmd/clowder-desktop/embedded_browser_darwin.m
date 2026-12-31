#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <dispatch/dispatch.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void clowderEBEventCallback(
    uintptr_t handleID,
    const char *kind,
    const char *tabID,
    uint64_t navID,
    const char *url,
    const char *title,
    int canBack,
    int canForward,
    int ok,
    int errCode,
    const char *errDomain,
    const char *errDesc
);

static void *kClowderEBKVOContext = &kClowderEBKVOContext;

static void clowderEBRunOnMainSync(void (^block)(void)) {
    if ([NSThread isMainThread]) {
        block();
    } else {
        dispatch_sync(dispatch_get_main_queue(), block);
    }
}

static BOOL clowderEBIsAllowedHTTPURL(NSString *u) {
    if (u == nil || u.length == 0) return NO;
    NSString *lower = [u lowercaseString];
    return [lower hasPrefix:@"http://"] || [lower hasPrefix:@"https://"];
}

@class ClowderEBTab;
@class ClowderEBTabDelegate;

typedef struct ClowderEBHost {
    NSWindow *nsWindow;
    WKWebView *mainWebView;
    WKWebsiteDataStore *dataStore;
    NSMutableDictionary<NSString *, ClowderEBTab *> *tabs;
    NSString *activeTabID;
    id keyMonitor;
    uintptr_t handleID;
    BOOL closed;
} ClowderEBHost;

@interface ClowderEBTab : NSObject
@property (nonatomic, copy) NSString *tabID;
@property (nonatomic, retain) WKWebView *webView;
@property (nonatomic, retain) ClowderEBTabDelegate *delegate;
@property (nonatomic, assign) WKNavigation *currentNavigation;
@property (nonatomic, assign) uint64_t navigationID;
@property (nonatomic, copy) NSString *lastURL;
@property (nonatomic, copy) NSString *pendingURL;
@property (nonatomic, copy) NSString *lastTitle;
@property (nonatomic, assign) BOOL observing;
@property (nonatomic, assign) BOOL disposed;
@property (nonatomic, retain) NSAlert *sheet;
@property (nonatomic, copy) void (^answer)(BOOL, NSString *);
@property (nonatomic, retain) NSMutableArray<NSDictionary *> *consoleLogs;
@end

@implementation ClowderEBTab
- (instancetype)init {
    self = [super init];
    if (self) {
        _consoleLogs = [[NSMutableArray alloc] init];
    }
    return self;
}
- (void)dealloc {
    [_consoleLogs release];
    [_sheet release];
    [_answer release];
    [_tabID release];
    [_webView release];
    [_delegate release];
    [_lastURL release];
    [_pendingURL release];
    [_lastTitle release];
    [super dealloc];
}
@end

static void clowderEBEmitTabEvent(
    ClowderEBHost *host,
    ClowderEBTab *tab,
    const char *kind,
    NSString *overrideURL,
    int ok,
    int errCode,
    NSString *errDomain,
    NSString *errDesc
) {
    if (host == NULL || host->closed || tab == nil || tab.disposed) return;
    WKWebView *wv = tab.webView;
    NSString *effectiveURL = overrideURL;
    if (effectiveURL == nil || effectiveURL.length == 0) {
        NSString *u = wv.URL.absoluteString;
        if (clowderEBIsAllowedHTTPURL(u)) {
            tab.lastURL = u;
        }
        effectiveURL = tab.lastURL ?: @"";
    }
    NSString *t = wv.title;
    if (t != nil && t.length > 0) {
        tab.lastTitle = t;
    }
    const char *tabIDC = tab.tabID ? [tab.tabID UTF8String] : "";
    const char *urlC = effectiveURL ? [effectiveURL UTF8String] : "";
    const char *titleC = tab.lastTitle ? [tab.lastTitle UTF8String] : "";
    const char *domC = errDomain ? [errDomain UTF8String] : "";
    const char *descC = errDesc ? [errDesc UTF8String] : "";
    clowderEBEventCallback(
        host->handleID,
        kind,
        tabIDC,
        tab.navigationID,
        urlC,
        titleC,
        [wv canGoBack] ? 1 : 0,
        [wv canGoForward] ? 1 : 0,
        ok,
        errCode,
        domC,
        descC
    );
}

static BOOL clowderEBViewHasFocus(ClowderEBHost *host, WKWebView *wv) {
    if (host == NULL || host->nsWindow == nil || wv == nil) return NO;
    NSResponder *fr = [host->nsWindow firstResponder];
    if (fr == wv) return YES;
    if ([fr isKindOfClass:[NSView class]]) {
        return [(NSView *)fr isDescendantOf:wv];
    }
    return NO;
}

static void clowderEBRestoreMainFocus(ClowderEBHost *host, WKWebView *leaving) {
    if (host == NULL || host->nsWindow == nil || host->mainWebView == nil) return;
    if (leaving == nil || clowderEBViewHasFocus(host, leaving)) {
        [host->nsWindow makeFirstResponder:host->mainWebView];
    }
}

@interface ClowderEBTabDelegate : NSObject <WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler>
@property (nonatomic, assign) ClowderEBHost *host;
@property (nonatomic, assign) ClowderEBTab *tab;
@end

#include "embedded_wk_darwin.h"
@implementation ClowderEBTabDelegate
- (void)userContentController:(WKUserContentController *)userContentController didReceiveScriptMessage:(WKScriptMessage *)message {
    if (!self.host || self.host->closed || !self.tab || self.tab.disposed) return;
    if (!message.frameInfo.isMainFrame || ![message.body isKindOfClass:[NSDictionary class]]) return;
    NSDictionary *body = (NSDictionary *)message.body;
    id rawReset = body[@"reset"];
    if (rawReset != nil) {
        if (![rawReset isKindOfClass:[NSNumber class]] || ![(NSNumber *)rawReset boolValue]) return;
        if (@available(macOS 11.0, *)) {
            if (message.world != [WKContentWorld defaultClientWorld]) return;
            [self.tab.consoleLogs removeAllObjects];
        }
        return;
    }
    id rawType = body[@"type"];
    id rawText = body[@"text"];
    if (![rawType isKindOfClass:[NSString class]] || ![rawText isKindOfClass:[NSString class]]) return;
    static NSSet<NSString *> *allowedTypes = nil;
    if (!allowedTypes) {
        allowedTypes = [[NSSet alloc] initWithObjects:@"log", @"info", @"debug", @"warn", @"error", nil];
    }
    if (![allowedTypes containsObject:(NSString *)rawType]) return;
    NSString *text = (NSString *)rawText;
    if (text.length > 4096) {
        text = [text substringToIndex:4096];
    }
    [self.tab.consoleLogs addObject:@{@"type": (NSString *)rawType, @"text": text}];
    if (self.tab.consoleLogs.count > 200) {
        [self.tab.consoleLogs removeObjectAtIndex:0];
    }
}
- (void)holdDialog:(NSString *)kind message:(NSString *)message initial:(NSString *)initial answer:(void (^)(BOOL, NSString *))answer {
    if (!self.host || self.host->closed || !self.tab || self.tab.disposed || self.tab.answer) {
        answer(NO, nil);
        return;
    }
    self.tab.answer = answer;
    NSData *data = [NSJSONSerialization dataWithJSONObject:@{@"type":kind, @"initial":initial ?: @"", @"message":message ?: @""} options:0 error:nil];
    NSString *json = [[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] autorelease];
    clowderEBEmitTabEvent(self.host, self.tab, "dialog", nil, 1, 0, nil, json);
}
- (void)webView:(WKWebView *)wv runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))done {
    [self holdDialog:@"alert" message:message initial:nil answer:^(BOOL ok, NSString *text){ done(); }];
}
- (void)webView:(WKWebView *)wv runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))done {
    [self holdDialog:@"confirm" message:message initial:nil answer:^(BOOL ok, NSString *text){ done(ok); }];
}
- (void)webView:(WKWebView *)wv runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt defaultText:(NSString *)initial initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSString *))done {
    [self holdDialog:@"prompt" message:prompt initial:initial answer:^(BOOL ok, NSString *text){ done(ok ? (text ?: initial) : nil); }];
}
- (void)webView:(WKWebView *)wv decidePolicyForNavigationResponse:(WKNavigationResponse *)response decisionHandler:(void (^)(WKNavigationResponsePolicy))done {
    NSString *url = response.response.URL.absoluteString;
    BOOL allowed = self.host && !self.host->closed && !self.tab.disposed &&
        ((!response.isForMainFrame && !clowderEBIsAllowedHTTPURL(url)) || clowderEBAllowed(self.host->handleID, url.UTF8String));
    if (!allowed && response.isForMainFrame) clowderEBEmitTabEvent(self.host,self.tab,clowderEBIsAllowedHTTPURL(url) ? "blocked" : "cancelled",nil,0,0,nil,nil);
    done(allowed ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
}


- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey, id> *)change
                       context:(void *)context {
    if (context != kClowderEBKVOContext) {
        [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
        return;
    }
    if (self.host == NULL || self.host->closed || self.tab == nil || self.tab.disposed) {
        return;
    }
    NSString *overrideURL = nil;
    if (self.tab.pendingURL != nil && self.tab.pendingURL.length > 0) {
        overrideURL = self.tab.pendingURL;
    }
    clowderEBEmitTabEvent(self.host, self.tab, "metadata", overrideURL, 1, 0, nil, nil);
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    if (self.host == NULL || self.host->closed || self.tab == nil || self.tab.disposed) {
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    NSURL *reqURL = navigationAction.request.URL;
    NSString *urlStr = reqURL.absoluteString ?: @"";

    if ((navigationAction.targetFrame.isMainFrame || !navigationAction.targetFrame || clowderEBIsAllowedHTTPURL(urlStr)) &&
        !clowderEBAllowed(self.host->handleID, urlStr.UTF8String)) {
        if (navigationAction.targetFrame.isMainFrame) clowderEBEmitTabEvent(self.host,self.tab,clowderEBIsAllowedHTTPURL(urlStr) ? "blocked" : "cancelled",nil,0,0,nil,nil);
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    // Target blank (new window) or Cmd+Click link opens in a new workbench browser tab.
    BOOL isNewWindow = (navigationAction.targetFrame == nil);
    BOOL isCmdClick = (navigationAction.navigationType == WKNavigationTypeLinkActivated) &&
        ((navigationAction.modifierFlags & NSEventModifierFlagCommand) != 0);
    if (isNewWindow || isCmdClick) {
        if (clowderEBIsAllowedHTTPURL(urlStr)) {
            const char *tabIDC = self.tab.tabID ? [self.tab.tabID UTF8String] : "";
            clowderEBEventCallback(
                self.host->handleID,
                "open",
                tabIDC,
                self.tab.navigationID,
                [urlStr UTF8String],
                "",
                0, 0, 1, 0, "", ""
            );
        }
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }

    // Restrict main-frame navigations strictly to HTTP(S), matching Windows target() URL validation.
    if (navigationAction.targetFrame.isMainFrame) {

        self.tab.pendingURL = urlStr;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
    if (self.host == NULL || self.host->closed || self.tab == nil || self.tab.disposed) return;
    clowderEBClearDialog(self.tab);
    self.tab.currentNavigation = navigation;
    self.tab.navigationID += 1;
    NSString *targetURL = self.tab.pendingURL.length > 0 ? self.tab.pendingURL : webView.URL.absoluteString;
    clowderEBEmitTabEvent(self.host, self.tab, "nav_start", targetURL, 1, 0, nil, nil);
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)wv {
    clowderEBClearDialog(self.tab);
    [self.tab.consoleLogs removeAllObjects];
    clowderEBEmitTabEvent(self.host,self.tab,"terminated",nil,0,0,nil,nil);
}

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
    if (self.host == NULL || self.host->closed || self.tab == nil || self.tab.disposed) return;
    self.tab.pendingURL = nil;
    [self.tab.consoleLogs removeAllObjects];
    clowderEBEmitTabEvent(self.host, self.tab, "metadata", nil, 1, 0, nil, nil);
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    if (self.host == NULL || self.host->closed || self.tab == nil || self.tab.disposed) return;
    if (self.tab.currentNavigation != nil && navigation != nil && navigation != self.tab.currentNavigation) {
        return;
    }
    self.tab.pendingURL = nil;
    clowderEBEmitTabEvent(self.host, self.tab, "nav_complete", nil, 1, 0, nil, nil);
}

- (void)handleNavigationError:(NSError *)error navigation:(WKNavigation *)navigation provisional:(BOOL)provisional {
    if (self.host == NULL || self.host->closed || self.tab == nil || self.tab.disposed) return;
    if (self.tab.currentNavigation != nil && navigation != nil && navigation != self.tab.currentNavigation) {
        return;
    }
    NSString *failedURL = nil;
    if (provisional && self.tab.pendingURL.length > 0) {
        failedURL = [[self.tab.pendingURL copy] autorelease];
    }
    self.tab.pendingURL = nil;
    clowderEBEmitTabEvent(
        self.host,
        self.tab,
        "nav_complete",
        failedURL,
        0,
        (int)error.code,
        error.domain ?: @"",
        error.localizedDescription ?: @""
    );
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self handleNavigationError:error navigation:navigation provisional:YES];
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self handleNavigationError:error navigation:navigation provisional:NO];
}

- (WKWebView *)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)navigationAction
        windowFeatures:(WKWindowFeatures *)windowFeatures {
    if (self.host != NULL && !self.host->closed && self.tab != nil && !self.tab.disposed) {
        NSString *u = navigationAction.request.URL.absoluteString ?: @"";
        if (clowderEBAllowed(self.host->handleID, u.UTF8String)) {
            const char *tabIDC = self.tab.tabID ? [self.tab.tabID UTF8String] : "";
            clowderEBEventCallback(
                self.host->handleID,
                "open",
                tabIDC,
                self.tab.navigationID,
                [u UTF8String],
                "",
                0, 0, 1, 0, "", ""
            );
        }
    }
    return nil;
}

@end

static void clowderEBAttachKVO(ClowderEBTab *tab) {
    if (tab == nil || tab.webView == nil || tab.delegate == nil || tab.observing) return;
    NSArray<NSString *> *keys = @[@"URL", @"title", @"canGoBack", @"canGoForward"];
    for (NSString *k in keys) {
        [tab.webView addObserver:tab.delegate forKeyPath:k options:0 context:kClowderEBKVOContext];
    }
    tab.observing = YES;
}

static void clowderEBDetachKVO(ClowderEBTab *tab) {
    if (tab == nil || tab.webView == nil || tab.delegate == nil || !tab.observing) return;
    NSArray<NSString *> *keys = @[@"URL", @"title", @"canGoBack", @"canGoForward"];
    for (NSString *k in keys) {
        @try {
            [tab.webView removeObserver:tab.delegate forKeyPath:k context:kClowderEBKVOContext];
        } @catch (NSException *ignored) {}
    }
    tab.observing = NO;
}

static void clowderEBDisposeTabInternal(ClowderEBHost *host, ClowderEBTab *tab) {
    if (tab == nil || tab.disposed) return;
    tab.disposed = YES;
    clowderEBClearDialog(tab);
    clowderEBDetachKVO(tab);
    if (tab.webView != nil) {
        clowderEBRestoreMainFocus(host, tab.webView);
        clowderEBRemoveConsole(tab.webView.configuration.userContentController);
        [tab.webView stopLoading];
        tab.webView.navigationDelegate = nil;
        tab.webView.UIDelegate = nil;
        [tab.webView removeFromSuperview];
    }
    tab.delegate.host = NULL;
    tab.delegate.tab = nil;
}

static WKWebView *clowderEBActiveFocusedWebView(ClowderEBHost *host, ClowderEBTab **outTab) {
    if (host == NULL || host->closed || host->activeTabID == nil) return nil;
    ClowderEBTab *tab = host->tabs[host->activeTabID];
    if (tab == nil || tab.disposed || tab.webView == nil || tab.webView.isHidden) return nil;
    if (!clowderEBViewHasFocus(host, tab.webView)) return nil;
    if (outTab != NULL) *outTab = tab;
    return tab.webView;
}

static WKWebView *clowderEBFindMainWebView(NSView *view) {
    if (view == nil) return nil;
    if ([view isKindOfClass:[WKWebView class]]) {
        return (WKWebView *)view;
    }
    for (NSView *sub in [view subviews]) {
        WKWebView *found = clowderEBFindMainWebView(sub);
        if (found != nil) return found;
    }
    return nil;
}

void *clowderEBInstall(void *nsWindowPtr, uintptr_t handleID) {
    if (nsWindowPtr == NULL) return NULL;
    __block ClowderEBHost *host = NULL;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            NSWindow *nsWindow = (__bridge NSWindow *)nsWindowPtr;
            NSView *contentView = [nsWindow contentView];
            if (contentView == nil) return;

            WKWebView *mainWV = clowderEBFindMainWebView(contentView);
            if (mainWV == nil || [mainWV superview] == nil) return;

            host = (ClowderEBHost *)calloc(1, sizeof(ClowderEBHost));
            host->nsWindow = nsWindow;
            host->mainWebView = mainWV;
            host->tabs = [[NSMutableDictionary alloc] init];
            host->handleID = handleID;
            host->closed = NO;

            if (@available(macOS 14.0, *)) {
                NSUUID *storeID = [[[NSUUID alloc] initWithUUIDString:@"A4F7C1E2-8B3D-4E5F-9A12-7C6D5E4F3B2A"] autorelease];
                host->dataStore = [[WKWebsiteDataStore dataStoreForIdentifier:storeID] retain];
            } else {
                host->dataStore = [[WKWebsiteDataStore defaultDataStore] retain];
            }

            // Intercept browser shortcuts when focus is inside an active embedded WKWebView.
            ClowderEBHost *capturedHost = host;
            host->keyMonitor = [[NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown
                                                                      handler:^NSEvent *(NSEvent *event) {
                if (capturedHost == NULL || capturedHost->closed) return event;
                if (event.window != capturedHost->nsWindow) return event;
                ClowderEBTab *activeTab = nil;
                WKWebView *activeWV = clowderEBActiveFocusedWebView(capturedHost, &activeTab);
                if (activeWV == nil || activeTab == nil) return event;

                NSEventModifierFlags mods = event.modifierFlags & (
                    NSEventModifierFlagCommand |
                    NSEventModifierFlagControl |
                    NSEventModifierFlagOption |
                    NSEventModifierFlagShift
                );
                NSString *chars = [[event charactersIgnoringModifiers] lowercaseString];
                if (chars == nil || chars.length == 0) return event;
                unichar ch = [chars characterAtIndex:0];

                // Cmd+R / Cmd+Shift+R: reload embedded webview instead of main app.
                if (ch == 'r' && (mods == NSEventModifierFlagCommand || mods == (NSEventModifierFlagCommand | NSEventModifierFlagShift))) {
                    if (mods & NSEventModifierFlagShift) {
                        [activeWV reloadFromOrigin];
                    } else {
                        [activeWV reload];
                    }
                    return nil;
                }
                // Cmd+[ or Cmd+Left: back; Cmd+] or Cmd+Right: forward; Cmd+L/W/K: bridge to React.
                if (mods == NSEventModifierFlagCommand) {
                    if (ch == '[' || ch == NSLeftArrowFunctionKey) {
                        if ([activeWV canGoBack]) [activeWV goBack];
                        return nil;
                    }
                    if (ch == ']' || ch == NSRightArrowFunctionKey) {
                        if ([activeWV canGoForward]) [activeWV goForward];
                        return nil;
                    }
                    if (ch == 'l' || ch == 'w' || ch == 'k') {
                        clowderEBRestoreMainFocus(capturedHost, activeWV);
                        char keyStr[2] = {(char)(ch - 'a' + 'A'), 0};
                        const char *tabIDC = activeTab.tabID ? [activeTab.tabID UTF8String] : "";
                        clowderEBEventCallback(
                            capturedHost->handleID,
                            "key",
                            tabIDC,
                            activeTab.navigationID,
                            "",
                            keyStr,
                            0, 0, 1, 0, "", ""
                        );
                        return nil;
                    }
                }
                return event;
            }] retain];
        }
    });
    return (void *)host;
}

int clowderEBHostFrame(void *hostPtr, double *outX, double *outY, double *outW, double *outH, int *outFlipped) {
    if (hostPtr == NULL) return 0;
    __block int ok = 0;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            ClowderEBHost *host = (ClowderEBHost *)hostPtr;
            if (host->closed || host->mainWebView == nil) return;
            NSView *container = [host->mainWebView superview];
            if (container == nil) return;
            NSRect f = [host->mainWebView frame];
            if (outX) *outX = f.origin.x;
            if (outY) *outY = f.origin.y;
            if (outW) *outW = f.size.width;
            if (outH) *outH = f.size.height;
            if (outFlipped) *outFlipped = [container isFlipped] ? 1 : 0;
            ok = 1;
        }
    });
    return ok;
}

int clowderEBCreateTab(void *hostPtr, const char *tabIDC, const char *urlC) {
    if (hostPtr == NULL || tabIDC == NULL) return 0;
    NSString *tabID = [NSString stringWithUTF8String:tabIDC];
    NSString *urlStr = urlC ? [NSString stringWithUTF8String:urlC] : @"";
    if (tabID == nil) return 0;

    __block int ok = 0;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            ClowderEBHost *host = (ClowderEBHost *)hostPtr;
            if (host->closed || host->mainWebView == nil) return;
            NSView *container = [host->mainWebView superview];
            if (container == nil) return;

            ClowderEBTab *existing = host->tabs[tabID];
            if (existing != nil && !existing.disposed) {
                if (urlStr.length > 0) {
                    NSURL *u = [NSURL URLWithString:urlStr];
                    if (u != nil) {
                        existing.pendingURL = urlStr;
                        [existing.webView loadRequest:[NSURLRequest requestWithURL:u]];
                    }
                }
                ok = 1;
                return;
            }

            ClowderEBTab *tab = [[ClowderEBTab alloc] init];
            tab.tabID = tabID;
            tab.lastURL = urlStr;
            tab.pendingURL = urlStr;
            tab.lastTitle = @"";

            ClowderEBTabDelegate *del = [[ClowderEBTabDelegate alloc] init];
            del.host = host;
            del.tab = tab;
            tab.delegate = del;

            WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
            if (host->dataStore != nil) {
                cfg.websiteDataStore = host->dataStore;
            }
            clowderEBConsole(cfg, del);
            WKWebView *wv = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 1280, 800) configuration:cfg];
            [cfg release];
            [wv setHidden:YES];
            wv.allowsBackForwardNavigationGestures = YES;
            wv.wantsLayer = YES;
            wv.layer.cornerRadius = 6.0;
            wv.layer.masksToBounds = YES;

            tab.webView = wv;
            wv.navigationDelegate = del;
            wv.UIDelegate = del;

            [container addSubview:wv positioned:NSWindowAbove relativeTo:host->mainWebView];
            clowderEBAttachKVO(tab);
            host->tabs[tabID] = tab;

            if (urlStr.length > 0) {
                NSURL *u = [NSURL URLWithString:urlStr];
                if (u != nil) {
                    [wv loadRequest:[NSURLRequest requestWithURL:u]];
                }
            }

            [del release];
            [tab release];
            [wv release];
            ok = 1;
        }
    });
    return ok;
}

void clowderEBNavigate(void *hostPtr, const char *tabIDC, const char *urlC) {
    if (hostPtr == NULL || tabIDC == NULL || urlC == NULL) return;
    NSString *tabID = [NSString stringWithUTF8String:tabIDC];
    NSString *urlStr = [NSString stringWithUTF8String:urlC];
    if (tabID == nil || urlStr == nil) return;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            ClowderEBHost *host = (ClowderEBHost *)hostPtr;
            if (host->closed) return;
            ClowderEBTab *tab = host->tabs[tabID];
            if (tab == nil || tab.disposed || tab.webView == nil) return;
            NSURL *u = [NSURL URLWithString:urlStr];
            if (u == nil) return;
            clowderEBClearDialog(tab);
            tab.pendingURL = urlStr;
            NSString *cur = tab.webView.URL.absoluteString ?: tab.lastURL;
            WKNavigation *nav = [tab.webView loadRequest:[NSURLRequest requestWithURL:u]];
            clowderEBCheckLoad(host,tab,nav,u,cur,NO);
        }
    });
}

void clowderEBPresent(void *hostPtr, const char *tabIDC, double x, double y, double w, double h) {
    if (hostPtr == NULL || tabIDC == NULL) return;
    NSString *tabID = [NSString stringWithUTF8String:tabIDC];
    if (tabID == nil) return;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            ClowderEBHost *host = (ClowderEBHost *)hostPtr;
            if (host->closed || host->nsWindow == nil) return;
            ClowderEBTab *target = host->tabs[tabID];
            if (target == nil || target.disposed || target.webView == nil) return;

            for (NSString *k in host->tabs) {
                ClowderEBTab *t = host->tabs[k];
                if (t != target && t.webView != nil && !t.webView.isHidden) {
                    clowderEBRestoreMainFocus(host, t.webView);
                    [t.webView setHidden:YES];
                }
            }
            [host->activeTabID release];
            host->activeTabID = [tabID copy];

            if (@available(macOS 12.0, *)) {
                [target.webView setAllMediaPlaybackSuspended:NO completionHandler:nil];
            }
            [target.webView setFrame:NSMakeRect(x, y, w, h)];
            if (target.webView.isHidden) {
                [target.webView setHidden:NO];
            }
        }
    });
}

void clowderEBHideAll(void *hostPtr) {
    if (hostPtr == NULL) return;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            ClowderEBHost *host = (ClowderEBHost *)hostPtr;
            if (host->closed) return;
            for (NSString *k in host->tabs) {
                ClowderEBTab *t = host->tabs[k];
                if (t.webView != nil && !t.webView.isHidden) {
                    clowderEBRestoreMainFocus(host, t.webView);
                    [t.webView setHidden:YES];
                }
            }
            [host->activeTabID release];
            host->activeTabID = nil;
        }
    });
}

void clowderEBSetMediaSuspended(void *hostPtr, const char *tabIDC, int suspended) {
    if (hostPtr == NULL || tabIDC == NULL) return;
    NSString *tabID = [NSString stringWithUTF8String:tabIDC];
    if (tabID == nil) return;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            ClowderEBHost *host = (ClowderEBHost *)hostPtr;
            if (host->closed) return;
            ClowderEBTab *tab = host->tabs[tabID];
            if (tab == nil || tab.disposed || tab.webView == nil) return;
            if (host->activeTabID != nil && [host->activeTabID isEqualToString:tabID] && !tab.webView.isHidden) {
                return;
            }
            if (@available(macOS 12.0, *)) {
                [tab.webView setAllMediaPlaybackSuspended:(suspended != 0) completionHandler:nil];
            }
        }
    });
}

void clowderEBAction(void *hostPtr, const char *tabIDC, int kind) {
    if (hostPtr == NULL || tabIDC == NULL) return;
    NSString *tabID = [NSString stringWithUTF8String:tabIDC];
    if (tabID == nil) return;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            ClowderEBHost *host = (ClowderEBHost *)hostPtr;
            if (host->closed) return;
            ClowderEBTab *tab = host->tabs[tabID];
            if (tab == nil || tab.disposed || tab.webView == nil) return;
            clowderEBClearDialog(tab);
            NSString *cur = tab.webView.URL.absoluteString ?: tab.lastURL;
            WKNavigation *nav = nil;
            NSURL *dest = nil;
            BOOL traverse = NO;
            switch (kind) {
                case 1: // reload
                    nav = [tab.webView reload];
                    break;
                case 2: // back
                    dest = tab.webView.backForwardList.backItem.URL; nav = [tab.webView goBack]; traverse = YES;
                    break;
                case 3: // forward
                    dest = tab.webView.backForwardList.forwardItem.URL; nav = [tab.webView goForward]; traverse = YES;
                    break;
                case 4: // stop
                    [tab.webView stopLoading];
                    break;
            }
            clowderEBCheckLoad(host,tab,nav,dest,cur,traverse);
        }
    });
}

#include "embedded_nav_darwin.h"

void clowderEBDestroyTab(void *hostPtr, const char *tabIDC) {
    if (hostPtr == NULL || tabIDC == NULL) return;
    NSString *tabID = [NSString stringWithUTF8String:tabIDC];
    if (tabID == nil) return;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            ClowderEBHost *host = (ClowderEBHost *)hostPtr;
            if (host->closed) return;
            ClowderEBTab *tab = host->tabs[tabID];
            if (tab == nil) return;
            if (host->activeTabID != nil && [host->activeTabID isEqualToString:tabID]) {
                [host->activeTabID release];
                host->activeTabID = nil;
            }
            clowderEBDisposeTabInternal(host, tab);
            [host->tabs removeObjectForKey:tabID];
        }
    });
}

int clowderEBReloadIfFocused(void *hostPtr) {
    if (hostPtr == NULL) return 0;
    __block int handled = 0;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            ClowderEBHost *host = (ClowderEBHost *)hostPtr;
            WKWebView *activeWV = clowderEBActiveFocusedWebView(host, NULL);
            if (activeWV != nil) {
                [activeWV reload];
                handled = 1;
            }
        }
    });
    return handled;
}

void clowderEBClose(void *hostPtr) {
    if (hostPtr == NULL) return;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            ClowderEBHost *host = (ClowderEBHost *)hostPtr;
            if (host->closed) return;
            host->closed = YES;
            if (host->keyMonitor != nil) {
                [NSEvent removeMonitor:host->keyMonitor];
                [host->keyMonitor release];
                host->keyMonitor = nil;
            }
            NSArray<NSString *> *keys = [host->tabs allKeys];
            for (NSString *k in keys) {
                clowderEBDisposeTabInternal(host, host->tabs[k]);
            }
            [host->tabs removeAllObjects];
            [host->tabs release];
            host->tabs = nil;
            [host->activeTabID release];
            host->activeTabID = nil;
            [host->dataStore release];
            host->dataStore = nil;
            free(host);
        }
    });
}
