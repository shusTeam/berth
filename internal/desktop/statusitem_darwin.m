//go:build darwin

// Menu bar item, ported from DevStop's StatusMetricsView and
// StatusBarController: two lines of 9pt monospaced-digit text, an optional
// 14pt template mark before the first line, 4pt of own horizontal padding.

#import <Cocoa/Cocoa.h>
#include "statusitem_darwin.h"

static const CGFloat kPadding = 4;

static NSFont *berthStatusFont(void) {
	return [NSFont monospacedSystemFontOfSize:9 weight:NSFontWeightMedium];
}

@interface BerthStatusView : NSView
@property(nonatomic, strong) NSTextField *primary;
@property(nonatomic, strong) NSTextField *secondary;
@property(nonatomic, strong) NSImageView *mark;
@property(nonatomic) BOOL branded;
@end

@implementation BerthStatusView
- (BOOL)isFlipped { return YES; }

- (instancetype)initWithFrame:(NSRect)frame {
	self = [super initWithFrame:frame];
	if (!self) return nil;
	_mark = [[NSImageView alloc] init];
	[self addSubview:_mark];
	_primary = [NSTextField labelWithString:@""];
	_secondary = [NSTextField labelWithString:@""];
	for (NSTextField *label in @[_primary, _secondary]) {
		label.alignment = NSTextAlignmentCenter;
		label.lineBreakMode = NSLineBreakByClipping;
		label.maximumNumberOfLines = 1;
		label.font = berthStatusFont();
		label.textColor = NSColor.labelColor;
		[self addSubview:label];
	}
	return self;
}

- (void)layout {
	[super layout];
	CGFloat padding = kPadding / 2;
	CGFloat width = MAX(0, self.bounds.size.width - kPadding);
	BOOL hasPrimary = self.primary.stringValue.length > 0;
	BOOL hasSecondary = self.secondary.stringValue.length > 0;
	BOOL single = !hasPrimary || !hasSecondary;
	if (!hasPrimary && hasSecondary) {
		CGFloat textWidth = [self.secondary.attributedStringValue size].width;
		CGFloat brandWidth = self.branded ? 18 : 0;
		CGFloat start = padding + MAX(0, (width - textWidth - brandWidth) / 2);
		self.secondary.frame = NSMakeRect(self.branded ? start + brandWidth : padding, 6, self.branded ? textWidth : width, 11);
		self.mark.frame = NSMakeRect(start, 4, 14, 14);
	} else {
		CGFloat textWidth = [self.primary.attributedStringValue size].width;
		CGFloat brandWidth = self.branded ? (!hasPrimary ? 14 : 18) : 0;
		CGFloat start = padding + MAX(0, (width - textWidth - brandWidth) / 2);
		self.primary.frame = NSMakeRect(self.branded ? start + brandWidth : padding, single ? 6 : 1, self.branded ? textWidth : width, 11);
		self.secondary.frame = NSMakeRect(padding, single ? 6 : 11, width, 11);
		self.mark.frame = NSMakeRect(start, single ? 4 : 0, 14, single ? 14 : 11);
	}
	self.mark.hidden = !self.branded;
	self.primary.hidden = !hasPrimary;
	self.secondary.hidden = !hasSecondary;
}

- (NSView *)hitTest:(NSPoint)point { return nil; }
@end

@interface BerthStatusController : NSObject
@property(nonatomic, strong) NSStatusItem *item;
@property(nonatomic, strong) BerthStatusView *view;
@property(nonatomic, strong) NSMenu *menu;
@property(nonatomic) BOOL wasVisible;
@end

static BerthStatusController *controller;

@implementation BerthStatusController
- (void)clicked:(id)sender {
	NSEvent *event = NSApp.currentEvent;
	BOOL secondary = event.type == NSEventTypeRightMouseUp || (event.modifierFlags & NSEventModifierFlagControl);
	if (secondary) {
		[self.item popUpStatusItemMenu:self.menu];
		return;
	}
	NSRect frame = self.item.button.window.frame;
	berthStatusItemClicked(frame.origin.x, NSMaxY(NSScreen.screens.firstObject.frame) - frame.origin.y, frame.size.width, frame.size.height);
}
- (void)menuPicked:(NSMenuItem *)sender { berthStatusItemMenu((int)sender.tag); }
@end

// Attributed line: each range in warn gets the system warning colour.
static NSAttributedString *berthLine(const char *text, const int *warn, int warnCount) {
	NSString *string = text ? [NSString stringWithUTF8String:text] : @"";
	NSMutableAttributedString *out = [[NSMutableAttributedString alloc] initWithString:string
		attributes:@{NSFontAttributeName: berthStatusFont(), NSForegroundColorAttributeName: NSColor.labelColor}];
	for (int i = 0; i + 1 < warnCount * 2; i += 2) {
		NSRange range = NSMakeRange(warn[i], warn[i + 1]);
		if (NSMaxRange(range) <= string.length) [out addAttribute:NSForegroundColorAttributeName value:NSColor.systemOrangeColor range:range];
	}
	return out;
}

static void berthPopulateMenu(NSMenu *menu, NSArray<NSString *> *titles) {
	[menu removeAllItems];
	for (NSUInteger i = 0; i < titles.count; i++) {
		NSString *title = titles[i];
		if (title.length == 0) { [menu addItem:NSMenuItem.separatorItem]; continue; }
		NSMenuItem *entry = [[NSMenuItem alloc] initWithTitle:title action:@selector(menuPicked:) keyEquivalent:@""];
		entry.target = controller;
		entry.tag = i;
		[menu addItem:entry];
	}
}

void berthStatusItemCreate(const void *markPNG, int markLength, const char **menuTitles, int menuCount) {
	NSData *markData = markPNG && markLength > 0 ? [NSData dataWithBytes:markPNG length:markLength] : nil;
	NSMutableArray<NSString *> *titles = [NSMutableArray arrayWithCapacity:menuCount];
	for (int i = 0; i < menuCount; i++) {
		NSString *title = menuTitles[i] ? [NSString stringWithUTF8String:menuTitles[i]] : nil;
		[titles addObject:title ?: @""];
	}
	dispatch_async(dispatch_get_main_queue(), ^{
		if (controller) return;
		controller = [[BerthStatusController alloc] init];
		controller.item = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
		controller.item.autosaveName = @"Berth.DeviceMetrics";
		NSStatusBarButton *button = controller.item.button;
		button.target = controller;
		button.action = @selector(clicked:);
		[button sendActionOn:NSEventMaskLeftMouseUp | NSEventMaskRightMouseUp];
		controller.view = [[BerthStatusView alloc] initWithFrame:button.bounds];
		controller.view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
		if (markData) {
			NSImage *image = [[NSImage alloc] initWithData:markData];
			image.template = YES;
			image.size = NSMakeSize(14, 14);
			controller.view.mark.image = image;
		}
		[button addSubview:controller.view];
		controller.menu = [[NSMenu alloc] init];
		berthPopulateMenu(controller.menu, titles);
	});
}

void berthStatusItemUpdateMenu(const char **menuTitles, int menuCount) {
	NSMutableArray<NSString *> *titles = [NSMutableArray arrayWithCapacity:menuCount];
	for (int i = 0; i < menuCount; i++) {
		NSString *title = menuTitles[i] ? [NSString stringWithUTF8String:menuTitles[i]] : nil;
		[titles addObject:title ?: @""];
	}
	dispatch_async(dispatch_get_main_queue(), ^{
		if (!controller || !controller.menu) return;
		berthPopulateMenu(controller.menu, titles);
	});
}

void berthStatusItemUpdate(const char *primary, const char *secondary, int branded, double width, int visible,
	const int *warnPrimary, int warnPrimaryCount, const int *warnSecondary, int warnSecondaryCount, const char *tooltip, const char *dragHint) {
	NSAttributedString *first = berthLine(primary, warnPrimary, warnPrimaryCount);
	NSAttributedString *second = berthLine(secondary, warnSecondary, warnSecondaryCount);
	NSString *tip = tooltip ? [NSString stringWithUTF8String:tooltip] : @"";
	NSString *hint = dragHint ? [NSString stringWithUTF8String:dragHint] : @"";
	dispatch_async(dispatch_get_main_queue(), ^{
		if (!controller) return;
		BOOL shouldShow = visible != 0;
		BOOL entering = shouldShow && !controller.wasVisible;
		controller.wasVisible = shouldShow;
		if (entering && !NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
			controller.view.alphaValue = 0.0;
		}
		if (controller.item.visible != shouldShow) controller.item.visible = shouldShow;
		if (!shouldShow) return;
		if (controller.item.length != width) controller.item.length = width;
		controller.view.branded = branded != 0;
		controller.view.primary.attributedStringValue = first;
		controller.view.secondary.attributedStringValue = second;
		controller.view.needsLayout = YES;
		if (hint.length > 0) {
			controller.item.button.toolTip = [NSString stringWithFormat:@"%@\n%@", tip, hint];
		} else {
			controller.item.button.toolTip = tip;
		}
		[controller.item.button setAccessibilityValue:tip];
		if (entering && !NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
			[NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
				ctx.duration = 0.18;
				controller.view.animator.alphaValue = 1.0;
			} completionHandler:nil];
		} else {
			controller.view.alphaValue = 1.0;
		}
	});
}

double berthStatusTextWidth(const char *text) {
	NSString *string = text ? [NSString stringWithUTF8String:text] : @"";
	return [string sizeWithAttributes:@{NSFontAttributeName: berthStatusFont()}].width;
}
