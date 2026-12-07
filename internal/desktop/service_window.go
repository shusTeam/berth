package desktop

import (
	"context"

	"berth/internal/telemetry"

	"github.com/wailsapp/wails/v3/pkg/application"
	"go.opentelemetry.io/otel/attribute"
)

func (s *Service) IsQuitting() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.quitting
}

func (s *Service) MarkQuitting() {
	s.mu.Lock()
	s.quitting = true
	s.mu.Unlock()
}

func (s *Service) Shutdown() {
	s.MarkQuitting()
	s.stopUpdaterLoop()
	s.cancelMainUnload()
	s.wakePushLoop()
	s.closeMonitorStrips()
}

func (s *Service) RequestQuit() {
	s.MarkQuitting()
	s.cancelMainUnload()
	s.wakePushLoop()
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app != nil {
		app.Quit()
	}
}

func (s *Service) MarkApplicationStarted() {
	s.mu.Lock()
	s.appStarted = true
	s.mu.Unlock()
}

func (s *Service) isMainAppReady() bool {
	s.mu.RLock()
	ready := s.app != nil && s.appStarted && !s.quitting
	s.mu.RUnlock()
	return ready
}

func (s *Service) ShowMainWindow() {
	s.ShowMainWindowTarget("")
}

func (s *Service) ShowMainWindowTarget(navTarget string) {
	s.cancelMainUnload()
	s.mu.Lock()
	if navTarget != "" {
		s.pendingNav = navTarget
	}
	s.mu.Unlock()
	defer func() {
		if navTarget != "" {
			s.emitAlways("nav:requested", navTarget)
		}
	}()
	win := s.mainWindow()

	s.HidePopover()
	clearPopover := false
	s.setWindowVisibility("main", true, &clearPopover)

	if win == nil {
		return
	}
	_, span := s.engine.Telemetry.StartFlow(context.Background(), "打开界面")
	activateAppForWindow()
	win.Show()
	if !win.IsVisible() {
		win.Show()
	}
	win.Focus()
	span.End()
	// 隐藏期间前端的壳层同步只会拿到窗内布局（applied=false），重新显示后由前端补排空。
	s.emitAlways("main-window:shown", nil)
}

func (s *Service) WindowMinimise() {
	s.mu.RLock()
	win := s.window
	s.mu.RUnlock()
	if win != nil {
		win.Minimise()
	}
	s.setWindowVisibility("main", false, nil)
}

func (s *Service) WindowToggleMaximise() bool {
	s.mu.RLock()
	win := s.window
	s.mu.RUnlock()
	if win == nil {
		return false
	}
	win.ToggleMaximise()
	return win.IsMaximised()
}

func (s *Service) WindowIsMaximised() bool {
	s.mu.RLock()
	win := s.window
	s.mu.RUnlock()
	if win == nil {
		return false
	}
	return win.IsMaximised()
}

func (s *Service) CloseMainWindow() {
	s.closeMainWindow("control")
}

func (s *Service) closeMainWindow(source string) {
	const flow = "关闭主窗口"
	policy := s.GetActivityPolicy().CloseBehavior
	ctx, span := s.engine.Telemetry.StartFlow(context.Background(), flow, attribute.String("window.source", source), attribute.String("window.close_behavior", policy))
	defer telemetry.EndSpan(span, nil)
	s.engine.Telemetry.Audit(ctx, flow, "requested", "main", "ok", map[string]string{"source": source, "close_behavior": policy})
	if policy == "quit" {
		s.RequestQuit()
		return
	}
	s.mu.RLock()
	win := s.window
	s.mu.RUnlock()
	if win != nil {
		// 动画途中隐藏：先把外框落到已确认的目标，再保存几何，托盘重开不会停在中间帧。
		s.settleShellAnimation(win)
		application.InvokeSync(func() {
			s.saveMainWindowGeometry(win)
		})
		s.resetShellAccordionState()
		win.Hide()
	}
	s.setWindowVisibility("main", false, nil)
	s.scheduleMainUnload()
}
