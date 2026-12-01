package desktop

import "github.com/wailsapp/wails/v3/pkg/application"

func prepareActivityWindow(opts *application.WebviewWindowOptions, _ bool) {
	opts.Mac.WindowClass = application.MacWindowClassPanel
	opts.Mac.PanelPreferences.NonActivating = true
}

func showActivityWithoutFocus(win *application.WebviewWindow) { win.Show() }
