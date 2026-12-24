// Included once, after the private tab and host declarations.
extern int clowderEBAllowed(uintptr_t, const char *);
extern void clowderEBResult(uint64_t, const char *, const char *);

static void clowderEBConsole(WKWebViewConfiguration *cfg, id<WKScriptMessageHandler> handler) {
    NSString *const name = @"clowderConsole";
    NSString *pageSource = @"(()=>{const h=window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.clowderConsole;"
        "if(!h)return;const post=h.postMessage.bind(h),str=String;"
        "function add(type,args){try{let text='';for(let i=0;i<args.length;i++){if(i)text+=' ';try{text+=str(args[i])}catch{}}"
        "post({type,text:text.slice(0,4096)})}catch{}}"
        "for(const k of ['log','info','debug','warn','error']){const orig=console[k];"
        "console[k]=function(...args){add(k,args);return orig.apply(console,args)}}"
        "addEventListener('error',e=>add('error',[e.message]));"
        "addEventListener('unhandledrejection',e=>add('error',[e.reason]))})()";
    if (@available(macOS 11.0, *)) {
        [cfg.userContentController addScriptMessageHandler:handler contentWorld:[WKContentWorld defaultClientWorld] name:name];
        [cfg.userContentController addScriptMessageHandler:handler contentWorld:[WKContentWorld pageWorld] name:name];
        NSString *clientSource = @"(()=>{const h=window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.clowderConsole;"
            "if(!h)return;const post=h.postMessage.bind(h),str=String;"
            "try{post({reset:true})}catch{}"
            "addEventListener('pageshow',e=>{if(e.persisted){try{post({reset:true})}catch{}}});"
            "function add(type,args){try{let text='';for(let i=0;i<args.length;i++){if(i)text+=' ';try{text+=str(args[i])}catch{}}"
            "post({type,text:text.slice(0,4096)})}catch{}}"
            "for(const k of ['log','info','debug','warn','error']){const orig=console[k];"
            "console[k]=function(...args){add(k,args);return orig.apply(console,args)}}})()";
        WKUserScript *clientScript = [[WKUserScript alloc] initWithSource:clientSource injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES inContentWorld:[WKContentWorld defaultClientWorld]];
        [cfg.userContentController addUserScript:clientScript];
        [clientScript release];
        WKUserScript *pageScript = [[WKUserScript alloc] initWithSource:pageSource injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES inContentWorld:[WKContentWorld pageWorld]];
        [cfg.userContentController addUserScript:pageScript];
        [pageScript release];
    } else {
        [cfg.userContentController addScriptMessageHandler:handler name:name];
        WKUserScript *script = [[WKUserScript alloc] initWithSource:pageSource injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES];
        [cfg.userContentController addUserScript:script];
        [script release];
    }
}

static void clowderEBRemoveConsole(WKUserContentController *ucc) {
    if (ucc == nil) return;
    NSString *const name = @"clowderConsole";
    if (@available(macOS 11.0, *)) {
        [ucc removeScriptMessageHandlerForName:name contentWorld:[WKContentWorld pageWorld]];
        [ucc removeScriptMessageHandlerForName:name contentWorld:[WKContentWorld defaultClientWorld]];
    } else {
        [ucc removeScriptMessageHandlerForName:name];
    }
    [ucc removeAllUserScripts];
}

char *clowderEBConsoleLogs(void *ptr, const char *key) {
    __block char *out = NULL;
    clowderEBRunOnMainSync(^{
        @autoreleasepool {
            ClowderEBHost *host = ptr;
            ClowderEBTab *tab = host && !host->closed && key ? host->tabs[[NSString stringWithUTF8String:key]] : nil;
            if (!tab || tab.disposed) return;
            NSData *data = [NSJSONSerialization dataWithJSONObject:(tab.consoleLogs ?: @[]) options:0 error:nil];
            if (!data) return;
            NSString *json = [[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] autorelease];
            const char *utf8 = json ? json.UTF8String : "[]";
            out = strdup(utf8);
        }
    });
    return out;
}

static void clowderEBClearDialog(ClowderEBTab *tab) {
    if (!tab.answer) return;
    void (^answer)(BOOL, NSString *) = [tab.answer copy];
    tab.answer = nil;
    NSWindow *sheet = tab.sheet.window;
    if (sheet.sheetParent) [sheet.sheetParent endSheet:sheet];
    tab.sheet = nil;
    answer(NO, nil);
    [answer release];
}

// traverse is YES only for back/forward history traversal, where moving between
// fragment entries is a same-document jump. Address-bar navigation always
// loads the destination, including when the current URL carries a fragment.
static void clowderEBCheckLoad(ClowderEBHost *host, ClowderEBTab *tab, WKNavigation *nav, NSURL *dest, NSString *cur, BOOL traverse) {
    NSString *old = [cur componentsSeparatedByString:@"#"].firstObject;
    NSString *next = [dest.absoluteString componentsSeparatedByString:@"#"].firstObject;
    if (!nav || ([old isEqualToString:next] && (dest.fragment != nil || (traverse && [cur containsString:@"#"])))) {
        tab.pendingURL = nil;
        clowderEBEmitTabEvent(host,tab,"cancelled",nil,1,0,nil,nil);
    }
}

void clowderEBShow(void *ptr, const char *key, const char *json) {
    clowderEBRunOnMainSync(^{
        ClowderEBHost *host = ptr;
        if (!host || host->closed || !key || !json) return;
        ClowderEBTab *tab = host->tabs[[NSString stringWithUTF8String:key]];
        if (!tab.answer || tab.sheet) return;
        NSDictionary *info = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:json length:strlen(json)] options:0 error:nil];
        if (!tab.webView || tab.webView.isHidden || !host->nsWindow || !host->nsWindow.isVisible ||
            host->nsWindow.attachedSheet || ![info isKindOfClass:[NSDictionary class]]) {
            clowderEBClearDialog(tab);
            return;
        }
        NSAlert *alert = [[[NSAlert alloc] init] autorelease];
        tab.sheet = alert;
        alert.messageText = tab.webView.URL.host ?: @"Website";
        alert.informativeText = info[@"message"] ?: @"";
        [alert addButtonWithTitle:@"OK"];
        if (![info[@"type"] isEqual:@"alert"]) [alert addButtonWithTitle:@"Cancel"];
        NSTextField *field = nil;
        if ([info[@"type"] isEqual:@"prompt"]) {
            field = [[[NSTextField alloc] initWithFrame:NSMakeRect(0,0,300,24)] autorelease];
            field.stringValue = info[@"initial"] ?: @"";
            alert.accessoryView = field;
        }
        [alert beginSheetModalForWindow:host->nsWindow completionHandler:^(NSModalResponse response){
            if (tab.sheet != alert || !tab.answer) return;
            void (^answer)(BOOL, NSString *) = [tab.answer copy];
            tab.answer = nil;
            tab.sheet = nil;
            answer(response == NSAlertFirstButtonReturn, field.stringValue);
            [answer release];
        }];
    });
}

int clowderEBAnswer(void *ptr, const char *key, int accepted, const char *text) {
    __block int answered = 0;
    clowderEBRunOnMainSync(^{
        ClowderEBHost *host = ptr;
        if (!host || host->closed || !key) return;
        ClowderEBTab *tab = host->tabs[[NSString stringWithUTF8String:key]];
        if (!tab.answer || tab.sheet) return;
        void (^answer)(BOOL, NSString *) = [tab.answer copy];
        tab.answer = nil;
        answer(accepted != 0, text ? [NSString stringWithUTF8String:text] : @"");
        [answer release];
        answered = 1;
    });
    return answered;
}

void clowderEBRun(void *ptr, const char *key, const char *script, uint64_t ticket) {
    clowderEBRunOnMainSync(^{
        ClowderEBHost *host = ptr;
        ClowderEBTab *tab = host && !host->closed && key ? host->tabs[[NSString stringWithUTF8String:key]] : nil;
        if (!tab.webView || tab.disposed || !script) {
            clowderEBResult(ticket, NULL, "tab closed");
            return;
        }
        if (*script) {
            NSString *js = [NSString stringWithUTF8String:script];
            void (^done)(id, NSError *) = ^(id result, NSError *error) {
                NSString *value = [result isKindOfClass:[NSString class]] ? result : nil;
                clowderEBResult(ticket, value.UTF8String, error ? error.localizedDescription.UTF8String : (value ? NULL : "missing script result"));
            };
            if (@available(macOS 11.0, *)) {
                [tab.webView evaluateJavaScript:js inFrame:nil inContentWorld:[WKContentWorld defaultClientWorld] completionHandler:done];
            } else {
                [tab.webView evaluateJavaScript:js completionHandler:done];
            }
        } else {
            WKSnapshotConfiguration *config = [[[WKSnapshotConfiguration alloc] init] autorelease];
            if (@available(macOS 10.15, *)) config.afterScreenUpdates = !tab.webView.hidden;
            [tab.webView takeSnapshotWithConfiguration:config completionHandler:^(NSImage *image, NSError *error) {
                @autoreleasepool {
                    NSData *tiff = image.TIFFRepresentation;
                    NSBitmapImageRep *rep = tiff ? [NSBitmapImageRep imageRepWithData:tiff] : nil;
                    NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                    NSString *value = [png base64EncodedStringWithOptions:0];
                    clowderEBResult(ticket, value.UTF8String, error ? error.localizedDescription.UTF8String : (value ? NULL : "snapshot failed"));
                }
            }];
        }
    });
}
