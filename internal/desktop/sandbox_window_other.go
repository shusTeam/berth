//go:build berth_sandbox && !windows

package desktop

import (
	"context"

	"berth/internal/safety"

	"github.com/wailsapp/wails/v3/pkg/application"
	"go.opentelemetry.io/otel/attribute"
)

// ShowMainWindowWithoutFocus prepares and shows the main window cleanly inside non-Windows sandbox builds.
func (s *Service) ShowMainWindowWithoutFocus(navTarget string) error {
	if s == nil || s.IsQuitting() || !s.isMainAppReady() {
		return safety.NewBlockedError("window_not_ready", "沙箱主窗口尚未就绪")
	}
	win := s.mainWindow()
	if win == nil {
		return safety.NewBlockedError("window_not_ready", "沙箱主窗口尚未就绪")
	}
	_, span := s.startFlow(context.Background(), "打开界面", attribute.Bool("window.no_focus", true))
	var showErr error
	application.InvokeSync(func() {
		if win.NativeWindow() == nil {
			showErr = safety.NewBlockedError("window_not_ready", "沙箱主窗口尚未就绪")
			return
		}
		win.Show()
		if !win.IsVisible() {
			showErr = safety.NewBlockedError("window_not_ready", "沙箱主窗口显示尚未生效")
			return
		}
	})
	if span != nil {
		span.End()
	}
	if showErr != nil {
		return showErr
	}

	s.mu.Lock()
	if navTarget != "" {
		s.pendingNav = navTarget
	}
	s.mu.Unlock()
	s.HidePopover()
	clearPopover := false
	s.setWindowVisibility("main", true, &clearPopover)
	if navTarget != "" {
		s.emitAlways("nav:requested", navTarget)
	}
	return nil
}

// ResizeMainWindowWithoutFocus resizes the main sandbox window in non-Windows builds.
func (s *Service) ResizeMainWindowWithoutFocus(width, height int, pos *[2]int) error {
	if s == nil || s.IsQuitting() || !s.isMainAppReady() {
		return safety.NewBlockedError("window_not_ready", "沙箱主窗口尚未就绪")
	}
	if width <= 0 || height <= 0 {
		return safety.NewInvalidError("窗口尺寸参数无效")
	}
	win := s.mainWindow()
	if win == nil {
		return safety.NewBlockedError("window_not_ready", "沙箱主窗口尚未就绪")
	}
	var resizeErr error
	application.InvokeSync(func() {
		if win.NativeWindow() == nil {
			resizeErr = safety.NewBlockedError("window_not_ready", "沙箱主窗口尚未就绪")
			return
		}
		if pos != nil {
			// 沙箱泳道要把窗口贴到屏幕边缘测锚点平移：位置与尺寸一次设定。
			s.resetShellAccordionState()
			win.SetBounds(application.Rect{X: pos[0], Y: pos[1], Width: width, Height: height})
			return
		}
		win.SetSize(width, height)
	})
	return resizeErr
}
