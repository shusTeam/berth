//go:build darwin && cgo

package desktop

/*
#cgo CFLAGS: -x objective-c -fno-objc-arc
#cgo LDFLAGS: -framework AppKit -framework WebKit
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#include <stdbool.h>

@interface BerthWindowEffectView : NSVisualEffectView
@property BOOL previousWebViewBackground;
@end

@implementation BerthWindowEffectView
@end

@protocol BerthWebViewHost
@property(readonly) WKWebView *webView;
@end

// WebKit provides no public setter for drawsBackground. Keep the opaque
// fallback if the selectors are unavailable on this WebKit version.
@interface WKWebView (BerthBackground)
- (BOOL)_drawsBackground;
- (void)_setDrawsBackground:(BOOL)drawsBackground;
@end

static bool berthSetWebViewBackground(WKWebView *webView, BOOL value, BOOL *previous) {
	if (![webView respondsToSelector:@selector(_setDrawsBackground:)] ||
		![webView respondsToSelector:@selector(_drawsBackground)]) {
		return false;
	}
	@try {
		if (previous != NULL) {
			*previous = [webView _drawsBackground];
		}
		[webView _setDrawsBackground:value];
		return true;
	} @catch (NSException *exception) {
		return false;
	}
}

static bool berthApplyWindowAppearance(void *handle, bool dark, bool solid, int r, int g, int b) {
	@autoreleasepool {
		NSWindow<BerthWebViewHost> *window = (NSWindow<BerthWebViewHost> *)handle;
		NSView *content = window.contentView;
		if (content == nil || ![window respondsToSelector:@selector(webView)]) {
			return false;
		}
		WKWebView *webView = window.webView;
		if (webView.superview != content) {
			return false;
		}

		BerthWindowEffectView *effect = nil;
		for (NSView *child in content.subviews) {
			if ([child isKindOfClass:[BerthWindowEffectView class]]) {
				effect = (BerthWindowEffectView *)child;
				break;
			}
		}
		window.appearance = [NSAppearance appearanceNamed:dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua];

		if (solid) {
			if (effect != nil) {
				berthSetWebViewBackground(webView, effect.previousWebViewBackground, NULL);
				[effect removeFromSuperview];
			}
			window.backgroundColor = [NSColor colorWithSRGBRed:r/255.0 green:g/255.0 blue:b/255.0 alpha:1.0];
			window.opaque = YES;
			return true;
		}
		if (effect == nil) {
			BOOL previous;
			if (!berthSetWebViewBackground(webView, NO, &previous)) {
				return false;
			}
			effect = [[BerthWindowEffectView alloc] initWithFrame:content.bounds];
			effect.previousWebViewBackground = previous;
			effect.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
			effect.material = NSVisualEffectMaterialWindowBackground;
			effect.blendingMode = NSVisualEffectBlendingModeBehindWindow;
			effect.state = NSVisualEffectStateFollowsWindowActiveState;
			[content addSubview:effect positioned:NSWindowBelow relativeTo:webView];
			[effect release];
		}
		window.opaque = NO;
		window.backgroundColor = NSColor.clearColor;
		return true;
	}
}
*/
import "C"

import "github.com/wailsapp/wails/v3/pkg/application"

func systemPrefersDark() bool { return false }

// ApplyWindowAppearance updates the live AppKit window on the main thread.
func ApplyWindowAppearance(win *application.WebviewWindow, dark bool, renderTier string) bool {
	if win == nil || win.NativeWindow() == nil {
		return false
	}
	return application.InvokeSyncWithResult(func() bool {
		handle := win.NativeWindow()
		if handle == nil {
			return false
		}
		bg := windowBackgroundForTheme(dark)
		return bool(C.berthApplyWindowAppearance(handle, C.bool(dark), C.bool(renderTier == "low"),
			C.int(bg.Red), C.int(bg.Green), C.int(bg.Blue)))
	})
}
