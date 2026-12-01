//go:build !windows

package desktop

import "github.com/wailsapp/wails/v3/pkg/application"

func systemPrefersDark() bool {
	return false
}

func applyWindowDWM(_ *application.WebviewWindow, _ bool) bool {
	return false
}

func (s *Service) attachWindowDWM(_ *application.WebviewWindow) {}
