//go:build darwin && cgo

package appicon

/*
#cgo CFLAGS: -x objective-c -fno-objc-arc
#cgo LDFLAGS: -framework AppKit -framework Foundation
#import <AppKit/AppKit.h>
#include <stdlib.h>
#include <string.h>

// berthIconPNG 用 NSWorkspace iconForFile 取 Finder 同款图标，绘制到 size x size 的 RGBA 位图后编码 PNG。
// 成功返回 1，*out 由调用方 free。
static int berthIconPNG(const char *path, int size, void **out, int *outLen) {
	@autoreleasepool {
		NSString *p = [NSString stringWithUTF8String:path];
		if (p == nil) return 0;
		NSImage *icon = [[NSWorkspace sharedWorkspace] iconForFile:p];
		if (icon == nil) return 0;
		NSBitmapImageRep *rep = [[NSBitmapImageRep alloc]
			initWithBitmapDataPlanes:NULL pixelsWide:size pixelsHigh:size
			bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
			colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
		if (rep == nil) return 0;
		[rep setSize:NSMakeSize(size, size)];
		NSGraphicsContext *ctx = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
		if (ctx == nil) { [rep release]; return 0; }
		[NSGraphicsContext saveGraphicsState];
		[NSGraphicsContext setCurrentContext:ctx];
		[ctx setImageInterpolation:NSImageInterpolationHigh];
		[icon drawInRect:NSMakeRect(0, 0, size, size) fromRect:NSZeroRect
			operation:NSCompositingOperationCopy fraction:1.0];
		[ctx flushGraphics];
		[NSGraphicsContext restoreGraphicsState];
		NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
		int ok = 0;
		if (png != nil && png.length > 0) {
			*out = malloc(png.length);
			if (*out != NULL) {
				memcpy(*out, png.bytes, png.length);
				*outLen = (int)png.length;
				ok = 1;
			}
		}
		[rep release];
		return ok;
	}
}
*/
import "C"

import (
	"context"
	"unsafe"
)

// darwinSlots 限制同时进行的 AppKit 提取数：每次 cgo 调用独占一个 OS 线程，
// 网络卷上的 iconForFile 可能长时间阻塞，用信号量防止线程无限增长。
var darwinSlots = make(chan struct{}, 4)

type darwinResult struct {
	png []byte
	err error
}

func platformExtract(ctx context.Context, path string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	select {
	case darwinSlots <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	done := make(chan darwinResult, 1)
	go func() {
		defer func() { <-darwinSlots }()
		png, err := nsWorkspaceIconPNG(path)
		done <- darwinResult{png: png, err: err}
	}()
	select {
	case res := <-done:
		return res.png, res.err
	case <-ctx.Done():
		// cgo 调用无法中断：放弃等待，槽位在调用真正结束后才归还。
		return nil, ctx.Err()
	}
}

func nsWorkspaceIconPNG(path string) ([]byte, error) {
	cpath := C.CString(path)
	defer C.free(unsafe.Pointer(cpath))
	var out unsafe.Pointer
	var n C.int
	if C.berthIconPNG(cpath, C.int(IconSize), &out, &n) == 0 || out == nil {
		return nil, ErrUnsupported
	}
	defer C.free(out)
	return C.GoBytes(out, n), nil
}
