#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <dispatch/dispatch.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void clowderQBChromeCallback(uintptr_t handleID, char *action, int tabID, char *url, char *title);

void clowderEnableOverlayScrollbars(void) {
    @autoreleasepool {
        // App-local user defaults domain only (does not alter global macOS settings).
        // Tells AppKit and WKWebView to use sleek auto-hiding overlay scrollbars
        // even when an external mouse is connected.
        [[NSUserDefaults standardUserDefaults] setObject:@"WhenScrolling" forKey:@"AppleShowScrollBars"];
    }
}

@class ClowderQBTab;
@class ClowderQBTabDelegate;
@class ClowderQBChromeHandler;

typedef struct ClowderQBChromeHost {
    NSWindow *nsWindow;
    WKWebView *initialWailsWebView;
    WKWebView *chromeWebView;
    ClowderQBChromeHandler *chromeHandler;
    NSMutableArray<ClowderQBTab *> *tabs;
    int activeTabID;
    int nextTabID;
    double singleRailH;
    double multiRailH;
    double currentRailH;
    uintptr_t handleID;
    NSString *pageHelperJS;
    NSString *startPageHTML;
    NSString *themeSyncJS;
} ClowderQBChromeHost;

static void clowderRunOnMainSync(void (^block)(void)) {
    if ([NSThread isMainThread]) {
        block();
    } else {
        dispatch_sync(dispatch_get_main_queue(), block);
    }
}

@interface ClowderQBTab : NSObject
@property (nonatomic, assign) int tabID;
@property (nonatomic, retain) WKWebView *webView;
@property (nonatomic, retain) ClowderQBTabDelegate *delegate;
@property (nonatomic, assign) BOOL isInitialWailsView;
@property (nonatomic, copy) NSString *lastURL;
@property (nonatomic, copy) NSString *lastTitle;
@end

@implementation ClowderQBTab
- (void)dealloc {
    [_webView release];
    [_delegate release];
    [_lastURL release];
    [_lastTitle release];
    [super dealloc];
}
@end

static void clowderQBChromePushTabsToBar(ClowderQBChromeHost *host);
static void clowderQBChromeRelayout(ClowderQBChromeHost *host);
static ClowderQBTab *clowderQBFindTab(ClowderQBChromeHost *host, int tabID);
static ClowderQBTab *clowderQBActiveTab(ClowderQBChromeHost *host);

@interface ClowderQBTabDelegate : NSObject <WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler>
@property (nonatomic, assign) ClowderQBChromeHost *host;
@property (nonatomic, assign) int tabID;
@end

@implementation ClowderQBTabDelegate

- (void)injectHelperForWebView:(WKWebView *)webView {
    if (self.host == NULL || webView == nil) return;
    if (self.host->pageHelperJS != nil && self.host->pageHelperJS.length > 0) {
        [webView evaluateJavaScript:self.host->pageHelperJS completionHandler:nil];
    }
    if (self.host->themeSyncJS != nil && self.host->themeSyncJS.length > 0) {
        [webView evaluateJavaScript:self.host->themeSyncJS completionHandler:nil];
    }
}

- (void)syncTabFromWebView:(WKWebView *)webView {
    if (self.host == NULL || webView == nil) return;
    ClowderQBTab *tab = clowderQBFindTab(self.host, self.tabID);
    if (tab == nil) return;
    NSString *u = webView.URL.absoluteString;
    if (u != nil && ![u isEqualToString:@"about:blank"] && ![u hasPrefix:@"data:"]) {
        tab.lastURL = u;
    }
    if (webView.title != nil && webView.title.length > 0) {
        tab.lastTitle = webView.title;
    }
    clowderQBChromePushTabsToBar(self.host);
    if (tab.tabID == self.host->activeTabID) {
        NSString *urlStr = tab.lastURL ?: @"";
        NSString *titleStr = tab.lastTitle ?: @"";
        clowderQBChromeCallback(self.host->handleID, (char *)"tab-state", tab.tabID, (char *)[urlStr UTF8String], (char *)[titleStr UTF8String]);
    }
}

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
    [self syncTabFromWebView:webView];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    [self injectHelperForWebView:webView];
    [self syncTabFromWebView:webView];
}

- (WKWebView *)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)navigationAction
        windowFeatures:(WKWindowFeatures *)windowFeatures {
    if (self.host != NULL && navigationAction.request.URL != nil) {
        NSString *u = navigationAction.request.URL.absoluteString;
        if (u != nil && ([u hasPrefix:@"http://"] || [u hasPrefix:@"https://"])) {
            clowderQBChromeCallback(self.host->handleID, (char *)"new-tab", self.tabID, (char *)[u UTF8String], (char *)"");
        }
    }
    return nil;
}

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    if (self.host == NULL) return;
    if (![message.body isKindOfClass:[NSString class]]) return;
    NSData *data = [(NSString *)message.body dataUsingEncoding:NSUTF8StringEncoding];
    if (data == nil) return;
    id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![obj isKindOfClass:[NSDictionary class]]) return;
    NSDictionary *dict = (NSDictionary *)obj;
    NSString *action = [dict[@"action"] isKindOfClass:[NSString class]] ? dict[@"action"] : @"";
    NSString *urlStr = [dict[@"url"] isKindOfClass:[NSString class]] ? dict[@"url"] : @"";
    NSString *titleStr = [dict[@"title"] isKindOfClass:[NSString class]] ? dict[@"title"] : @"";

    if ([action isEqualToString:@"sync"]) {
        ClowderQBTab *tab = clowderQBFindTab(self.host, self.tabID);
        if (tab != nil) {
            if (urlStr.length > 0 && ![urlStr isEqualToString:@"about:blank"]) {
                tab.lastURL = urlStr;
            }
            if (titleStr.length > 0) {
                tab.lastTitle = titleStr;
            }
            clowderQBChromePushTabsToBar(self.host);
            if (tab.tabID == self.host->activeTabID) {
                clowderQBChromeCallback(self.host->handleID, (char *)"tab-state", tab.tabID,
                    (char *)[(tab.lastURL ?: @"") UTF8String],
                    (char *)[(tab.lastTitle ?: @"") UTF8String]);
            }
        }
        return;
    }
    if ([action isEqualToString:@"navigate"] || [action isEqualToString:@"new-tab"] || [action isEqualToString:@"close"]) {
        clowderQBChromeCallback(self.host->handleID, (char *)[action UTF8String], self.tabID,
            (char *)[urlStr UTF8String], (char *)[titleStr UTF8String]);
    }
}

@end

@interface ClowderQBChromeHandler : NSObject <WKScriptMessageHandler>
@property (nonatomic, assign) ClowderQBChromeHost *host;
@end

@implementation ClowderQBChromeHandler

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    if (self.host == NULL || ![message.body isKindOfClass:[NSDictionary class]]) {
        return;
    }
    NSDictionary *dict = (NSDictionary *)message.body;
    NSString *action = [dict[@"action"] isKindOfClass:[NSString class]] ? dict[@"action"] : @"";
    if (action.length == 0) {
        return;
    }
    int tabID = [dict[@"tabId"] respondsToSelector:@selector(intValue)] ? [dict[@"tabId"] intValue] : self.host->activeTabID;
    ClowderQBTab *active = clowderQBActiveTab(self.host);
    WKWebView *activeWV = active != nil ? active.webView : nil;

    if ([action isEqualToString:@"drag"]) {
        if (self.host->nsWindow != nil && NSApp != nil) {
            NSEvent *ev = [NSApp currentEvent];
            if (ev != nil) {
                [self.host->nsWindow performWindowDragWithEvent:ev];
            }
        }
        return;
    }
    if ([action isEqualToString:@"dblclick"]) {
        if (self.host->nsWindow != nil) {
            [self.host->nsWindow performZoom:nil];
        }
        return;
    }
    if ([action isEqualToString:@"back"]) {
        if (activeWV != nil && [activeWV canGoBack]) {
            [activeWV goBack];
        }
        return;
    }
    if ([action isEqualToString:@"forward"]) {
        if (activeWV != nil && [activeWV canGoForward]) {
            [activeWV goForward];
        }
        return;
    }
    if ([action isEqualToString:@"reload"]) {
        if (activeWV != nil) {
            [activeWV reload];
        }
        return;
    }
    if ([action isEqualToString:@"copy"]) {
        NSString *u = activeWV != nil ? activeWV.URL.absoluteString : nil;
        if (u == nil || u.length == 0 || [u isEqualToString:@"about:blank"]) {
            u = active != nil ? active.lastURL : nil;
        }
        if (u != nil && u.length > 0 && ![u isEqualToString:@"about:blank"]) {
            NSPasteboard *pb = [NSPasteboard generalPasteboard];
            [pb clearContents];
            [pb setString:u forType:NSPasteboardTypeString];
        }
        return;
    }

    NSString *urlStr = [dict[@"url"] isKindOfClass:[NSString class]] ? dict[@"url"] : @"";
    NSString *titleStr = [dict[@"title"] isKindOfClass:[NSString class]] ? dict[@"title"] : @"";
    ClowderQBTab *targetTab = clowderQBFindTab(self.host, tabID) ?: active;
    if (urlStr.length == 0 && targetTab != nil) {
        NSString *cur = targetTab.webView.URL.absoluteString;
        if (cur != nil && cur.length > 0 && ![cur isEqualToString:@"about:blank"]) {
            urlStr = cur;
        } else if (targetTab.lastURL != nil) {
            urlStr = targetTab.lastURL;
        }
    }
    if (titleStr.length == 0 && targetTab != nil) {
        if (targetTab.webView.title != nil && targetTab.webView.title.length > 0) {
            titleStr = targetTab.webView.title;
        } else if (targetTab.lastTitle != nil) {
            titleStr = targetTab.lastTitle;
        }
    }
    clowderQBChromeCallback(self.host->handleID, (char *)[action UTF8String], tabID,
        (char *)[urlStr UTF8String], (char *)[titleStr UTF8String]);
}

@end

static ClowderQBTab *clowderQBFindTab(ClowderQBChromeHost *host, int tabID) {
    if (host == NULL || host->tabs == nil) return nil;
    for (ClowderQBTab *t in host->tabs) {
        if (t.tabID == tabID) return t;
    }
    return nil;
}

static ClowderQBTab *clowderQBActiveTab(ClowderQBChromeHost *host) {
    if (host == NULL || host->tabs == nil || host->tabs.count == 0) return nil;
    ClowderQBTab *found = clowderQBFindTab(host, host->activeTabID);
    if (found != nil) return found;
    return host->tabs[0];
}

static void clowderQBChromeRelayout(ClowderQBChromeHost *host) {
    if (host == NULL || host->nsWindow == nil) return;
    NSView *contentView = [host->nsWindow contentView];
    if (contentView == nil) return;
    double desiredH = (host->tabs.count >= 2) ? host->multiRailH : host->singleRailH;
    host->currentRailH = desiredH;

    NSRect bounds = [contentView bounds];
    CGFloat pageH = bounds.size.height - desiredH;
    if (pageH < 100) pageH = 100;

    if (host->chromeWebView != nil) {
        [host->chromeWebView setFrame:NSMakeRect(0, bounds.size.height - desiredH, bounds.size.width, desiredH)];
    }
    for (ClowderQBTab *t in host->tabs) {
        if (t.webView != nil) {
            [t.webView setFrame:NSMakeRect(0, 0, bounds.size.width, pageH)];
        }
    }
}

static void clowderQBChromePushTabsToBar(ClowderQBChromeHost *host) {
    if (host == NULL || host->chromeWebView == nil) return;
    NSMutableArray *items = [NSMutableArray arrayWithCapacity:host->tabs.count];
    for (ClowderQBTab *t in host->tabs) {
        NSString *u = t.webView.URL.absoluteString;
        if (u == nil || u.length == 0 || [u isEqualToString:@"about:blank"] || [u hasPrefix:@"data:"]) {
            u = t.lastURL ?: @"";
        }
        NSString *title = t.webView.title;
        if (title == nil || title.length == 0) {
            title = t.lastTitle ?: @"";
        }
        [items addObject:@{
            @"id": @(t.tabID),
            @"url": u,
            @"title": title,
            @"canGoBack": @([t.webView canGoBack]),
            @"canGoFwd": @([t.webView canGoForward]),
        }];
    }
    NSDictionary *payload = @{
        @"activeTabId": @(host->activeTabID),
        @"tabs": items,
    };
    NSData *jsonData = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
    if (jsonData == nil) return;
    NSString *jsonStr = [[[NSString alloc] initWithData:jsonData encoding:NSUTF8StringEncoding] autorelease];
    NSString *js = [NSString stringWithFormat:@"window.__qbSetTabs && window.__qbSetTabs(%@);", jsonStr];
    [host->chromeWebView evaluateJavaScript:js completionHandler:nil];
}

void *clowderQBChromeAttach(
    void *nsWindowPtr,
    double singleRailH,
    double multiRailH,
    const char *chromeHTML,
    const char *pageHelperJS,
    const char *startPageHTML,
    const char *initialURL,
    uintptr_t handleID
) {
    if (nsWindowPtr == NULL || chromeHTML == NULL || singleRailH <= 0) {
        return NULL;
    }
    NSString *htmlStr = [NSString stringWithUTF8String:chromeHTML];
    NSString *helperStr = pageHelperJS ? [NSString stringWithUTF8String:pageHelperJS] : @"";
    NSString *startStr = startPageHTML ? [NSString stringWithUTF8String:startPageHTML] : @"";
    NSString *initURLStr = initialURL ? [NSString stringWithUTF8String:initialURL] : @"";
    if (htmlStr == nil) {
        return NULL;
    }

    __block ClowderQBChromeHost *host = NULL;
    clowderRunOnMainSync(^{
        @autoreleasepool {
            NSWindow *nsWindow = (__bridge NSWindow *)nsWindowPtr;
            NSView *contentView = [nsWindow contentView];
            if (contentView == nil) return;

            WKWebView *pageWebView = nil;
            for (NSView *sub in [contentView subviews]) {
                if ([sub isKindOfClass:[WKWebView class]]) {
                    pageWebView = (WKWebView *)sub;
                    break;
                }
            }
            if (pageWebView == nil) return;

            host = (ClowderQBChromeHost *)calloc(1, sizeof(ClowderQBChromeHost));
            host->nsWindow = nsWindow;
            host->initialWailsWebView = pageWebView;
            host->singleRailH = singleRailH;
            host->multiRailH = multiRailH > singleRailH ? multiRailH : singleRailH;
            host->currentRailH = singleRailH;
            host->handleID = handleID;
            host->tabs = [[NSMutableArray alloc] init];
            host->nextTabID = 2;
            host->activeTabID = 1;
            host->pageHelperJS = [helperStr copy];
            host->startPageHTML = [startStr copy];

            pageWebView.allowsBackForwardNavigationGestures = YES;
            [pageWebView setAutoresizingMask:NSViewWidthSizable | NSViewHeightSizable];

            ClowderQBTab *tab1 = [[ClowderQBTab alloc] init];
            tab1.tabID = 1;
            tab1.webView = pageWebView;
            tab1.isInitialWailsView = YES;
            tab1.lastURL = initURLStr;
            tab1.lastTitle = @"";
            [host->tabs addObject:tab1];
            [tab1 release];

            ClowderQBChromeHandler *handler = [[ClowderQBChromeHandler alloc] init];
            handler.host = host;

            WKUserContentController *ucc = [[WKUserContentController alloc] init];
            [ucc addScriptMessageHandler:handler name:@"clowderQBChrome"];

            WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
            cfg.userContentController = ucc;

            NSRect bounds = [contentView bounds];
            WKWebView *chromeWebView = [[WKWebView alloc]
                initWithFrame:NSMakeRect(0, bounds.size.height - singleRailH, bounds.size.width, singleRailH)
                configuration:cfg];
            [chromeWebView setAutoresizingMask:NSViewWidthSizable | NSViewMinYMargin];
            if ([chromeWebView respondsToSelector:@selector(setValue:forKey:)]) {
                @try {
                    [chromeWebView setValue:@NO forKey:@"drawsBackground"];
                } @catch (NSException *ignored) {}
            }
            [chromeWebView loadHTMLString:htmlStr baseURL:nil];
            [contentView addSubview:chromeWebView positioned:NSWindowAbove relativeTo:pageWebView];

            [cfg release];
            [ucc release];

            host->chromeWebView = chromeWebView;
            host->chromeHandler = handler;

            clowderQBChromeRelayout(host);
        }
    });
    return (void *)host;
}

static void clowderQBLoadInTab(ClowderQBChromeHost *host, ClowderQBTab *tab, NSString *urlStr) {
    if (host == NULL || tab == nil || tab.webView == nil) return;
    if (urlStr != nil && urlStr.length > 0) {
        NSURL *u = [NSURL URLWithString:urlStr];
        if (u != nil) {
            tab.lastURL = urlStr;
            tab.lastTitle = @"";
            [tab.webView loadRequest:[NSURLRequest requestWithURL:u]];
            return;
        }
    }
    tab.lastURL = @"";
    tab.lastTitle = @"";
    if (host->startPageHTML != nil && host->startPageHTML.length > 0) {
        [tab.webView loadHTMLString:host->startPageHTML baseURL:nil];
    }
}

static void clowderQBActivateTabInternal(ClowderQBChromeHost *host, int tabID) {
    if (host == NULL || host->tabs.count == 0) return;
    ClowderQBTab *target = clowderQBFindTab(host, tabID);
    if (target == nil) target = host->tabs[0];
    host->activeTabID = target.tabID;
    for (ClowderQBTab *t in host->tabs) {
        [t.webView setHidden:(t.tabID != target.tabID)];
    }
    clowderQBChromeRelayout(host);
    clowderQBChromePushTabsToBar(host);
}

int clowderQBChromeOpenURL(void *hostPtr, const char *urlC, int forceNewTab) {
    if (hostPtr == NULL) return 0;
    NSString *urlStr = urlC ? [NSString stringWithUTF8String:urlC] : @"";
    __block int resultTabID = 0;
    clowderRunOnMainSync(^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            NSView *contentView = [host->nsWindow contentView];
            if (contentView == nil) return;

            // 1. If opening a specific URL and not forcing a duplicate, reuse matching tab.
            if (!forceNewTab && urlStr.length > 0) {
                for (ClowderQBTab *t in host->tabs) {
                    NSString *cur = t.webView.URL.absoluteString;
                    if ((cur != nil && [cur isEqualToString:urlStr]) ||
                        (t.lastURL != nil && [t.lastURL isEqualToString:urlStr])) {
                        clowderQBActivateTabInternal(host, t.tabID);
                        resultTabID = t.tabID;
                        return;
                    }
                }
            }

            // 2. If only 1 tab exists and it is the blank start page, load right into it.
            if (!forceNewTab && urlStr.length > 0 && host->tabs.count == 1) {
                ClowderQBTab *only = host->tabs[0];
                NSString *cur = only.webView.URL.absoluteString;
                BOOL isStart = (only.lastURL == nil || only.lastURL.length == 0) &&
                    (cur == nil || cur.length == 0 || [cur isEqualToString:@"about:blank"]);
                if (isStart) {
                    clowderQBLoadInTab(host, only, urlStr);
                    clowderQBActivateTabInternal(host, only.tabID);
                    resultTabID = only.tabID;
                    return;
                }
            }

            // 3. Create a brand-new tab sharing the same WebsiteDataStore & ProcessPool
            // so login cookies are preserved across every tab.
            int newID = host->nextTabID++;
            WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
            if (host->initialWailsWebView != nil) {
                cfg.websiteDataStore = host->initialWailsWebView.configuration.websiteDataStore;
            }
            ClowderQBTabDelegate *del = [[ClowderQBTabDelegate alloc] init];
            del.host = host;
            del.tabID = newID;

            WKUserContentController *ucc = [[WKUserContentController alloc] init];
            [ucc addScriptMessageHandler:del name:@"external"];
            cfg.userContentController = ucc;

            NSRect bounds = [contentView bounds];
            CGFloat pageH = bounds.size.height - host->multiRailH;
            if (pageH < 100) pageH = 100;

            WKWebView *wv = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, bounds.size.width, pageH) configuration:cfg];
            [wv setAutoresizingMask:NSViewWidthSizable | NSViewHeightSizable];
            wv.allowsBackForwardNavigationGestures = YES;
            wv.navigationDelegate = del;
            wv.UIDelegate = del;

            [contentView addSubview:wv positioned:NSWindowBelow relativeTo:host->chromeWebView];

            ClowderQBTab *tab = [[ClowderQBTab alloc] init];
            tab.tabID = newID;
            tab.webView = wv;
            tab.delegate = del;
            tab.isInitialWailsView = NO;
            tab.lastURL = urlStr;
            tab.lastTitle = @"";
            [host->tabs addObject:tab];

            clowderQBLoadInTab(host, tab, urlStr);
            clowderQBActivateTabInternal(host, newID);

            [tab release];
            [wv release];
            [del release];
            [ucc release];
            [cfg release];

            resultTabID = newID;
        }
    });
    return resultTabID;
}

void clowderQBChromeSelectTab(void *hostPtr, int tabID) {
    if (hostPtr == NULL) return;
    clowderRunOnMainSync(^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            clowderQBActivateTabInternal(host, tabID);
        }
    });
}

void clowderQBChromeSelectTabByIndex(void *hostPtr, int index) {
    if (hostPtr == NULL) return;
    clowderRunOnMainSync(^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            if (host->tabs.count == 0) return;
            NSInteger idx = index;
            if (idx < 0) idx = (NSInteger)host->tabs.count - 1;
            if (idx >= (NSInteger)host->tabs.count) idx = (NSInteger)host->tabs.count - 1;
            ClowderQBTab *t = host->tabs[idx];
            clowderQBActivateTabInternal(host, t.tabID);
        }
    });
}

void clowderQBChromeCycleTab(void *hostPtr, int delta) {
    if (hostPtr == NULL) return;
    clowderRunOnMainSync(^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            NSInteger count = (NSInteger)host->tabs.count;
            if (count <= 1) return;
            NSInteger curIdx = 0;
            for (NSInteger i = 0; i < count; i++) {
                if (host->tabs[i].tabID == host->activeTabID) {
                    curIdx = i;
                    break;
                }
            }
            NSInteger nextIdx = (curIdx + delta) % count;
            if (nextIdx < 0) nextIdx += count;
            clowderQBActivateTabInternal(host, host->tabs[nextIdx].tabID);
        }
    });
}

int clowderQBChromeCloseTab(void *hostPtr, int tabID) {
    if (hostPtr == NULL) return 0;
    __block int remaining = 0;
    clowderRunOnMainSync(^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            if (host->tabs.count <= 1) {
                remaining = 0;
                return;
            }
            int targetID = tabID > 0 ? tabID : host->activeTabID;
            NSInteger removeIdx = NSNotFound;
            for (NSInteger i = 0; i < (NSInteger)host->tabs.count; i++) {
                if (host->tabs[i].tabID == targetID) {
                    removeIdx = i;
                    break;
                }
            }
            if (removeIdx == NSNotFound) {
                remaining = (int)host->tabs.count;
                return;
            }

            ClowderQBTab *victim = host->tabs[removeIdx];
            BOOL wasActive = (victim.tabID == host->activeTabID);

            if (victim.isInitialWailsView) {
                // Keep Wails' owned initial WKWebView alive but hidden & blanked so
                // Wails' internal window pointer remains valid until window teardown.
                [victim.webView setHidden:YES];
                [victim.webView loadHTMLString:@"" baseURL:nil];
            } else {
                [victim.webView.configuration.userContentController removeScriptMessageHandlerForName:@"external"];
                victim.webView.navigationDelegate = nil;
                victim.webView.UIDelegate = nil;
                [victim.webView removeFromSuperview];
            }
            [host->tabs removeObjectAtIndex:removeIdx];

            if (wasActive && host->tabs.count > 0) {
                NSInteger nextIdx = removeIdx < (NSInteger)host->tabs.count ? removeIdx : (NSInteger)host->tabs.count - 1;
                host->activeTabID = host->tabs[nextIdx].tabID;
            }
            clowderQBActivateTabInternal(host, host->activeTabID);
            remaining = (int)host->tabs.count;
        }
    });
    return remaining;
}

void clowderQBChromeNavigateActive(void *hostPtr, const char *urlC) {
    if (hostPtr == NULL || urlC == NULL) return;
    NSString *urlStr = [NSString stringWithUTF8String:urlC];
    if (urlStr == nil) return;
    clowderRunOnMainSync(^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            ClowderQBTab *active = clowderQBActiveTab(host);
            if (active == nil) return;
            clowderQBLoadInTab(host, active, urlStr);
            clowderQBChromePushTabsToBar(host);
        }
    });
}

void clowderQBChromeEval(void *hostPtr, const char *js) {
    if (hostPtr == NULL || js == NULL) return;
    char *copied = strdup(js);
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            if (host->chromeWebView != nil) {
                NSString *script = [NSString stringWithUTF8String:copied];
                if (script != nil) {
                    [host->chromeWebView evaluateJavaScript:script completionHandler:nil];
                }
            }
        }
        free(copied);
    });
}

void clowderQBChromeSetThemeAllTabs(void *hostPtr, const char *chromeThemeJS, const char *pageThemeJS) {
    if (hostPtr == NULL) return;
    char *cChrome = chromeThemeJS ? strdup(chromeThemeJS) : NULL;
    char *cPage = pageThemeJS ? strdup(pageThemeJS) : NULL;
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            if (cChrome != NULL && host->chromeWebView != nil) {
                NSString *s = [NSString stringWithUTF8String:cChrome];
                if (s != nil) [host->chromeWebView evaluateJavaScript:s completionHandler:nil];
            }
            if (cPage != NULL) {
                NSString *s = [NSString stringWithUTF8String:cPage];
                if (s != nil) {
                    [host->themeSyncJS release];
                    host->themeSyncJS = [s copy];
                    for (ClowderQBTab *t in host->tabs) {
                        if (t.webView != nil) {
                            [t.webView evaluateJavaScript:s completionHandler:nil];
                        }
                    }
                }
            }
        }
        if (cChrome != NULL) free(cChrome);
        if (cPage != NULL) free(cPage);
    });
}

void clowderQBChromeReadActiveState(void *hostPtr, char **outURL, char **outTitle, int *outBack, int *outFwd, int *outTabCount) {
    *outURL = NULL;
    *outTitle = NULL;
    *outBack = 0;
    *outFwd = 0;
    *outTabCount = 0;
    if (hostPtr == NULL) return;
    clowderRunOnMainSync(^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            *outTabCount = (int)host->tabs.count;
            ClowderQBTab *active = clowderQBActiveTab(host);
            if (active == nil || active.webView == nil) return;
            NSString *u = active.webView.URL.absoluteString;
            if (u != nil && u.length > 0 && ![u isEqualToString:@"about:blank"] && ![u hasPrefix:@"data:"]) {
                active.lastURL = u;
            }
            NSString *t = active.webView.title;
            if (t != nil && t.length > 0) {
                active.lastTitle = t;
            }
            if (active.lastURL != nil && active.lastURL.length > 0) {
                *outURL = strdup([active.lastURL UTF8String]);
            }
            if (active.lastTitle != nil && active.lastTitle.length > 0) {
                *outTitle = strdup([active.lastTitle UTF8String]);
            }
            *outBack = [active.webView canGoBack] ? 1 : 0;
            *outFwd = [active.webView canGoForward] ? 1 : 0;
            clowderQBChromePushTabsToBar(host);
        }
    });
}

void clowderQBChromeNavAction(void *hostPtr, int kind) {
    if (hostPtr == NULL) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            ClowderQBTab *active = clowderQBActiveTab(host);
            if (active == nil || active.webView == nil) return;
            if (kind == 1 && [active.webView canGoBack]) {
                [active.webView goBack];
            } else if (kind == 2 && [active.webView canGoForward]) {
                [active.webView goForward];
            } else if (kind == 3) {
                [active.webView reload];
            }
        }
    });
}

void clowderQBChromeFocusBar(void *hostPtr) {
    if (hostPtr == NULL) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            if (host->nsWindow != nil && host->chromeWebView != nil) {
                [host->nsWindow makeFirstResponder:host->chromeWebView];
                [host->chromeWebView evaluateJavaScript:@"window.__qbFocusUrl && window.__qbFocusUrl();" completionHandler:nil];
            }
        }
    });
}

void clowderQBChromeClose(void *hostPtr) {
    if (hostPtr == NULL) return;
    clowderRunOnMainSync(^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            for (ClowderQBTab *t in host->tabs) {
                if (!t.isInitialWailsView && t.webView != nil) {
                    [t.webView.configuration.userContentController removeScriptMessageHandlerForName:@"external"];
                    t.webView.navigationDelegate = nil;
                    t.webView.UIDelegate = nil;
                    [t.webView removeFromSuperview];
                }
            }
            [host->tabs release];
            host->tabs = nil;
            if (host->chromeWebView != nil) {
                [host->chromeWebView.configuration.userContentController removeScriptMessageHandlerForName:@"clowderQBChrome"];
                [host->chromeWebView removeFromSuperview];
                [host->chromeWebView release];
                host->chromeWebView = nil;
            }
            if (host->chromeHandler != nil) {
                host->chromeHandler.host = NULL;
                [host->chromeHandler release];
                host->chromeHandler = nil;
            }
            [host->pageHelperJS release];
            [host->startPageHTML release];
            [host->themeSyncJS release];
            free(host);
        }
    });
}
