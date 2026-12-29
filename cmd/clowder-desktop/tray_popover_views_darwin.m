#import "tray_popover_views_darwin.h"

@implementation ClowderTrayPanel
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

@implementation ClowderTintView
- (void)drawRect:(NSRect)dirtyRect {
    NSColor *fill = self.dark
        ? [NSColor colorWithSRGBRed:0.12 green:0.14 blue:0.16 alpha:0.82]
        : [NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:0.88];
    [fill setFill];
    NSRectFillUsingOperation(dirtyRect, NSCompositingOperationSourceOver);
}
@end

@implementation ClowderFlippedView
- (BOOL)isFlipped { return YES; }
@end

@implementation ClowderHoverView

- (void)dealloc {
    if (_trackArea != nil) {
        [self removeTrackingArea:_trackArea];
        [_trackArea release];
    }
    [super dealloc];
}

- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }

- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    if (self.trackArea != nil) {
        [self removeTrackingArea:self.trackArea];
        self.trackArea = nil;
    }
    NSTrackingArea *ta = [[NSTrackingArea alloc]
        initWithRect:self.bounds
             options:(NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways | NSTrackingInVisibleRect)
               owner:self
            userInfo:nil];
    self.trackArea = ta;
    [self addTrackingArea:ta];
    [ta release];
}

- (void)mouseEntered:(NSEvent *)event {
    self.hovered = YES;
    [[NSCursor pointingHandCursor] set];
    [self setNeedsDisplay:YES];
}

- (void)mouseExited:(NSEvent *)event {
    self.hovered = NO;
    [[NSCursor arrowCursor] set];
    [self setNeedsDisplay:YES];
}

- (void)mouseDown:(NSEvent *)event {
    // Capture mouseDown so mouseUp fires cleanly inside a non-activating panel.
}

@end

@implementation ClowderEyeButton

- (void)dealloc {
    [_labelText release];
    [_onClick release];
    [super dealloc];
}

- (void)mouseUp:(NSEvent *)event {
    NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
    if (NSPointInRect(pt, self.bounds) && self.onClick != nil) {
        self.onClick();
    }
}

- (void)drawRect:(NSRect)dirtyRect {
    NSColor *fg = self.hovered
        ? (self.dark ? [NSColor colorWithSRGBRed:0.42 green:0.70 blue:0.98 alpha:1.0]
                     : [NSColor colorWithSRGBRed:0.08 green:0.39 blue:0.67 alpha:1.0])
        : (self.dark ? [NSColor colorWithSRGBRed:0.67 green:0.73 blue:0.79 alpha:1.0]
                     : [NSColor colorWithSRGBRed:0.35 green:0.40 blue:0.45 alpha:1.0]);

    // Draw crisp 14x14 vector eye icon on the left.
    CGFloat midY = NSMidY(self.bounds);
    CGFloat iconX = 4.0, iconW = 14.0, iconH = 9.0;
    [fg setStroke];
    NSBezierPath *eye = [NSBezierPath bezierPath];
    [eye setLineWidth:1.35];
    [eye setLineCapStyle:NSLineCapStyleRound];
    [eye setLineJoinStyle:NSLineJoinStyleRound];
    [eye moveToPoint:NSMakePoint(iconX, midY)];
    [eye curveToPoint:NSMakePoint(iconX + iconW, midY)
        controlPoint1:NSMakePoint(iconX + iconW * 0.30, midY + iconH * 0.68)
        controlPoint2:NSMakePoint(iconX + iconW * 0.70, midY + iconH * 0.68)];
    [eye curveToPoint:NSMakePoint(iconX, midY)
        controlPoint1:NSMakePoint(iconX + iconW * 0.70, midY - iconH * 0.68)
        controlPoint2:NSMakePoint(iconX + iconW * 0.30, midY - iconH * 0.68)];
    [eye stroke];

    NSBezierPath *pupil = [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(iconX + iconW * 0.5 - 2.0, midY - 2.0, 4.0, 4.0)];
    [pupil setLineWidth:1.35];
    [pupil stroke];

    if (self.slashed) {
        NSBezierPath *slash = [NSBezierPath bezierPath];
        [slash setLineWidth:1.4];
        [slash setLineCapStyle:NSLineCapStyleRound];
        [slash moveToPoint:NSMakePoint(iconX + 1.0, midY - 5.0)];
        [slash lineToPoint:NSMakePoint(iconX + iconW - 1.0, midY + 5.0)];
        [slash stroke];
    }

    if (self.labelText.length > 0) {
        NSDictionary *attrs = @{
            NSFontAttributeName: [NSFont systemFontOfSize:11.5 weight:NSFontWeightRegular],
            NSForegroundColorAttributeName: fg,
        };
        NSSize sz = [self.labelText sizeWithAttributes:attrs];
        [self.labelText drawAtPoint:NSMakePoint(iconX + iconW + 5.0, round(midY - sz.height * 0.5)) withAttributes:attrs];
    }
}

@end

@implementation ClowderTrayRowView

- (void)dealloc {
    [_topicID release];
    [_nameText release];
    [_previewText release];
    [_timeText release];
    [_unreadText release];
    [_avatarImage release];
    [_onSelect release];
    [super dealloc];
}

- (BOOL)isFlipped { return YES; }

- (void)mouseUp:(NSEvent *)event {
    NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
    if (NSPointInRect(pt, self.bounds) && self.onSelect != nil && self.topicID.length > 0) {
        self.onSelect(self.topicID);
    }
}

- (void)drawRect:(NSRect)dirtyRect {
    NSRect bounds = self.bounds;
    if (self.hovered) {
        NSColor *hoverBg = self.dark
            ? [NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:0.09]
            : [NSColor colorWithSRGBRed:0.92 green:0.945 blue:0.96 alpha:0.95];
        [hoverBg setFill];
        [[NSBezierPath bezierPathWithRoundedRect:bounds xRadius:10.0 yRadius:10.0] fill];
    }

    // 38x38 rounded avatar on the left.
    NSRect avatarRect = NSMakeRect(10.0, floor((bounds.size.height - 38.0) / 2.0), 38.0, 38.0);
    [NSGraphicsContext saveGraphicsState];
    [[NSBezierPath bezierPathWithRoundedRect:avatarRect xRadius:10.0 yRadius:10.0] addClip];
    if (self.avatarImage != nil) {
        [self.avatarImage drawInRect:avatarRect
                            fromRect:NSZeroRect
                           operation:NSCompositingOperationSourceOver
                            fraction:1.0
                      respectFlipped:YES
                               hints:@{NSImageHintInterpolation: @(NSImageInterpolationHigh)}];
    } else {
        NSColor *fbBg = self.dark
            ? [NSColor colorWithSRGBRed:0.20 green:0.24 blue:0.29 alpha:1.0]
            : [NSColor colorWithSRGBRed:0.90 green:0.93 blue:0.96 alpha:1.0];
        [fbBg setFill];
        NSRectFill(avatarRect);
    }
    [NSGraphicsContext restoreGraphicsState];

    NSColor *nameColor = self.dark
        ? [NSColor colorWithSRGBRed:0.94 green:0.95 blue:0.96 alpha:1.0]
        : [NSColor colorWithSRGBRed:0.12 green:0.16 blue:0.18 alpha:1.0];
    NSColor *subColor = self.dark
        ? [NSColor colorWithSRGBRed:0.64 green:0.69 blue:0.74 alpha:1.0]
        : [NSColor colorWithSRGBRed:0.40 green:0.44 blue:0.48 alpha:1.0];
    NSColor *timeColor = self.dark
        ? [NSColor colorWithSRGBRed:0.56 green:0.61 blue:0.66 alpha:1.0]
        : [NSColor colorWithSRGBRed:0.46 green:0.51 blue:0.55 alpha:1.0];

    // Right column: time on top, red unread badge pill on bottom.
    NSDictionary *timeAttrs = @{
        NSFontAttributeName: [NSFont monospacedDigitSystemFontOfSize:11.0 weight:NSFontWeightRegular],
        NSForegroundColorAttributeName: timeColor,
    };
    NSSize timeSz = self.timeText.length > 0 ? [self.timeText sizeWithAttributes:timeAttrs] : NSZeroSize;

    NSDictionary *badgeAttrs = @{
        NSFontAttributeName: [NSFont monospacedDigitSystemFontOfSize:11.0 weight:NSFontWeightSemibold],
        NSForegroundColorAttributeName: [NSColor whiteColor],
    };
    NSSize badgeTextSz = self.unreadText.length > 0 ? [self.unreadText sizeWithAttributes:badgeAttrs] : NSZeroSize;
    CGFloat badgeW = self.unreadText.length > 0 ? MAX(17.0, ceil(badgeTextSz.width) + 10.0) : 0.0;
    CGFloat badgeH = 17.0;

    CGFloat rightColW = MAX(timeSz.width, badgeW);
    CGFloat rightEdge = bounds.size.width - 10.0;
    if (self.timeText.length > 0) {
        [self.timeText drawAtPoint:NSMakePoint(rightEdge - timeSz.width, 10.0) withAttributes:timeAttrs];
    }
    if (self.unreadText.length > 0) {
        NSRect pill = NSMakeRect(rightEdge - badgeW, 30.0, badgeW, badgeH);
        [[NSColor colorWithSRGBRed:0.898 green:0.306 blue:0.286 alpha:1.0] setFill];
        [[NSBezierPath bezierPathWithRoundedRect:pill xRadius:badgeH / 2.0 yRadius:badgeH / 2.0] fill];
        [self.unreadText drawAtPoint:NSMakePoint(pill.origin.x + (badgeW - badgeTextSz.width) / 2.0,
                                                 pill.origin.y + (badgeH - badgeTextSz.height) / 2.0 - 0.5)
                      withAttributes:badgeAttrs];
    }

    // Center column: name and single-line truncated preview.
    CGFloat textX = NSMaxX(avatarRect) + 11.0;
    CGFloat textMaxW = MAX(40.0, rightEdge - rightColW - 10.0 - textX);

    NSMutableParagraphStyle *trunc = [[[NSMutableParagraphStyle alloc] init] autorelease];
    trunc.lineBreakMode = NSLineBreakByTruncatingTail;

    NSDictionary *nameAttrs = @{
        NSFontAttributeName: [NSFont systemFontOfSize:13.5 weight:NSFontWeightMedium],
        NSForegroundColorAttributeName: nameColor,
        NSParagraphStyleAttributeName: trunc,
    };
    NSDictionary *subAttrs = @{
        NSFontAttributeName: [NSFont systemFontOfSize:12.0 weight:NSFontWeightRegular],
        NSForegroundColorAttributeName: subColor,
        NSParagraphStyleAttributeName: trunc,
    };

    if (self.nameText.length > 0) {
        [self.nameText drawInRect:NSMakeRect(textX, 9.0, textMaxW, 18.0) withAttributes:nameAttrs];
    }
    if (self.previewText.length > 0) {
        [self.previewText drawInRect:NSMakeRect(textX, 30.0, textMaxW, 17.0) withAttributes:subAttrs];
    }
}

@end
