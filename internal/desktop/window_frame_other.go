//go:build !darwin

package desktop

import "github.com/wailsapp/wails/v3/pkg/application"

func setWindowFrameImmediate(win *application.WebviewWindow, x, y, width, height int) {
	if win == nil {
		return
	}
	win.SetBounds(application.Rect{X: x, Y: y, Width: width, Height: height})
}

func activateAppForWindow() {}
