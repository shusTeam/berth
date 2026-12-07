//go:build !windows && !darwin

package desktop

import "github.com/wailsapp/wails/v3/pkg/application"

func systemPrefersDark() bool {
	return false
}

func ApplyWindowAppearance(_ *application.WebviewWindow, _ bool, _ string) bool {
	return false
}
