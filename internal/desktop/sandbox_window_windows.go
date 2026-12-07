//go:build berth_sandbox && windows

package desktop

import (
	"context"
	"fmt"

	"berth/internal/safety"

	"github.com/wailsapp/wails/v3/pkg/application"
	"go.opentelemetry.io/otel/attribute"
	"golang.org/x/sys/windows"
)

var (
	sandboxShowWindowProc  = activityUser32.NewProc("ShowWindow")
	sandboxIsWindowVisible = activityUser32.NewProc("IsWindowVisible")
)

// ShowMainWindowWithoutFocus prepares geometry and reveals the main window in sandbox mode without stealing foreground focus.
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
		handle := win.NativeWindow()
		if handle == nil {
			showErr = safety.NewBlockedError("window_not_ready", "沙箱主窗口尚未就绪")
			return
		}
		const (
			wsExNoActivate   = 0x08000000
			gwlExStyle       = -20
			swShowNoActivate = 4
		)
		index := int32(gwlExStyle)
		hwnd := uintptr(handle)
		style, _, _ := activityGetStyle.Call(hwnd, uintptr(index))
		prev, _, setErr := activitySetStyle.Call(hwnd, uintptr(index), style|wsExNoActivate)
		if prev == 0 && setErr != windows.ERROR_SUCCESS {
			updated, _, _ := activityGetStyle.Call(hwnd, uintptr(index))
			if updated&wsExNoActivate == 0 {
				showErr = fmt.Errorf("设置无激活窗口样式失败: %v", setErr)
				return
			}
		}
		defer func() {
			_, _, _ = activitySetStyle.Call(hwnd, uintptr(index), style)
		}()

		win.Show()
		_, _, _ = sandboxShowWindowProc.Call(hwnd, swShowNoActivate)
		vis, _, _ := sandboxIsWindowVisible.Call(hwnd)
		if vis == 0 {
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

// ResizeMainWindowWithoutFocus resizes the main sandbox window to (width, height) DIPs without stealing focus.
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
		handle := win.NativeWindow()
		if handle == nil {
			resizeErr = safety.NewBlockedError("window_not_ready", "沙箱主窗口尚未就绪")
			return
		}
		const (
			wsExNoActivate = 0x08000000
			gwlExStyle     = -20
		)
		index := int32(gwlExStyle)
		hwnd := uintptr(handle)
		style, _, _ := activityGetStyle.Call(hwnd, uintptr(index))
		_, _, _ = activitySetStyle.Call(hwnd, uintptr(index), style|wsExNoActivate)
		defer func() {
			_, _, _ = activitySetStyle.Call(hwnd, uintptr(index), style)
		}()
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
