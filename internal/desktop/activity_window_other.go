//go:build !windows && !darwin

package desktop

import "github.com/wailsapp/wails/v3/pkg/application"

func prepareActivityWindow(_ *application.WebviewWindowOptions, _ bool) {}
func showActivityWithoutFocus(_ *application.WebviewWindow)             {}
