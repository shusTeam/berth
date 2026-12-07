//go:build darwin

// Native macOS menu bar status item inspired by LemonMonitor's modular fixed-width
// dual-layer readout design: 11pt monospaced-digit value over 7pt 0.72-alpha micro-label,
// 1x14pt template dividers, crisp 5x7pt template network arrows inside native NSView/NSTextField
// Auto Layout containers, notch-safe priority item, and optional split NSStatusItems.

#import <Cocoa/Cocoa.h>
#import <objc/message.h>
#include "statusitem_darwin.h"

@interface BerthCellModel : NSObject
@property(nonatomic, copy) NSString *cellID;
@property(nonatomic, copy) NSString *topText;
@property(nonatomic, copy) NSString *bottomText;
@property(nonatomic) int kind;
@property(nonatomic) int colorLevel;
@property(nonatomic) BOOL dividerBefore;
@property(nonatomic) CGFloat width;
@end

@implementation BerthCellModel
@end

@interface BerthCellSlot : NSObject
@property(nonatomic) int kind;
@property(nonatomic, strong) NSTextField *topLabel;
@property(nonatomic, strong) NSTextField *bottomLabel;
@property(nonatomic, strong) NSImageView *upIcon;
@property(nonatomic, strong) NSImageView *dnIcon;
@property(nonatomic, strong) NSImageView *logoIcon;
@end

@implementation BerthCellSlot
@end

static NSImage *berthLogoImage;
static NSImage *berthNetUpImage;
static NSImage *berthNetDownImage;
static NSImage *berthDividerImage;

static NSImage *berthCreateArrowImage(BOOL up) {
	NSSize size = NSMakeSize(5, 7);
	NSImage *img = [NSImage imageWithSize:size flipped:NO drawingHandler:^BOOL(NSRect dstRect) {
		NSBezierPath *path = [NSBezierPath bezierPath];
		path.lineWidth = 1.15;
		path.lineCapStyle = NSLineCapStyleRound;
		path.lineJoinStyle = NSLineJoinStyleRound;
		if (up) {
			[path moveToPoint:NSMakePoint(2.5, 1.0)];
			[path lineToPoint:NSMakePoint(2.5, 6.0)];
			[path moveToPoint:NSMakePoint(0.9, 4.3)];
			[path lineToPoint:NSMakePoint(2.5, 6.0)];
			[path lineToPoint:NSMakePoint(4.1, 4.3)];
		} else {
			[path moveToPoint:NSMakePoint(2.5, 6.0)];
			[path lineToPoint:NSMakePoint(2.5, 1.0)];
			[path moveToPoint:NSMakePoint(0.9, 2.7)];
			[path lineToPoint:NSMakePoint(2.5, 1.0)];
			[path lineToPoint:NSMakePoint(4.1, 2.7)];
		}
		[NSColor.blackColor setStroke];
		[path stroke];
		return YES;
	}];
	[img setTemplate:YES];
	return img;
}

static NSImage *berthCreateDividerImage(void) {
	NSSize size = NSMakeSize(1, 14);
	NSImage *img = [NSImage imageWithSize:size flipped:NO drawingHandler:^BOOL(NSRect dstRect) {
		[NSColor.blackColor setFill];
		NSRectFill(dstRect);
		return YES;
	}];
	[img setTemplate:YES];
	return img;
}

static NSStatusItem *berthNewStatusItem(NSString *autosaveName) {
	NSStatusBar *bar = NSStatusBar.systemStatusBar;
	NSStatusItem *item = nil;
	SEL prioSel = NSSelectorFromString(@"_statusItemWithLength:withPriority:");
	if ([bar respondsToSelector:prioSel]) {
		@try {
			typedef NSStatusItem *(*PrioFn)(id, SEL, CGFloat, NSInteger);
			PrioFn fn = (PrioFn)objc_msgSend;
			item = fn(bar, prioSel, NSVariableStatusItemLength, 1000);
		} @catch (__unused NSException *ex) {
			item = nil;
		}
	}
	if (!item) {
		item = [bar statusItemWithLength:NSVariableStatusItemLength];
	}
	if (autosaveName.length > 0) {
		item.autosaveName = autosaveName;
	}
	return item;
}

static NSColor *berthColorForLevel(int level) {
	switch (level) {
	case 1:
		return NSColor.systemGreenColor;
	case 2:
		return NSColor.systemOrangeColor;
	case 3:
		return NSColor.systemRedColor;
	case 4:
		return NSColor.systemBlueColor;
	case 5:
		return [NSColor.controlTextColor colorWithAlphaComponent:0.45];
	default:
		return NSColor.controlTextColor;
	}
}

static void berthApplyTint(NSImageView *imgView, int colorLevel) {
	if (!imgView) return;
	if (@available(macOS 10.14, *)) {
		if (colorLevel == 0) {
			imgView.contentTintColor = nil;
		} else {
			imgView.contentTintColor = berthColorForLevel(colorLevel);
		}
	}
}

static NSAttributedString *berthNetRateAttr(NSString *raw, NSColor *color) {
	if (!raw) raw = @"";
	NSRange spaceRange = [raw rangeOfString:@" "];
	NSString *numPart = raw;
	NSString *unitPart = @"";
	if (spaceRange.location != NSNotFound) {
		numPart = [raw substringToIndex:spaceRange.location];
		unitPart = [raw substringFromIndex:spaceRange.location];
	}
	NSMutableAttributedString *attr = [[NSMutableAttributedString alloc] init];
	NSFont *numFont = [NSFont monospacedDigitSystemFontOfSize:9.0 weight:NSFontWeightMedium];
	NSFont *unitFont = [NSFont systemFontOfSize:7.5 weight:NSFontWeightRegular];
	if (numPart.length > 0) {
		[attr appendAttributedString:[[NSAttributedString alloc] initWithString:numPart attributes:@{
			NSFontAttributeName: numFont,
			NSForegroundColorAttributeName: color,
		}]];
	}
	if (unitPart.length > 0) {
		[attr appendAttributedString:[[NSAttributedString alloc] initWithString:unitPart attributes:@{
			NSFontAttributeName: unitFont,
			NSForegroundColorAttributeName: [color colorWithAlphaComponent:0.78],
		}]];
	}
	return attr;
}

static NSTextField *berthMakeLabel(NSFont *font, NSTextAlignment align) {
	NSTextField *tf = [NSTextField labelWithString:@""];
	tf.translatesAutoresizingMaskIntoConstraints = NO;
	tf.font = font;
	tf.alignment = align;
	tf.lineBreakMode = NSLineBreakByClipping;
	tf.usesSingleLineMode = YES;
	tf.maximumNumberOfLines = 1;
	return tf;
}

@interface BerthStatusView : NSView
@property(nonatomic, copy) NSString *layoutKey;
@property(nonatomic, strong) NSArray<BerthCellSlot *> *slots;
- (void)applyCells:(NSArray<BerthCellModel *> *)cells compact:(BOOL)compact;
@end

@implementation BerthStatusView
- (NSView *)hitTest:(NSPoint)point { return nil; }

- (void)applyCells:(NSArray<BerthCellModel *> *)cells compact:(BOOL)compact {
	NSMutableString *key = [NSMutableString stringWithString:(compact ? @"c=1|" : @"c=0|")];
	for (BerthCellModel *cell in cells) {
		[key appendFormat:@"%@:%d:%.0f:%d|", cell.cellID ?: @"", cell.kind, cell.width, cell.dividerBefore ? 1 : 0];
	}

	if (![key isEqualToString:self.layoutKey]) {
		while (self.subviews.count > 0) {
			[self.subviews.firstObject removeFromSuperview];
		}

		NSMutableArray<BerthCellSlot *> *newSlots = [NSMutableArray arrayWithCapacity:cells.count];
		NSMutableArray<NSLayoutConstraint *> *cons = [NSMutableArray array];
		NSLayoutXAxisAnchor *prevAnchor = self.leadingAnchor;
		CGFloat pendingGap = 3.0;

		NSFont *valFont = [NSFont monospacedDigitSystemFontOfSize:(compact ? 10.5 : 11.0) weight:NSFontWeightMedium];
		NSFont *lblFont = [NSFont systemFontOfSize:7.0 weight:NSFontWeightMedium];
		NSFont *netFont = [NSFont monospacedDigitSystemFontOfSize:9.0 weight:NSFontWeightMedium];

		for (BerthCellModel *cell in cells) {
			if (cell.dividerBefore) {
				NSImageView *divView = [[NSImageView alloc] init];
				divView.translatesAutoresizingMaskIntoConstraints = NO;
				divView.image = berthDividerImage;
				divView.imageScaling = NSImageScaleNone;
				divView.alphaValue = 0.25;
				[self addSubview:divView];
				[cons addObjectsFromArray:@[
					[divView.leadingAnchor constraintEqualToAnchor:prevAnchor constant:(pendingGap + 3.0)],
					[divView.centerYAnchor constraintEqualToAnchor:self.centerYAnchor],
					[divView.widthAnchor constraintEqualToConstant:1.0],
					[divView.heightAnchor constraintEqualToConstant:14.0],
				]];
				prevAnchor = divView.trailingAnchor;
				pendingGap = 3.0;
			}

			NSView *container = [[NSView alloc] init];
			container.translatesAutoresizingMaskIntoConstraints = NO;
			[self addSubview:container];
			[cons addObjectsFromArray:@[
				[container.leadingAnchor constraintEqualToAnchor:prevAnchor constant:pendingGap],
				[container.centerYAnchor constraintEqualToAnchor:self.centerYAnchor],
				[container.widthAnchor constraintEqualToConstant:cell.width],
				[container.heightAnchor constraintEqualToConstant:22.0],
			]];
			prevAnchor = container.trailingAnchor;
			pendingGap = 0.0;

			BerthCellSlot *slot = [[BerthCellSlot alloc] init];
			slot.kind = cell.kind;

			if (cell.kind == 0) {
				NSImageView *logoView = [[NSImageView alloc] init];
				logoView.translatesAutoresizingMaskIntoConstraints = NO;
				logoView.image = berthLogoImage;
				logoView.imageScaling = NSImageScaleNone;
				logoView.alphaValue = 0.95;
				[container addSubview:logoView];
				[cons addObjectsFromArray:@[
					[logoView.centerXAnchor constraintEqualToAnchor:container.centerXAnchor],
					[logoView.centerYAnchor constraintEqualToAnchor:container.centerYAnchor],
					[logoView.widthAnchor constraintEqualToConstant:14.0],
					[logoView.heightAnchor constraintEqualToConstant:14.0],
				]];
				slot.logoIcon = logoView;
			} else if (cell.kind == 2) {
				NSView *netGroup = [[NSView alloc] init];
				netGroup.translatesAutoresizingMaskIntoConstraints = NO;
				[container addSubview:netGroup];

				NSLayoutConstraint *hugW = [netGroup.widthAnchor constraintEqualToConstant:0.0];
				hugW.priority = NSLayoutPriorityDefaultLow;
				NSLayoutConstraint *maxW = [netGroup.widthAnchor constraintLessThanOrEqualToAnchor:container.widthAnchor];
				maxW.priority = 999;
				[cons addObjectsFromArray:@[
					[netGroup.centerXAnchor constraintEqualToAnchor:container.centerXAnchor],
					[netGroup.topAnchor constraintEqualToAnchor:container.topAnchor],
					[netGroup.bottomAnchor constraintEqualToAnchor:container.bottomAnchor],
					hugW,
					maxW,
				]];

				NSImageView *upIcon = [[NSImageView alloc] init];
				upIcon.translatesAutoresizingMaskIntoConstraints = NO;
				upIcon.image = berthNetUpImage;
				upIcon.imageScaling = NSImageScaleNone;
				upIcon.alphaValue = 0.85;
				[upIcon setContentHuggingPriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationHorizontal];
				[upIcon setContentCompressionResistancePriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationHorizontal];
				[netGroup addSubview:upIcon];

				NSTextField *upLabel = berthMakeLabel(netFont, NSTextAlignmentLeft);
				[upLabel setContentHuggingPriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationHorizontal];
				[upLabel setContentCompressionResistancePriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationHorizontal];
				[netGroup addSubview:upLabel];

				NSImageView *dnIcon = [[NSImageView alloc] init];
				dnIcon.translatesAutoresizingMaskIntoConstraints = NO;
				dnIcon.image = berthNetDownImage;
				dnIcon.imageScaling = NSImageScaleNone;
				dnIcon.alphaValue = 0.85;
				[dnIcon setContentHuggingPriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationHorizontal];
				[dnIcon setContentCompressionResistancePriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationHorizontal];
				[netGroup addSubview:dnIcon];

				NSTextField *dnLabel = berthMakeLabel(netFont, NSTextAlignmentLeft);
				[dnLabel setContentHuggingPriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationHorizontal];
				[dnLabel setContentCompressionResistancePriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationHorizontal];
				[netGroup addSubview:dnLabel];

				[cons addObjectsFromArray:@[
					[upIcon.leadingAnchor constraintEqualToAnchor:netGroup.leadingAnchor],
					[upIcon.topAnchor constraintEqualToAnchor:netGroup.topAnchor constant:2.5],
					[upIcon.widthAnchor constraintEqualToConstant:5.0],
					[upIcon.heightAnchor constraintEqualToConstant:7.0],

					[upLabel.leadingAnchor constraintEqualToAnchor:upIcon.trailingAnchor constant:1.5],
					[upLabel.centerYAnchor constraintEqualToAnchor:upIcon.centerYAnchor],

					[dnIcon.leadingAnchor constraintEqualToAnchor:netGroup.leadingAnchor],
					[dnIcon.bottomAnchor constraintEqualToAnchor:netGroup.bottomAnchor constant:-2.0],
					[dnIcon.widthAnchor constraintEqualToConstant:5.0],
					[dnIcon.heightAnchor constraintEqualToConstant:7.0],

					[dnLabel.leadingAnchor constraintEqualToAnchor:dnIcon.trailingAnchor constant:1.5],
					[dnLabel.centerYAnchor constraintEqualToAnchor:dnIcon.centerYAnchor],

					[netGroup.trailingAnchor constraintGreaterThanOrEqualToAnchor:upLabel.trailingAnchor],
					[netGroup.trailingAnchor constraintGreaterThanOrEqualToAnchor:dnLabel.trailingAnchor],
				]];

				slot.upIcon = upIcon;
				slot.dnIcon = dnIcon;
				slot.topLabel = upLabel;
				slot.bottomLabel = dnLabel;
			} else {
				NSTextField *topLabel = berthMakeLabel(valFont, NSTextAlignmentCenter);
				[container addSubview:topLabel];

				NSTextField *bottomLabel = berthMakeLabel(lblFont, NSTextAlignmentCenter);
				bottomLabel.alphaValue = 0.72;
				[container addSubview:bottomLabel];

				[cons addObjectsFromArray:@[
					[topLabel.centerXAnchor constraintEqualToAnchor:container.centerXAnchor],
					[topLabel.topAnchor constraintEqualToAnchor:container.topAnchor constant:0.5],

					[bottomLabel.centerXAnchor constraintEqualToAnchor:container.centerXAnchor],
					[bottomLabel.bottomAnchor constraintEqualToAnchor:container.bottomAnchor constant:-0.5],
				]];

				slot.topLabel = topLabel;
				slot.bottomLabel = bottomLabel;
			}

			[newSlots addObject:slot];
		}

		[NSLayoutConstraint activateConstraints:cons];
		self.slots = newSlots;
		self.layoutKey = key;
	}

	NSUInteger count = MIN(cells.count, self.slots.count);
	for (NSUInteger i = 0; i < count; i++) {
		BerthCellModel *cell = cells[i];
		BerthCellSlot *slot = self.slots[i];
		if (slot.kind == 2) {
			NSColor *valColor = berthColorForLevel(cell.colorLevel);
			slot.topLabel.attributedStringValue = berthNetRateAttr(cell.topText, valColor);
			slot.bottomLabel.attributedStringValue = berthNetRateAttr(cell.bottomText, valColor);
			berthApplyTint(slot.upIcon, cell.colorLevel);
			berthApplyTint(slot.dnIcon, cell.colorLevel);
		} else if (slot.kind == 1) {
			slot.topLabel.stringValue = cell.topText ?: @"";
			slot.topLabel.textColor = berthColorForLevel(cell.colorLevel);
			slot.bottomLabel.stringValue = cell.bottomText ?: @"";
			slot.bottomLabel.textColor = NSColor.controlTextColor;
		}
	}
}
@end

@interface BerthStatusController : NSObject
@property(nonatomic, strong) NSStatusItem *mainItem;
@property(nonatomic, strong) BerthStatusView *mainView;
@property(nonatomic, strong) NSMutableDictionary<NSString *, NSStatusItem *> *splitItemsMap;
@property(nonatomic, strong) NSMenu *menu;
@property(nonatomic) BOOL wasVisible;
@end

static BerthStatusController *controller;

@implementation BerthStatusController
- (void)clicked:(id)sender {
	NSEvent *event = NSApp.currentEvent;
	BOOL secondary = event.type == NSEventTypeRightMouseUp || (event.modifierFlags & NSEventModifierFlagControl);
	NSStatusBarButton *btn = [sender isKindOfClass:NSStatusBarButton.class] ? (NSStatusBarButton *)sender : self.mainItem.button;
	if (secondary) {
		[self.menu popUpMenuPositioningItem:nil atLocation:NSMakePoint(0, NSHeight(btn.bounds) + 2) inView:btn];
		return;
	}
	NSRect frame = btn.window.frame;
	berthStatusItemClicked(frame.origin.x, NSMaxY(NSScreen.screens.firstObject.frame) - frame.origin.y, frame.size.width, frame.size.height);
}
- (void)menuPicked:(NSMenuItem *)sender { berthStatusItemMenu((int)sender.tag); }
@end

static void configureButton(NSStatusBarButton *button, BerthStatusController *ctrl, BerthStatusView *view) {
	button.target = ctrl;
	button.action = @selector(clicked:);
	[button sendActionOn:NSEventMaskLeftMouseUp | NSEventMaskRightMouseUp];
	view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
	[button addSubview:view];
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
	@autoreleasepool {
		NSData *markData = markPNG && markLength > 0 ? [NSData dataWithBytes:markPNG length:markLength] : nil;
		NSMutableArray<NSString *> *titles = [NSMutableArray arrayWithCapacity:menuCount];
		for (int i = 0; i < menuCount; i++) {
			NSString *title = menuTitles[i] ? [NSString stringWithUTF8String:menuTitles[i]] : nil;
			[titles addObject:title ?: @""];
		}
		dispatch_async(dispatch_get_main_queue(), ^{
			if (controller) return;
			if (markData) {
				NSImage *image = [[NSImage alloc] initWithData:markData];
				image.template = YES;
				image.size = NSMakeSize(14, 14);
				berthLogoImage = image;
			}
			berthNetUpImage = berthCreateArrowImage(YES);
			berthNetDownImage = berthCreateArrowImage(NO);
			berthDividerImage = berthCreateDividerImage();

			controller = [[BerthStatusController alloc] init];
			controller.splitItemsMap = [NSMutableDictionary dictionary];
			controller.mainItem = berthNewStatusItem(@"Berth.DeviceMetrics");
			controller.mainView = [[BerthStatusView alloc] initWithFrame:controller.mainItem.button.bounds];
			configureButton(controller.mainItem.button, controller, controller.mainView);

			controller.menu = [[NSMenu alloc] init];
			for (NSUInteger i = 0; i < titles.count; i++) {
				NSString *title = titles[i];
				if (title.length == 0) {
					[controller.menu addItem:NSMenuItem.separatorItem];
					continue;
				}
				NSMenuItem *entry = [[NSMenuItem alloc] initWithTitle:title action:@selector(menuPicked:) keyEquivalent:@""];
				entry.target = controller;
				entry.tag = i;
				[controller.menu addItem:entry];
			}
		});
	}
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

void berthStatusItemRender(const BerthStatusCell *cells, int cellCount, int visible, int splitItems, int compact, const char *tooltip, const char *dragHint) {
	@autoreleasepool {
		NSMutableArray<BerthCellModel *> *models = [NSMutableArray arrayWithCapacity:MAX(0, cellCount)];
		CGFloat totalWidth = 6.0;
		for (int i = 0; i < cellCount; i++) {
			BerthCellModel *m = [[BerthCellModel alloc] init];
			m.cellID = cells[i].id ? [NSString stringWithUTF8String:cells[i].id] : @"";
			m.topText = cells[i].top ? [NSString stringWithUTF8String:cells[i].top] : @"";
			m.bottomText = cells[i].bottom ? [NSString stringWithUTF8String:cells[i].bottom] : @"";
			m.kind = cells[i].kind;
			m.colorLevel = cells[i].colorLevel;
			m.dividerBefore = cells[i].dividerBefore != 0;
			m.width = cells[i].width;
			if (m.dividerBefore) totalWidth += 7.0;
			totalWidth += m.width;
			[models addObject:m];
		}
		NSString *tip = tooltip ? [NSString stringWithUTF8String:tooltip] : @"";
		NSString *hint = dragHint ? [NSString stringWithUTF8String:dragHint] : @"";
		NSString *fullTip = tip.length > 0
			? (hint.length > 0 ? [NSString stringWithFormat:@"%@\n%@", tip, hint] : tip)
			: @"Berth 设备监视";

		dispatch_async(dispatch_get_main_queue(), ^{
			if (!controller) return;
			BOOL shouldShow = visible != 0 && models.count > 0;
			BOOL entering = shouldShow && !controller.wasVisible;
			controller.wasVisible = shouldShow;

			if (!shouldShow) {
				if (controller.mainItem.visible) controller.mainItem.visible = NO;
				for (NSStatusItem *si in controller.splitItemsMap.allValues) {
					if (si.visible) si.visible = NO;
				}
				return;
			}

			if (splitItems == 0) {
				for (NSStatusItem *si in controller.splitItemsMap.allValues) {
					if (si.visible) si.visible = NO;
				}
				if (entering && !NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
					controller.mainView.alphaValue = 0.0;
				}
				if (!controller.mainItem.visible) controller.mainItem.visible = YES;
				if (fabs(controller.mainItem.length - totalWidth) > 0.5) {
					controller.mainItem.length = totalWidth;
				}
				[controller.mainView applyCells:models compact:(compact != 0)];
				controller.mainItem.button.toolTip = fullTip;
				[controller.mainItem.button setAccessibilityValue:tip];
				if (entering && !NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
					[NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
						ctx.duration = 0.18;
						controller.mainView.animator.alphaValue = 1.0;
					} completionHandler:nil];
				} else {
					controller.mainView.alphaValue = 1.0;
				}
				return;
			}

			// Split items mode: one NSStatusItem per active cell so notch clipping affects only individual modules.
			if (controller.mainItem.visible) controller.mainItem.visible = NO;
			NSMutableSet<NSString *> *activeIDs = [NSMutableSet setWithCapacity:models.count];
			for (BerthCellModel *m in models) {
				[activeIDs addObject:m.cellID];
				NSStatusItem *si = controller.splitItemsMap[m.cellID];
				BerthStatusView *sv = nil;
				if (!si) {
					si = berthNewStatusItem([@"Berth.Metric." stringByAppendingString:m.cellID]);
					sv = [[BerthStatusView alloc] initWithFrame:si.button.bounds];
					configureButton(si.button, controller, sv);
					controller.splitItemsMap[m.cellID] = si;
				} else {
					for (NSView *sub in si.button.subviews) {
						if ([sub isKindOfClass:BerthStatusView.class]) {
							sv = (BerthStatusView *)sub;
							break;
						}
					}
				}
				BerthCellModel *single = [[BerthCellModel alloc] init];
				single.cellID = m.cellID;
				single.topText = m.topText;
				single.bottomText = m.bottomText;
				single.kind = m.kind;
				single.colorLevel = m.colorLevel;
				single.dividerBefore = NO;
				single.width = m.width;

				CGFloat itemW = m.width + 6.0;
				if (!si.visible) si.visible = YES;
				if (fabs(si.length - itemW) > 0.5) si.length = itemW;
				if (sv) {
					[sv applyCells:@[single] compact:(compact != 0)];
				}
				si.button.toolTip = fullTip;
			}
			for (NSString *existingKey in [controller.splitItemsMap.allKeys copy]) {
				if (![activeIDs containsObject:existingKey]) {
					NSStatusItem *si = controller.splitItemsMap[existingKey];
					if (si.visible) si.visible = NO;
				}
			}
		});
	}
}

void berthSetWindowFrameImmediate(void *nsWindowPtr, double x, double y, double width, double height) {
	if (!nsWindowPtr || width <= 0 || height <= 0) return;
	NSWindow *win = (__bridge NSWindow *)nsWindowPtr;
	void (^apply)(void) = ^{
		NSScreen *primary = NSScreen.screens.firstObject;
		CGFloat primaryMaxY = primary ? NSMaxY(primary.frame) : 0;
		NSRect frame = NSMakeRect(x, primaryMaxY - (y + height), width, height);
		[win setFrame:frame display:YES animate:NO];
	};
	if ([NSThread isMainThread]) {
		apply();
	} else {
		dispatch_sync(dispatch_get_main_queue(), apply);
	}
}

void berthActivateAppRegular(void) {
	void (^apply)(void) = ^{
		if (NSApp.activationPolicy != NSApplicationActivationPolicyRegular) {
			[NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
		}
		[NSApp activateIgnoringOtherApps:YES];
	};
	if ([NSThread isMainThread]) {
		apply();
	} else {
		dispatch_async(dispatch_get_main_queue(), apply);
	}
}
