//go:build darwin

package desktop

/*
#include "statusitem_darwin.h"
*/
import "C"

import "github.com/wailsapp/wails/v3/pkg/application"

func setWindowFrameImmediate(win *application.WebviewWindow, x, y, width, height int) {
	if win == nil {
		return
	}
	ptr := win.NativeWindow()
	if ptr == nil {
		win.SetBounds(application.Rect{X: x, Y: y, Width: width, Height: height})
		return
	}
	C.berthSetWindowFrameImmediate(ptr, C.double(x), C.double(y), C.double(width), C.double(height))
}

func activateAppForWindow() {
	C.berthActivateAppRegular()
}
