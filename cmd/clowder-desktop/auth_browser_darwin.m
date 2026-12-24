#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <dispatch/dispatch.h>
#include <stdint.h>
#include <stdlib.h>

extern void clowderAuthBrowserCallback(uintptr_t handleID, int ok, const char *payload, const char *errMsg);

static BOOL clowderAuthCookieMatchesHost(NSString *domain, NSString *targetHost) {
    if (domain == nil || targetHost == nil || domain.length == 0 || targetHost.length == 0) {
        return NO;
    }
    NSString *d = [[domain lowercaseString] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if ([d hasPrefix:@"."]) {
        d = [d substringFromIndex:1];
    }
    NSString *h = [targetHost lowercaseString];
    if ([h isEqualToString:d]) {
        return YES;
    }
    return [h hasSuffix:[@"." stringByAppendingString:d]];
}

@interface ClowderAuthBrowserSession : NSObject <NSWindowDelegate, WKNavigationDelegate>
@property (nonatomic, assign) uintptr_t handleID;
@property (nonatomic, copy) NSString *cookieHost;
@property (nonatomic, copy) NSString *probeJS;
@property (nonatomic, copy) NSString *readyCookieName;
@property (nonatomic, copy) NSString *staleCookieValue;
@property (nonatomic, retain) NSWindow *window;
@property (nonatomic, retain) WKWebView *webView;
@property (nonatomic, retain) NSTimer *pollTimer;
@property (nonatomic, assign) BOOL navigated;
@property (nonatomic, assign) BOOL finished;
@property (nonatomic, assign) BOOL probing;
@end

@implementation ClowderAuthBrowserSession

- (void)dealloc {
    [_pollTimer invalidate];
    [_pollTimer release];
    [_webView setNavigationDelegate:nil];
    [_webView release];
    [_window setDelegate:nil];
    [_window release];
    [_cookieHost release];
    [_probeJS release];
    [_readyCookieName release];
    [_staleCookieValue release];
    [super dealloc];
}

- (void)finishWithOK:(BOOL)ok payload:(NSString *)payload error:(NSString *)errMsg {
    if (self.finished) return;
    self.finished = YES;
    if (self.pollTimer != nil) {
        [self.pollTimer invalidate];
        self.pollTimer = nil;
    }
    uintptr_t hid = self.handleID;
    const char *pC = payload ? [payload UTF8String] : NULL;
    const char *eC = errMsg ? [errMsg UTF8String] : NULL;
    clowderAuthBrowserCallback(hid, ok ? 1 : 0, pC, eC);
    if (self.window != nil) {
        NSWindow *w = [self.window retain];
        self.window = nil;
        [w setDelegate:nil];
        dispatch_async(dispatch_get_main_queue(), ^{
            [w close];
            [w release];
        });
    }
    [self autorelease];
}

- (void)windowWillClose:(NSNotification *)notification {
    [self finishWithOK:NO payload:nil error:@"cancelled"];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    self.navigated = YES;
    [self probeNow];
}

- (void)pollTick:(NSTimer *)timer {
    if (!self.navigated) return;
    [self probeNow];
}

- (void)probeNow {
    if (self.finished || self.probing || self.webView == nil) return;
    self.probing = YES;
    [self.webView evaluateJavaScript:self.probeJS completionHandler:^(id result, NSError *error) {
        self.probing = NO;
        if (self.finished || error != nil || ![result isKindOfClass:[NSDictionary class]]) {
            return;
        }
        NSDictionary *dict = (NSDictionary *)result;
        NSNumber *ready = dict[@"ready"];
        if (![ready boolValue]) {
            return;
        }
        NSDictionary *storage = [dict[@"storage"] isKindOfClass:[NSDictionary class]] ? dict[@"storage"] : @{};
        [self captureCookiesWithStorage:storage];
    }];
}

- (void)captureCookiesWithStorage:(NSDictionary *)storage {
    if (self.finished || self.webView == nil) return;
    self.probing = YES;
    WKHTTPCookieStore *store = self.webView.configuration.websiteDataStore.httpCookieStore;
    [store getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
        self.probing = NO;
        if (self.finished) return;
        NSMutableArray *matched = [NSMutableArray array];
        BOOL hasRequired = (self.readyCookieName.length == 0);
        for (NSHTTPCookie *c in cookies) {
            if (!clowderAuthCookieMatchesHost(c.domain, self.cookieHost)) {
                continue;
            }
            if (c.name.length == 0) continue;
            if (!hasRequired && [[c.name lowercaseString] isEqualToString:[self.readyCookieName lowercaseString]] && c.value.length > 0) {
                if (self.staleCookieValue.length == 0 || ![c.value isEqualToString:self.staleCookieValue]) {
                    hasRequired = YES;
                }
            }
            [matched addObject:@{
                @"name": c.name ?: @"",
                @"value": c.value ?: @"",
                @"domain": c.domain ?: @"",
                @"path": c.path ?: @"/",
                @"secure": @(c.isSecure),
                @"httpOnly": @(c.isHTTPOnly),
            }];
        }
        if (matched.count == 0 || !hasRequired) {
            return;
        }
        NSDictionary *payloadObj = @{
            @"cookies": matched,
            @"storage": storage ?: @{},
        };
        NSData *jsonData = [NSJSONSerialization dataWithJSONObject:payloadObj options:0 error:nil];
        if (jsonData == nil) {
            [self finishWithOK:NO payload:nil error:@"serialize auth session failed"];
            return;
        }
        NSString *jsonStr = [[[NSString alloc] initWithData:jsonData encoding:NSUTF8StringEncoding] autorelease];
        [self finishWithOK:YES payload:jsonStr error:nil];
    }];
}

@end

void *clowderAuthBrowserOpen(
    uintptr_t handleID,
    const char *titleC,
    const char *loginURLC,
    const char *cookieHostC,
    const char *probeJSC,
    const char *readyCookieNameC,
    const char *staleCookieValueC
) {
    NSString *title = titleC ? [NSString stringWithUTF8String:titleC] : @"Sign In";
    NSString *loginURLStr = loginURLC ? [NSString stringWithUTF8String:loginURLC] : @"";
    NSString *cookieHost = cookieHostC ? [NSString stringWithUTF8String:cookieHostC] : @"";
    NSString *probeJS = probeJSC ? [NSString stringWithUTF8String:probeJSC] : @"";
    NSString *readyCookie = readyCookieNameC ? [NSString stringWithUTF8String:readyCookieNameC] : @"";
    NSString *staleCookie = staleCookieValueC ? [NSString stringWithUTF8String:staleCookieValueC] : @"";

    __block ClowderAuthBrowserSession *session = nil;
    void (^openBlock)(void) = ^{
        NSURL *url = [NSURL URLWithString:loginURLStr];
        if (url == nil) return;

        ClowderAuthBrowserSession *s = [[ClowderAuthBrowserSession alloc] init];
        s.handleID = handleID;
        s.cookieHost = cookieHost;
        s.probeJS = probeJS;
        s.readyCookieName = readyCookie;
        s.staleCookieValue = staleCookie;

        NSRect frame = NSMakeRect(0, 0, 980, 740);
        NSWindowStyleMask mask = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable;
        NSWindow *win = [[NSWindow alloc] initWithContentRect:frame styleMask:mask backing:NSBackingStoreBuffered defer:NO];
        [win setReleasedWhenClosed:NO];
        [win setTitle:title];
        [win center];
        [win setDelegate:s];

        WKWebViewConfiguration *cfg = [[[WKWebViewConfiguration alloc] init] autorelease];
        cfg.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
        WKWebView *wv = [[WKWebView alloc] initWithFrame:[[win contentView] bounds] configuration:cfg];
        [wv setAutoresizingMask:NSViewWidthSizable | NSViewHeightSizable];
        [wv setNavigationDelegate:s];
        [[win contentView] addSubview:wv];

        s.window = win;
        s.webView = wv;
        [win release];
        [wv release];

        [s.webView loadRequest:[NSURLRequest requestWithURL:url]];
        [s.window makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];

        s.pollTimer = [NSTimer scheduledTimerWithTimeInterval:0.6 target:s selector:@selector(pollTick:) userInfo:nil repeats:YES];
        session = s;
    };

    if ([NSThread isMainThread]) {
        openBlock();
    } else {
        dispatch_sync(dispatch_get_main_queue(), openBlock);
    }
    return (void *)session;
}

void clowderAuthBrowserClose(void *sessionPtr) {
    if (sessionPtr == NULL) return;
    ClowderAuthBrowserSession *s = (ClowderAuthBrowserSession *)sessionPtr;
    dispatch_async(dispatch_get_main_queue(), ^{
        [s finishWithOK:NO payload:nil error:@"cancelled"];
    });
}
