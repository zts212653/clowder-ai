#import "tray_popover_views_darwin.h"
#include <dispatch/dispatch.h>
#include <stdint.h>
#include <stdlib.h>

extern void clowderDarwinTrayPopoverSelect(uintptr_t handleID, const char *topicID);
extern void clowderDarwinTrayPopoverTogglePrivacy(uintptr_t handleID);

@interface ClowderTrayPopoverController : NSObject
@property (nonatomic, assign) uintptr_t handleID;
@property (nonatomic, assign) BOOL closed;
@property (nonatomic, assign) BOOL visible;
@property (nonatomic, retain) ClowderTrayPanel *panel;
@property (nonatomic, retain) NSVisualEffectView *bgView;
@property (nonatomic, retain) ClowderTintView *tintView;
@property (nonatomic, retain) NSTextField *titleLabel;
@property (nonatomic, retain) NSTextField *totalLabel;
@property (nonatomic, retain) ClowderEyeButton *privacyBtn;
@property (nonatomic, retain) NSScrollView *scrollView;
@property (nonatomic, retain) ClowderFlippedView *listDocView;
@property (nonatomic, assign) NSStatusBarButton *activeStatusButton;
@property (nonatomic, retain) NSMutableArray<NSStatusBarButton *> *trackedButtons;
@property (nonatomic, retain) NSMutableArray<NSTrackingArea *> *buttonTrackAreas;
@property (nonatomic, retain) NSTrackingArea *panelTrackArea;
@property (nonatomic, retain) NSTimer *attachTimer;
@property (nonatomic, assign) NSInteger attachRemaining;
@property (nonatomic, assign) BOOL attachStopOnFound;
@property (nonatomic, retain) NSTimer *showTimer;
@property (nonatomic, retain) NSTimer *hideTimer;
@property (nonatomic, retain) id localClickMonitor;
@property (nonatomic, retain) id globalDismissMonitor;
@property (nonatomic, retain) id localKeyMonitor;
@property (nonatomic, retain) NSDictionary *latestState;
@property (nonatomic, assign) BOOL hasItems;
@property (nonatomic, assign) BOOL observingScreens;
@end

@implementation ClowderTrayPopoverController

- (instancetype)initWithHandleID:(uintptr_t)hid {
    self = [super init];
    if (self) {
        _handleID = hid;
    }
    return self;
}

- (void)dealloc {
    [self teardownOnMain];
    [_latestState release];
    [super dealloc];
}

- (void)clearRowViews {
    if (self.listDocView == nil) return;
    NSArray *existing = [[self.listDocView.subviews copy] autorelease];
    for (NSView *v in existing) {
        if ([v isKindOfClass:[ClowderTrayRowView class]]) {
            ((ClowderTrayRowView *)v).onSelect = nil;
        }
        [v removeFromSuperview];
    }
}

- (void)teardownOnMain {
    self.closed = YES;
    if (self.observingScreens) {
        [[NSNotificationCenter defaultCenter] removeObserver:self];
        self.observingScreens = NO;
    }
    if (_attachTimer != nil) {
        [_attachTimer invalidate];
        self.attachTimer = nil;
    }
    if (_showTimer != nil) {
        [_showTimer invalidate];
        self.showTimer = nil;
    }
    if (_hideTimer != nil) {
        [_hideTimer invalidate];
        self.hideTimer = nil;
    }

    [self removeDismissMonitors];

    if (self.localClickMonitor != nil) {
        [NSEvent removeMonitor:self.localClickMonitor];
        self.localClickMonitor = nil;
    }
    self.activeStatusButton = nil;
    if (self.trackedButtons != nil && self.buttonTrackAreas != nil) {
        NSUInteger n = MIN(self.trackedButtons.count, self.buttonTrackAreas.count);
        for (NSUInteger i = 0; i < n; i++) {
            [self.trackedButtons[i] removeTrackingArea:self.buttonTrackAreas[i]];
        }
    }
    self.buttonTrackAreas = nil;
    self.trackedButtons = nil;

    if (self.bgView != nil && self.panelTrackArea != nil) {
        [self.bgView removeTrackingArea:self.panelTrackArea];
    }
    self.panelTrackArea = nil;

    [self clearRowViews];
    if (self.privacyBtn != nil) {
        self.privacyBtn.onClick = nil;
    }
    self.listDocView = nil;
    self.scrollView = nil;
    self.privacyBtn = nil;
    self.totalLabel = nil;
    self.titleLabel = nil;
    self.tintView = nil;
    self.bgView = nil;

    if (self.panel != nil) {
        [self.panel orderOut:nil];
        self.panel = nil;
    }
    self.visible = NO;
}

- (void)startAttachDiscovery {
    if (self.closed) return;
    if (!self.observingScreens) {
        [[NSNotificationCenter defaultCenter] addObserver:self
                                                 selector:@selector(onScreenParametersChanged:)
                                                     name:NSApplicationDidChangeScreenParametersNotification
                                                   object:nil];
        self.observingScreens = YES;
    }
    [self scheduleStatusButtonRescan:40 interval:0.15 stopWhenFound:YES];
}

- (void)scheduleStatusButtonRescan:(NSInteger)maxAttempts interval:(NSTimeInterval)interval stopWhenFound:(BOOL)stopWhenFound {
    if (self.closed) return;
    [self.attachTimer invalidate];
    self.attachTimer = nil;
    if ([self syncStatusBarButtons] && stopWhenFound) {
        return;
    }
    self.attachRemaining = maxAttempts;
    self.attachStopOnFound = stopWhenFound;
    self.attachTimer = [NSTimer scheduledTimerWithTimeInterval:interval
                                                        target:self
                                                      selector:@selector(onAttachTick:)
                                                      userInfo:nil
                                                       repeats:YES];
}

- (void)onAttachTick:(NSTimer *)timer {
    if (self.closed || ([self syncStatusBarButtons] && self.attachStopOnFound) || --self.attachRemaining <= 0) {
        [self.attachTimer invalidate];
        self.attachTimer = nil;
    }
}

- (void)onScreenParametersChanged:(NSNotification *)note {
    if (self.closed) return;
    NSStatusBarButton *prevActive = self.activeStatusButton;
    // Displays added/removed/rearranged can materialize new NSStatusBarButton windows asynchronously.
    [self scheduleStatusButtonRescan:6 interval:0.35 stopWhenFound:NO];
    if (self.visible) {
        if (self.activeStatusButton == nil || self.activeStatusButton != prevActive) {
            [self hideImmediately];
        } else if (self.panel != nil) {
            [self positionPanelWithWidth:kPopoverWidth height:self.panel.frame.size.height];
        }
    }
}

- (NSArray<NSStatusBarButton *> *)findAllStatusBarButtons {
    NSMutableArray<NSStatusBarButton *> *out = [NSMutableArray array];
    if (NSApp == nil) return out;
    for (NSWindow *win in [NSApp windows]) {
        NSView *content = win.contentView;
        if (content == nil) continue;
        [self collectStatusBarButtonsInView:content into:out];
    }
    return out;
}

- (void)collectStatusBarButtonsInView:(NSView *)view into:(NSMutableArray<NSStatusBarButton *> *)out {
    if ([view isKindOfClass:[NSStatusBarButton class]]) {
        if (view.window != nil) {
            [out addObject:(NSStatusBarButton *)view];
        }
        return;
    }
    for (NSView *sub in view.subviews) {
        [self collectStatusBarButtonsInView:sub into:out];
    }
}

- (BOOL)syncStatusBarButtons {
    NSArray<NSStatusBarButton *> *live = [self findAllStatusBarButtons];
    if (self.trackedButtons == nil) {
        self.trackedButtons = [NSMutableArray array];
        self.buttonTrackAreas = [NSMutableArray array];
    }

    // Prune detached or removed status buttons first so nothing leaks across display hotplug.
    for (NSInteger i = (NSInteger)self.trackedButtons.count - 1; i >= 0; i--) {
        NSStatusBarButton *tracked = self.trackedButtons[(NSUInteger)i];
        BOOL stillLive = (tracked.window != nil) && ([live indexOfObjectIdenticalTo:tracked] != NSNotFound);
        if (!stillLive) {
            [tracked removeTrackingArea:self.buttonTrackAreas[(NSUInteger)i]];
            if (self.activeStatusButton == tracked) {
                self.activeStatusButton = nil;
            }
            [self.trackedButtons removeObjectAtIndex:(NSUInteger)i];
            [self.buttonTrackAreas removeObjectAtIndex:(NSUInteger)i];
        }
    }

    for (NSStatusBarButton *btn in live) {
        if ([self.trackedButtons indexOfObjectIdenticalTo:btn] != NSNotFound) continue;
        // Never put btn inside userInfo (avoids btn -> ta -> userInfo -> btn MRC retain cycle).
        NSTrackingArea *ta = [[NSTrackingArea alloc]
            initWithRect:NSZeroRect
                 options:(NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways | NSTrackingInVisibleRect)
                   owner:self
                userInfo:@{@"source": @"button"}];
        [btn addTrackingArea:ta];
        [self.trackedButtons addObject:btn];
        [self.buttonTrackAreas addObject:ta];
        [ta release];
    }

    if (self.activeStatusButton == nil || self.activeStatusButton.window == nil) {
        self.activeStatusButton = self.trackedButtons.firstObject;
    }

    if (self.localClickMonitor == nil && self.trackedButtons.count > 0) {
        __block ClowderTrayPopoverController *weakSelf = self;
        id mon = [NSEvent addLocalMonitorForEventsMatchingMask:(NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown)
                                                       handler:^NSEvent *(NSEvent *event) {
            if (weakSelf != nil && !weakSelf.closed && weakSelf.trackedButtons != nil) {
                for (NSStatusBarButton *b in weakSelf.trackedButtons) {
                    if (event.window == b.window) {
                        [weakSelf hideImmediately];
                        break;
                    }
                }
            }
            return event;
        }];
        self.localClickMonitor = mon;
    }
    return self.trackedButtons.count > 0;
}

- (void)ensurePanel {
    if (self.panel != nil) return;
    NSRect frame = NSMakeRect(0, 0, kPopoverWidth, 120);
    ClowderTrayPanel *p = [[ClowderTrayPanel alloc]
        initWithContentRect:frame
                  styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
                    backing:NSBackingStoreBuffered
                      defer:NO];
    [p setOpaque:NO];
    [p setBackgroundColor:[NSColor clearColor]];
    [p setHasShadow:YES];
    [p setLevel:NSPopUpMenuWindowLevel];
    [p setHidesOnDeactivate:NO];
    [p setReleasedWhenClosed:NO];
    [p setCollectionBehavior:(NSWindowCollectionBehaviorCanJoinAllSpaces |
                              NSWindowCollectionBehaviorFullScreenAuxiliary |
                              NSWindowCollectionBehaviorTransient)];

    NSVisualEffectView *bg = [[NSVisualEffectView alloc] initWithFrame:NSMakeRect(0, 0, frame.size.width, frame.size.height)];
    bg.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    bg.material = NSVisualEffectMaterialPopover;
    bg.blendingMode = NSVisualEffectBlendingModeBehindWindow;
    bg.state = NSVisualEffectStateActive;
    bg.wantsLayer = YES;
    bg.layer.cornerRadius = kCornerRadius;
    bg.layer.masksToBounds = YES;
    bg.layer.borderWidth = 1.0;

    ClowderTintView *tint = [[ClowderTintView alloc] initWithFrame:bg.bounds];
    tint.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [bg addSubview:tint];

    NSTextField *titleLbl = [NSTextField labelWithString:@""];
    titleLbl.font = [NSFont systemFontOfSize:13.5 weight:NSFontWeightSemibold];
    [bg addSubview:titleLbl];

    NSTextField *totalLbl = [NSTextField labelWithString:@""];
    totalLbl.font = [NSFont monospacedDigitSystemFontOfSize:12.0 weight:NSFontWeightRegular];
    [bg addSubview:totalLbl];

    ClowderEyeButton *priv = [[ClowderEyeButton alloc] initWithFrame:NSZeroRect];
    __block ClowderTrayPopoverController *weakSelf = self;
    priv.onClick = ^{
        if (weakSelf != nil && !weakSelf.closed) {
            clowderDarwinTrayPopoverTogglePrivacy(weakSelf.handleID);
        }
    };
    [bg addSubview:priv];

    NSScrollView *sv = [[NSScrollView alloc] initWithFrame:NSZeroRect];
    sv.drawsBackground = NO;
    sv.hasVerticalScroller = YES;
    sv.hasHorizontalScroller = NO;
    sv.autohidesScrollers = YES;
    sv.scrollerStyle = NSScrollerStyleOverlay;
    sv.borderType = NSNoBorder;

    ClowderFlippedView *doc = [[ClowderFlippedView alloc] initWithFrame:NSZeroRect];
    sv.documentView = doc;
    [bg addSubview:sv];

    NSTrackingArea *pta = [[NSTrackingArea alloc]
        initWithRect:NSZeroRect
             options:(NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways | NSTrackingInVisibleRect)
               owner:self
            userInfo:@{@"source": @"panel"}];
    [bg addTrackingArea:pta];

    [p setContentView:bg];

    self.panel = p;
    self.bgView = bg;
    self.tintView = tint;
    self.titleLabel = titleLbl;
    self.totalLabel = totalLbl;
    self.privacyBtn = priv;
    self.scrollView = sv;
    self.listDocView = doc;
    self.panelTrackArea = pta;

    [p release];
    [bg release];
    [tint release];
    [priv release];
    [sv release];
    [doc release];
    [pta release];
}

- (void)applyStateDict:(NSDictionary *)dict {
    if (self.closed) return;
    self.latestState = dict;
    NSArray *items = [dict[@"items"] isKindOfClass:[NSArray class]] ? dict[@"items"] : @[];
    self.hasItems = (items.count > 0);
    if (!self.hasItems) {
        [self hideImmediately];
        return;
    }
    [self syncStatusBarButtons];
    if (self.visible) {
        [self rebuildContentAndPosition];
    }
}

- (void)rebuildContentAndPosition {
    if (self.closed || self.latestState == nil) return;
    NSArray *items = [self.latestState[@"items"] isKindOfClass:[NSArray class]] ? self.latestState[@"items"] : @[];
    if (items.count == 0) {
        [self hideImmediately];
        return;
    }
    [self ensurePanel];

    BOOL dark = [self.latestState[@"dark"] boolValue];
    BOOL hidePreview = [self.latestState[@"hidePreview"] boolValue];
    NSString *title = [self.latestState[@"title"] isKindOfClass:[NSString class]] ? self.latestState[@"title"] : @"";
    NSString *total = [self.latestState[@"totalLabel"] isKindOfClass:[NSString class]] ? self.latestState[@"totalLabel"] : @"";
    NSString *privLabel = [self.latestState[@"privacyLabel"] isKindOfClass:[NSString class]] ? self.latestState[@"privacyLabel"] : @"";

    self.panel.appearance = [NSAppearance appearanceNamed:(dark ? NSAppearanceNameVibrantDark : NSAppearanceNameVibrantLight)];
    self.bgView.material = NSVisualEffectMaterialPopover;
    self.tintView.dark = dark;
    [self.tintView setNeedsDisplay:YES];
    self.bgView.layer.borderColor = (dark
        ? [NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:0.13]
        : [NSColor colorWithSRGBRed:0.08 green:0.15 blue:0.20 alpha:0.12]).CGColor;

    NSInteger visibleCount = MIN((NSInteger)items.count, kMaxVisibleRows);
    CGFloat extraPeek = ((NSInteger)items.count > kMaxVisibleRows) ? (kRowHeight * 0.5) : 0.0;
    CGFloat listViewportH = visibleCount * kRowHeight + extraPeek;
    CGFloat totalH = kPopoverPad * 2.0 + kHeaderHeight + listViewportH;
    CGFloat contentW = kPopoverWidth - kPopoverPad * 2.0;

    // Header layout (AppKit default non-flipped coordinates on bgView: y=0 at bottom).
    CGFloat headerY = totalH - kPopoverPad - kHeaderHeight;
    self.titleLabel.stringValue = title;
    self.titleLabel.textColor = dark
        ? [NSColor colorWithSRGBRed:0.95 green:0.96 blue:0.97 alpha:1.0]
        : [NSColor colorWithSRGBRed:0.11 green:0.15 blue:0.18 alpha:1.0];
    [self.titleLabel sizeToFit];
    CGFloat titleW = self.titleLabel.frame.size.width;
    CGFloat titleH = self.titleLabel.frame.size.height;
    self.titleLabel.frame = NSMakeRect(kPopoverPad + 10.0, headerY + floor((kHeaderHeight - titleH) / 2.0), titleW, titleH);

    self.totalLabel.stringValue = total;
    self.totalLabel.textColor = dark
        ? [NSColor colorWithSRGBRed:0.60 green:0.66 blue:0.71 alpha:1.0]
        : [NSColor colorWithSRGBRed:0.43 green:0.47 blue:0.50 alpha:1.0];
    [self.totalLabel sizeToFit];
    CGFloat totH = self.totalLabel.frame.size.height;
    self.totalLabel.frame = NSMakeRect(NSMaxX(self.titleLabel.frame) + 7.0,
                                       headerY + floor((kHeaderHeight - totH) / 2.0),
                                       self.totalLabel.frame.size.width, totH);

    NSDictionary *privAttrs = @{NSFontAttributeName: [NSFont systemFontOfSize:11.5 weight:NSFontWeightRegular]};
    CGFloat privTextW = privLabel.length > 0 ? ceil([privLabel sizeWithAttributes:privAttrs].width) : 0.0;
    CGFloat privW = 26.0 + privTextW;
    self.privacyBtn.labelText = privLabel;
    self.privacyBtn.slashed = hidePreview;
    self.privacyBtn.dark = dark;
    self.privacyBtn.frame = NSMakeRect(kPopoverWidth - kPopoverPad - privW - 4.0, headerY + 6.0, privW, 26.0);
    [self.privacyBtn setNeedsDisplay:YES];

    [self clearRowViews];

    CGFloat docH = (CGFloat)items.count * kRowHeight;
    self.scrollView.frame = NSMakeRect(kPopoverPad, kPopoverPad, contentW, listViewportH);
    self.listDocView.frame = NSMakeRect(0, 0, contentW, docH);

    __block ClowderTrayPopoverController *weakSelf = self;
    for (NSUInteger i = 0; i < items.count; i++) {
        NSDictionary *it = items[i];
        if (![it isKindOfClass:[NSDictionary class]]) continue;
        ClowderTrayRowView *row = [[ClowderTrayRowView alloc]
            initWithFrame:NSMakeRect(0, (CGFloat)i * kRowHeight, contentW, kRowHeight)];
        row.topicID = [it[@"topicId"] isKindOfClass:[NSString class]] ? it[@"topicId"] : @"";
        row.nameText = [it[@"name"] isKindOfClass:[NSString class]] ? it[@"name"] : @"";
        row.previewText = [it[@"preview"] isKindOfClass:[NSString class]] ? it[@"preview"] : @"";
        row.timeText = [it[@"time"] isKindOfClass:[NSString class]] ? it[@"time"] : @"";
        row.unreadText = [it[@"unread"] isKindOfClass:[NSString class]] ? it[@"unread"] : @"";
        row.dark = dark;
        NSString *b64 = [it[@"iconB64"] isKindOfClass:[NSString class]] ? it[@"iconB64"] : nil;
        if (b64.length > 0) {
            NSData *pngData = [[[NSData alloc] initWithBase64EncodedString:b64 options:0] autorelease];
            if (pngData != nil) {
                NSImage *img = [[[NSImage alloc] initWithData:pngData] autorelease];
                row.avatarImage = img;
            }
        }
        row.onSelect = ^(NSString *tid) {
            if (weakSelf != nil && !weakSelf.closed) {
                [weakSelf hideImmediately];
                clowderDarwinTrayPopoverSelect(weakSelf.handleID, [tid UTF8String]);
            }
        };
        [self.listDocView addSubview:row];
        [row release];
    }
    [self.listDocView scrollPoint:NSZeroPoint];
    [self positionPanelWithWidth:kPopoverWidth height:totalH];
}

- (NSRect)statusButtonScreenRect {
    if (self.activeStatusButton == nil || self.activeStatusButton.window == nil) {
        [self syncStatusBarButtons];
    }
    NSStatusBarButton *btn = self.activeStatusButton;
    if (btn == nil || btn.window == nil) {
        return NSZeroRect;
    }
    NSRect inWin = [btn convertRect:btn.bounds toView:nil];
    return [btn.window convertRectToScreen:inWin];
}

- (void)positionPanelWithWidth:(CGFloat)w height:(CGFloat)h {
    NSRect btnRect = [self statusButtonScreenRect];
    NSScreen *screen = (self.activeStatusButton.window.screen != nil) ? self.activeStatusButton.window.screen : [NSScreen mainScreen];
    if (screen == nil) return;
    NSRect vis = screen.visibleFrame;

    CGFloat x = 0.0;
    CGFloat y = 0.0;
    if (!NSIsEmptyRect(btnRect)) {
        x = round(NSMidX(btnRect) - w * 0.5);
        y = round(NSMinY(btnRect) - kGapBelowBar - h);
    } else {
        x = round(NSMaxX(vis) - w - 16.0);
        y = round(NSMaxY(vis) - h - kGapBelowBar);
    }

    CGFloat minX = NSMinX(vis) + 8.0;
    CGFloat maxX = NSMaxX(vis) - w - 8.0;
    if (x > maxX) x = maxX;
    if (x < minX) x = minX;

    CGFloat minY = NSMinY(vis) + 8.0;
    CGFloat maxY = NSMaxY(vis) - h - kGapBelowBar;
    if (y > maxY) y = maxY;
    if (y < minY) y = minY;

    [self.panel setFrame:NSMakeRect(x, y, w, h) display:YES animate:NO];
}

- (void)showNow {
    if (self.closed || !self.hasItems) return;
    [self.showTimer invalidate];
    self.showTimer = nil;
    [self.hideTimer invalidate];
    self.hideTimer = nil;

    [self rebuildContentAndPosition];
    if (!self.hasItems || self.panel == nil) return;
    [self.panel orderFrontRegardless];
    self.visible = YES;
    [self installDismissMonitors];
}

- (void)hideImmediately {
    [self.showTimer invalidate];
    self.showTimer = nil;
    [self.hideTimer invalidate];
    self.hideTimer = nil;
    [self removeDismissMonitors];
    if (self.panel != nil && self.visible) {
        [self.panel orderOut:nil];
    }
    self.visible = NO;
}

- (void)installDismissMonitors {
    if (self.globalDismissMonitor == nil) {
        __block ClowderTrayPopoverController *weakSelf = self;
        self.globalDismissMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:(NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown)
                                                                           handler:^(NSEvent *event) {
            if (weakSelf == nil || weakSelf.closed || !weakSelf.visible) return;
            NSPoint pt = [NSEvent mouseLocation];
            if (!NSPointInRect(pt, weakSelf.panel.frame)) {
                [weakSelf hideImmediately];
            }
        }];
    }
    if (self.localKeyMonitor == nil) {
        __block ClowderTrayPopoverController *weakSelf = self;
        self.localKeyMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown
                                                                     handler:^NSEvent *(NSEvent *event) {
            if (weakSelf != nil && !weakSelf.closed && weakSelf.visible && event.keyCode == 53) {
                [weakSelf hideImmediately];
                return nil;
            }
            return event;
        }];
    }
}

- (void)removeDismissMonitors {
    if (self.globalDismissMonitor != nil) {
        [NSEvent removeMonitor:self.globalDismissMonitor];
        self.globalDismissMonitor = nil;
    }
    if (self.localKeyMonitor != nil) {
        [NSEvent removeMonitor:self.localKeyMonitor];
        self.localKeyMonitor = nil;
    }
}

- (BOOL)isMouseInHoverZone {
    NSPoint pt = [NSEvent mouseLocation];
    NSRect pFrame = (self.panel != nil) ? self.panel.frame : NSZeroRect;
    if (NSPointInRect(pt, pFrame)) return YES;

    NSRect bFrame = [self statusButtonScreenRect];
    if (!NSIsEmptyRect(bFrame)) {
        if (NSPointInRect(pt, bFrame)) return YES;
        // Bridge corridor between menu bar button and popover top edge.
        CGFloat left = MAX(NSMinX(pFrame), NSMinX(bFrame) - 16.0);
        CGFloat right = MIN(NSMaxX(pFrame), NSMaxX(bFrame) + 16.0);
        CGFloat bottom = NSMaxY(pFrame);
        CGFloat top = NSMinY(bFrame);
        if (right > left && top >= bottom) {
            NSRect corridor = NSMakeRect(left, bottom, right - left, top - bottom + 2.0);
            if (NSPointInRect(pt, corridor)) return YES;
        }
    }
    return NO;
}

- (void)mouseEntered:(NSEvent *)event {
    if (self.closed || !self.hasItems) return;
    [self.hideTimer invalidate];
    self.hideTimer = nil;

    NSString *src = event.trackingArea.userInfo[@"source"];
    if ([src isEqualToString:@"button"]) {
        NSUInteger idx = [self.buttonTrackAreas indexOfObjectIdenticalTo:event.trackingArea];
        if (idx != NSNotFound && idx < self.trackedButtons.count) {
            NSStatusBarButton *btn = self.trackedButtons[idx];
            if (btn.window != nil) {
                self.activeStatusButton = btn;
            }
        }
        if (self.visible) return;
        if (self.showTimer == nil) {
            self.showTimer = [NSTimer scheduledTimerWithTimeInterval:0.16
                                                              target:self
                                                            selector:@selector(onShowTimer:)
                                                            userInfo:nil
                                                             repeats:NO];
        }
    }
}

- (void)mouseExited:(NSEvent *)event {
    if (self.closed) return;
    NSString *src = event.trackingArea.userInfo[@"source"];
    if ([src isEqualToString:@"button"]) {
        [self.showTimer invalidate];
        self.showTimer = nil;
    }
    if (!self.visible) return;
    [self scheduleHideCheck:([src isEqualToString:@"button"] ? 0.30 : 0.26)];
}

- (void)onShowTimer:(NSTimer *)timer {
    self.showTimer = nil;
    if (self.closed || !self.hasItems) return;
    NSRect bFrame = [self statusButtonScreenRect];
    if (!NSIsEmptyRect(bFrame) && !NSPointInRect([NSEvent mouseLocation], NSInsetRect(bFrame, -4.0, -4.0))) {
        return;
    }
    [self showNow];
}

- (void)scheduleHideCheck:(NSTimeInterval)delay {
    [self.hideTimer invalidate];
    self.hideTimer = [NSTimer scheduledTimerWithTimeInterval:delay
                                                      target:self
                                                    selector:@selector(onHideTimer:)
                                                    userInfo:nil
                                                     repeats:NO];
}

- (void)onHideTimer:(NSTimer *)timer {
    self.hideTimer = nil;
    if (self.closed || !self.visible) return;
    if ([self isMouseInHoverZone]) {
        [self scheduleHideCheck:0.20];
        return;
    }
    [self hideImmediately];
}

@end

void *clowderTrayPopoverCreate(uintptr_t handleID) {
    ClowderTrayPopoverController *ctrl = [[ClowderTrayPopoverController alloc] initWithHandleID:handleID];
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            if (!ctrl.closed) {
                [ctrl startAttachDiscovery];
            }
        }
    });
    return (void *)ctrl;
}

void clowderTrayPopoverUpdate(void *ref, const char *jsonUTF8) {
    if (ref == NULL || jsonUTF8 == NULL) return;
    ClowderTrayPopoverController *ctrl = (ClowderTrayPopoverController *)ref;
    NSData *data = [[NSData alloc] initWithBytes:jsonUTF8 length:strlen(jsonUTF8)];
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            if (!ctrl.closed) {
                id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
                if ([obj isKindOfClass:[NSDictionary class]]) {
                    [ctrl applyStateDict:(NSDictionary *)obj];
                }
            }
        }
    });
    [data release];
}

void clowderTrayPopoverHide(void *ref) {
    if (ref == NULL) return;
    ClowderTrayPopoverController *ctrl = (ClowderTrayPopoverController *)ref;
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            if (!ctrl.closed) {
                [ctrl hideImmediately];
            }
        }
    });
}

void clowderTrayPopoverClose(void *ref) {
    if (ref == NULL) return;
    ClowderTrayPopoverController *ctrl = (ClowderTrayPopoverController *)ref;
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            ctrl.closed = YES;
            [ctrl teardownOnMain];
            [ctrl release];
        }
    });
}
