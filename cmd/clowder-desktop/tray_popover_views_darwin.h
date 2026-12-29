#import <Cocoa/Cocoa.h>

static const CGFloat kPopoverWidth = 312.0;
static const CGFloat kPopoverPad = 6.0;
static const CGFloat kHeaderHeight = 38.0;
static const CGFloat kRowHeight = 56.0;
static const CGFloat kCornerRadius = 14.0;
static const CGFloat kGapBelowBar = 6.0;
static const NSInteger kMaxVisibleRows = 5;

@interface ClowderTrayPanel : NSPanel
@end

@interface ClowderTintView : NSView
@property (nonatomic, assign) BOOL dark;
@end

@interface ClowderFlippedView : NSView
@end

@interface ClowderHoverView : NSView
@property (nonatomic, assign) BOOL dark;
@property (nonatomic, assign) BOOL hovered;
@property (nonatomic, retain) NSTrackingArea *trackArea;
@end

@interface ClowderEyeButton : ClowderHoverView
@property (nonatomic, copy) NSString *labelText;
@property (nonatomic, assign) BOOL slashed;
@property (nonatomic, copy) void (^onClick)(void);
@end

@interface ClowderTrayRowView : ClowderHoverView
@property (nonatomic, copy) NSString *topicID;
@property (nonatomic, copy) NSString *nameText;
@property (nonatomic, copy) NSString *previewText;
@property (nonatomic, copy) NSString *timeText;
@property (nonatomic, copy) NSString *unreadText;
@property (nonatomic, retain) NSImage *avatarImage;
@property (nonatomic, copy) void (^onSelect)(NSString *topicID);
@end
