package desktop

import (
	"context"
	"hash/fnv"
	"math"
	"net/url"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"go.opentelemetry.io/otel/attribute"
)

type logWatchSpec struct {
	Key          string
	ProjectID    string
	Service      string
	ContainerRef string
	SinceStart   bool
	LastHash     uint64
}

type ToolWindowState struct {
	Pinned    bool `json:"pinned"`
	Maximised bool `json:"maximised"`
}

type toolWindow struct {
	window  *application.WebviewWindow
	key     string
	session string
	pinned  bool // Accessed on the UI thread.
	closing bool // Protected by regMu.
}

var (
	regMu                sync.Mutex
	toolWindows          = map[string]*toolWindow{}
	toolWindowsBySession = map[string]*toolWindow{}
	logWatches           = map[string]*logWatchSpec{}
	toolSessionSequence  atomic.Uint64
)

func (s *Service) toolGeometryPath() string {
	return filepath.Join(s.engine.DataDir, "state", "tool-windows.json")
}

func (s *Service) readToolGeometries() map[string]windowGeometry {
	out := map[string]windowGeometry{}
	_ = safety.ReadJSON(s.toolGeometryPath(), &out)
	return out
}

func (s *Service) saveToolGeometry(key string, g windowGeometry) {
	snap, _ := s.engine.Config.Snapshot()
	if snap != nil && !snap.Activity.RememberGeometry {
		return
	}
	all := s.readToolGeometries()
	all[key] = g
	_ = safety.WriteJSONAtomic(s.toolGeometryPath(), all)
}

// OpenToolWindow opens or reuses a deduplicated secondary window by key (activity, log, ssh, sftp, task-manager, host-wall, plugin).
func (s *Service) OpenToolWindow(key, urlPath, title string, width, height int, stealFocus bool) (err error) {
	key = strings.TrimSpace(key)
	if key == "" {
		key = "activity"
	}
	const flow = "打开独立窗口"
	ctx, span := s.engine.Telemetry.StartFlow(context.Background(), flow, attribute.String("window.key", key))
	defer func() { telemetry.EndSpan(span, err) }()
	location, parseErr := url.ParseRequestURI(urlPath)
	if parseErr != nil || location.IsAbs() || location.Host != "" || !strings.HasPrefix(location.Path, "/") || strings.HasPrefix(location.Path, "//") {
		return safety.NewInvalidError("独立窗口地址无效")
	}
	query, queryErr := url.ParseQuery(location.RawQuery)
	if queryErr != nil || query.Get("view") == "" || query.Get("view") == "main" {
		return safety.NewInvalidError("独立窗口缺少专用视图")
	}
	if key == "task-manager" && query.Get("view") != "task-manager" {
		return safety.NewInvalidError("迷你任务管理器窗口地址无效")
	}
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app == nil {
		return safety.NewInvalidError("桌面窗口尚未就绪")
	}
	var tool *toolWindow
	var reused bool
	application.InvokeSync(func() {
		tool, reused = s.showToolWindow(key, location, query, title, width, height, stealFocus)
	})
	if tool == nil {
		return safety.NewInvalidError("桌面窗口正在退出")
	}
	span.SetAttributes(attribute.String("window.session", tool.session), attribute.Int("window.id", int(tool.window.ID())), attribute.Bool("window.reused", reused))
	s.engine.Telemetry.Audit(ctx, flow, "shown", key, "ok", map[string]string{"session": tool.session, "reused": strconv.FormatBool(reused)})
	return nil
}

func clampToolWindowSize(width, height, workW, workH int) (int, int) {
	if width <= 0 {
		width = 561
	}
	if height <= 0 {
		height = 621
	}
	if workW > 0 {
		maxW := max(361, (workW*85)/100)
		if width > maxW {
			width = maxW
		}
	}
	if workH > 0 {
		maxH := max(281, (workH*85)/100)
		if height > maxH {
			height = maxH
		}
	}
	if width > 361 && width%2 == 0 {
		width--
	}
	if height > 281 && height%2 == 0 {
		height--
	}
	return width, height
}

func (s *Service) showToolWindow(key string, location *url.URL, query url.Values, title string, width, height int, stealFocus bool) (*toolWindow, bool) {
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app == nil || s.IsQuitting() {
		return nil, false
	}
	snap, _ := s.engine.Config.Snapshot()
	pinTop := snap == nil || snap.Activity.PinToolWindows

	regMu.Lock()
	existing := toolWindows[key]
	if existing != nil && existing.closing {
		existing = nil
	}
	regMu.Unlock()
	if existing != nil {
		switch query.Get("view") {
		case "project":
			if strings.TrimSpace(query.Get("tab")) != "" {
				s.emitAlways("project-window:navigate", map[string]string{
					"project_id": query.Get("id"),
					"tab":        query.Get("tab"),
				})
			}
		case "host":
			if strings.TrimSpace(query.Get("tab")) != "" {
				s.emitAlways("host-window:navigate", map[string]string{
					"host_id": query.Get("id"),
					"tab":     query.Get("tab"),
				})
			}
		case "space":
			if strings.TrimSpace(query.Get("tab")) != "" {
				s.emitAlways("space-window:navigate", map[string]string{
					"tab": query.Get("tab"),
				})
			}
		}
		if stealFocus {
			existing.window.Show()
			existing.window.Focus()
		} else {
			showActivityWithoutFocus(existing.window)
		}
		return existing, true
	}

	var saved windowGeometry
	hasSaved := false
	isUpdater := key == "updater"
	if !isUpdater && (snap == nil || snap.Activity.RememberGeometry) {
		saved, hasSaved = s.readToolGeometries()[key]
	}
	screen := app.Screen.GetPrimary()
	if hasSaved && saved.Width >= 321 && saved.Height >= 241 {
		width, height = saved.Width, saved.Height
	} else if screen != nil {
		width, height = clampToolWindowSize(width, height, screen.WorkArea.Width, screen.WorkArea.Height)
	} else {
		width, height = clampToolWindowSize(width, height, 0, 0)
	}

	minW, minH := 361, 281
	if isUpdater {
		minW, minH = 349, 161
	}

	session := strconv.FormatUint(toolSessionSequence.Add(1), 10)
	query.Set("toolSession", session)
	location.RawQuery = query.Encode()
	opts := application.WebviewWindowOptions{
		Name:               "tool-" + key,
		Title:              title,
		URL:                location.String(),
		Width:              width,
		Height:             height,
		MinWidth:           minW,
		MinHeight:          minH,
		Hidden:             true,
		Frameless:          runtime.GOOS != "darwin",
		AlwaysOnTop:        pinTop,
		BackgroundColour:   s.WindowBackgroundColour(),
		UseApplicationMenu: false,
	}
	if runtime.GOOS == "darwin" {
		opts.Mac.TitleBar = application.MacTitleBarHiddenInset
	} else if runtime.GOOS == "windows" {
		opts.Windows.NonClientRegionSupport = true
	}
	prepareActivityWindow(&opts, pinTop)
	win := app.Window.NewWithOptions(opts)
	attachFramelessResizeSync(win)
	s.attachWindowDWM(win)
	tool := &toolWindow{window: win, key: key, session: session, pinned: pinTop}
	if hasSaved && (saved.X != 0 || saved.Y != 0) {
		win.SetPosition(saved.X, saved.Y)
	} else if isUpdater && screen != nil {
		work := screen.WorkArea
		win.SetPosition(work.X+max(0, (work.Width-width)/2), work.Y+max(0, (work.Height-height)/2))
	}
	win.RegisterHook(events.Common.WindowClosing, func(*application.WindowEvent) {
		s.onToolWindowClosing(tool)
	})
	stateChanged := func(*application.WindowEvent) {
		application.InvokeSync(func() {
			if currentToolWindow(session) == tool {
				s.emitToolWindowState(tool)
			}
		})
	}
	win.OnWindowEvent(events.Common.WindowMaximise, stateChanged)
	win.OnWindowEvent(events.Common.WindowUnMaximise, stateChanged)
	win.OnWindowEvent(events.Common.WindowRestore, stateChanged)
	regMu.Lock()
	toolWindows[key] = tool
	toolWindowsBySession[session] = tool
	regMu.Unlock()

	if stealFocus {
		win.Show()
		win.Focus()
	} else {
		showActivityWithoutFocus(win)
	}
	return tool, false
}

func (s *Service) onToolWindowClosing(tool *toolWindow) {
	const flow = "关闭独立窗口"
	ctx, span := s.engine.Telemetry.StartFlow(context.Background(), flow, attribute.String("window.key", tool.key), attribute.String("window.session", tool.session), attribute.Int("window.id", int(tool.window.ID())))
	defer telemetry.EndSpan(span, nil)
	source := application.InvokeSyncWithResult(func() string {
		regMu.Lock()
		if toolWindowsBySession[tool.session] != tool {
			regMu.Unlock()
			return ""
		}
		source := "system"
		if tool.closing {
			source = "control"
		}
		delete(toolWindowsBySession, tool.session)
		if toolWindows[tool.key] == tool {
			delete(toolWindows, tool.key)
		}
		owner := "tool/" + tool.session
		for watchKey := range logWatches {
			if strings.HasPrefix(watchKey, owner+"/") {
				delete(logWatches, watchKey)
			}
		}
		regMu.Unlock()
		s.SetTaskManagerVisible(owner, false)
		x, y := tool.window.Position()
		w, h := tool.window.Size()
		if w > 0 && h > 0 && tool.key != "updater" {
			s.saveToolGeometry(tool.key, windowGeometry{X: x, Y: y, Width: w, Height: h})
		}
		return source
	})
	if source != "" {
		span.SetAttributes(attribute.String("window.source", source))
		s.engine.Telemetry.Audit(ctx, flow, "unregistered", tool.key, "ok", map[string]string{"session": tool.session, "source": source})
	}
}

// currentToolWindow must be called on the UI thread before native window operations.
func currentToolWindow(session string) *toolWindow {
	regMu.Lock()
	defer regMu.Unlock()
	tool := toolWindowsBySession[session]
	if tool == nil || tool.closing {
		return nil
	}
	return tool
}

func (w *toolWindow) state() ToolWindowState {
	return ToolWindowState{Pinned: w.pinned, Maximised: w.window.IsMaximised()}
}

func (s *Service) emitToolWindowState(tool *toolWindow) {
	s.emitAlways("tool-window:changed", struct {
		Session string `json:"session"`
		ToolWindowState
	}{tool.session, tool.state()})
}

func (s *Service) syncToolWindowPinDefault(enabled bool) {
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app == nil {
		return
	}
	application.InvokeSync(func() {
		if s.GetActivityPolicy().PinToolWindows != enabled {
			return
		}
		regMu.Lock()
		sessions := make([]string, 0, len(toolWindowsBySession))
		for session := range toolWindowsBySession {
			sessions = append(sessions, session)
		}
		regMu.Unlock()
		for _, session := range sessions {
			if tool := currentToolWindow(session); tool != nil && tool.pinned != enabled {
				tool.window.SetAlwaysOnTop(enabled)
				tool.pinned = enabled
				s.emitToolWindowState(tool)
			}
		}
	})
}

func (s *Service) GetToolWindowState(session string) (ToolWindowState, error) {
	return application.InvokeSyncWithResultAndError(func() (ToolWindowState, error) {
		if tool := currentToolWindow(session); tool != nil {
			return tool.state(), nil
		}
		return ToolWindowState{}, safety.NewInvalidError("独立窗口已关闭")
	})
}

func (s *Service) SetToolWindowPinned(session string, enabled bool) (_ bool, err error) {
	const flow = "设置独立窗口置顶"
	ctx, span := s.engine.Telemetry.StartFlow(context.Background(), flow, attribute.String("window.session", session), attribute.Bool("window.pinned", enabled))
	defer func() { telemetry.EndSpan(span, err) }()
	return application.InvokeSyncWithResultAndError(func() (bool, error) {
		tool := currentToolWindow(session)
		if tool == nil {
			return false, safety.NewInvalidError("独立窗口已关闭")
		}
		span.SetAttributes(attribute.String("window.key", tool.key), attribute.Int("window.id", int(tool.window.ID())))
		tool.window.SetAlwaysOnTop(enabled)
		tool.pinned = enabled
		s.emitToolWindowState(tool)
		s.engine.Telemetry.Audit(ctx, flow, "applied", tool.key, "ok", map[string]string{"session": session, "pinned": strconv.FormatBool(tool.pinned)})
		return tool.pinned, nil
	})
}

func (s *Service) CloseToolWindow(session string) (err error) {
	const flow = "请求关闭独立窗口"
	ctx, span := s.engine.Telemetry.StartFlow(context.Background(), flow, attribute.String("window.session", session))
	defer func() { telemetry.EndSpan(span, err) }()
	return application.InvokeSyncWithError(func() error {
		regMu.Lock()
		tool := toolWindowsBySession[session]
		if tool == nil || tool.closing {
			regMu.Unlock()
			return safety.NewInvalidError("独立窗口已关闭")
		}
		tool.closing = true
		regMu.Unlock()
		span.SetAttributes(attribute.String("window.key", tool.key), attribute.Int("window.id", int(tool.window.ID())))
		tool.window.Close()
		s.engine.Telemetry.Audit(ctx, flow, "requested", tool.key, "ok", map[string]string{"session": session})
		return nil
	})
}

func (s *Service) MinimiseToolWindow(session string) {
	application.InvokeSync(func() {
		if tool := currentToolWindow(session); tool != nil {
			tool.window.Minimise()
		}
	})
}

func (s *Service) ToggleToolWindowMaximise(session string) bool {
	return application.InvokeSyncWithResult(func() bool {
		if tool := currentToolWindow(session); tool != nil {
			tool.window.ToggleMaximise()
			return tool.window.IsMaximised()
		}
		return false
	})
}

// DockBackPayload carries the active context when docking a standalone tool window back into the main window's RightOpsDock.
type DockBackPayload struct {
	Workspace  string `json:"workspace"`
	EntityType string `json:"entity_type,omitempty"`
	EntityID   string `json:"entity_id,omitempty"`
	Tab        string `json:"tab,omitempty"`
	Title      string `json:"title,omitempty"`
}

// ConsumePendingDockBack returns and clears any pending dock-back handoff queued before the main window mounted.
func (s *Service) ConsumePendingDockBack() *DockBackPayload {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := s.pendingDockBack
	s.pendingDockBack = nil
	return out
}

// DockToolWindowToMain hands off a standalone window's context back into the main window's right operation pane and closes the standalone window.
func (s *Service) DockToolWindowToMain(session string, payload DockBackPayload) (err error) {
	const flow = "收回独立窗口至主窗"
	ctx, span := s.engine.Telemetry.StartFlow(
		context.Background(),
		flow,
		attribute.String("window.session", session),
		attribute.String("dock.workspace", payload.Workspace),
		attribute.String("dock.entity_type", payload.EntityType),
		attribute.String("dock.entity_id", payload.EntityID),
	)
	defer func() { telemetry.EndSpan(span, err) }()

	if strings.TrimSpace(payload.Workspace) == "" {
		payload.Workspace = "overview"
	}
	copied := payload
	s.mu.Lock()
	s.pendingDockBack = &copied
	s.mu.Unlock()

	s.ShowMainWindow()
	s.emitAlways("main-window:dock-back", payload)

	trimmedSession := strings.TrimSpace(session)
	if trimmedSession != "" {
		_ = application.InvokeSyncWithError(func() error {
			regMu.Lock()
			tool := toolWindowsBySession[trimmedSession]
			if tool == nil || tool.closing {
				regMu.Unlock()
				return nil
			}
			tool.closing = true
			regMu.Unlock()
			span.SetAttributes(attribute.String("window.key", tool.key), attribute.Int("window.id", int(tool.window.ID())))
			tool.window.Close()
			return nil
		})
	}
	s.engine.Telemetry.Audit(ctx, flow, "docked_back", payload.Workspace, "ok", map[string]string{
		"session":     trimmedSession,
		"entity_type": payload.EntityType,
		"entity_id":   payload.EntityID,
		"tab":         payload.Tab,
	})
	return nil
}

const (
	mainWindowMinWidth         = 699  // 57 (折叠侧栏) + 641 (主内容保护宽) + 1
	mainWindowRightPaneMinW    = 381  // 右侧操作面板最小可用宽
	mainWindowExpandedMinWidth = 1079 // 57 + 641 + 381
	mainWindowMinHeight        = 581
)

func attachFramelessResizeSync(win *application.WebviewWindow) {
	if win == nil {
		return
	}
	syncResizable := func(*application.WindowEvent) {
		win.SetResizable(true)
	}
	win.OnWindowEvent(events.Common.WindowRuntimeReady, syncResizable)
	if runtime.GOOS == "windows" {
		win.OnWindowEvent(events.Windows.WebViewNavigationCompleted, syncResizable)
	}
}

func resolveMainWindowMinWidth(rightPaneOpen bool, workWidth int) int {
	minW := mainWindowMinWidth
	if rightPaneOpen {
		minW = mainWindowExpandedMinWidth
	}
	if workWidth > 0 && minW > workWidth {
		minW = workWidth
		if minW > 1 && minW%2 == 0 {
			minW--
		}
	}
	return minW
}

type rightPaneAccordionPlan struct {
	Target  application.Rect
	Changed bool
	DeltaW  int
	ShiftX  int
}

func planRightPaneAccordionOpen(cur application.Rect, work application.Rect, paneWidth int) rightPaneAccordionPlan {
	desiredPane := paneWidth
	if desiredPane <= 0 {
		desiredPane = 521
	} else if desiredPane < mainWindowRightPaneMinW {
		desiredPane = mainWindowRightPaneMinW
	}

	desiredW := cur.Width + desiredPane
	if work.Width <= 0 {
		target := application.Rect{
			X:      cur.X,
			Y:      cur.Y,
			Width:  desiredW,
			Height: cur.Height,
		}
		return rightPaneAccordionPlan{
			Target:  target,
			Changed: target != cur,
			DeltaW:  desiredPane,
			ShiftX:  0,
		}
	}

	targetW := min(desiredW, work.Width)
	deltaW := targetW - cur.Width
	if deltaW <= 0 {
		return rightPaneAccordionPlan{
			Target:  cur,
			Changed: false,
			DeltaW:  0,
			ShiftX:  0,
		}
	}

	targetX := cur.X
	workRight := work.X + work.Width
	if cur.X+targetW > workRight {
		targetX = max(work.X, workRight-targetW)
	}
	shiftX := cur.X - targetX
	target := application.Rect{
		X:      targetX,
		Y:      cur.Y,
		Width:  targetW,
		Height: cur.Height,
	}
	return rightPaneAccordionPlan{
		Target:  target,
		Changed: target != cur,
		DeltaW:  deltaW,
		ShiftX:  shiftX,
	}
}

func planRightPaneAccordionClose(cur application.Rect, work application.Rect, anchor windowGeometry, deltaW int, shiftX int) (application.Rect, bool) {
	if deltaW <= 0 {
		return cur, false
	}

	workW := work.Width
	minBaseW := resolveMainWindowMinWidth(false, workW)

	diff := cur.Width - (anchor.Width + deltaW)
	if diff < 0 {
		diff = -diff
	}
	var targetW int
	if anchor.Width > 0 && diff <= 2 {
		targetW = max(minBaseW, anchor.Width)
	} else {
		targetW = max(minBaseW, cur.Width-deltaW)
	}
	if workW > 0 && targetW > workW {
		targetW = workW
	}

	targetX := cur.X + shiftX
	if workW > 0 {
		targetX = max(work.X, min(targetX, work.X+workW-targetW))
	}
	target := application.Rect{
		X:      targetX,
		Y:      cur.Y,
		Width:  targetW,
		Height: cur.Height,
	}
	return target, target != cur
}

func interpolateRect(from, to application.Rect, progress float64) application.Rect {
	if progress <= 0 {
		return from
	}
	if progress >= 1 {
		return to
	}
	inv := 1 - progress
	eased := 1 - inv*inv*inv
	lerp := func(a, b int) int {
		return a + int(math.Round(float64(b-a)*eased))
	}
	return application.Rect{
		X:      lerp(from.X, to.X),
		Y:      lerp(from.Y, to.Y),
		Width:  lerp(from.Width, to.Width),
		Height: lerp(from.Height, to.Height),
	}
}

func (s *Service) isRightPaneAnimating() bool {
	s.rightPaneMu.Lock()
	defer s.rightPaneMu.Unlock()
	return s.rightPaneAnimating
}

func (s *Service) isRightPaneSeqCurrent(seq uint64) bool {
	s.rightPaneMu.Lock()
	defer s.rightPaneMu.Unlock()
	return s.rightPaneAnimSeq == seq
}

func (s *Service) resetRightPaneAccordionState() {
	s.rightPaneMu.Lock()
	s.rightPaneAnimSeq++
	s.rightPaneAnimating = false
	s.rightPaneExpanded = false
	s.rightPaneAnchor = windowGeometry{}
	s.rightPaneDeltaW = 0
	s.rightPaneShiftX = 0
	s.rightPaneMu.Unlock()
}

func (s *Service) normalizeMainWindowGeometryForSave(x, y, width, height int) windowGeometry {
	s.rightPaneMu.Lock()
	expanded := s.rightPaneExpanded
	deltaW := s.rightPaneDeltaW
	shiftX := s.rightPaneShiftX
	s.rightPaneMu.Unlock()
	if !expanded || deltaW <= 0 {
		return windowGeometry{X: x, Y: y, Width: width, Height: height}
	}
	return windowGeometry{
		X:      x + shiftX,
		Y:      y,
		Width:  max(mainWindowMinWidth, width-deltaW),
		Height: height,
	}
}

// SyncMainWindowRightPane animates the main window outward like an accordion when opening the right pane
// and collapses it symmetrically back to the pre-open base geometry on close.
func (s *Service) SyncMainWindowRightPane(open bool, paneWidth int) (err error) {
	const flow = "同步右侧面板窗口伸缩"
	if s.engine != nil {
		_, span := s.engine.Telemetry.StartFlow(
			context.Background(),
			flow,
			attribute.Bool("pane.open", open),
			attribute.Int("pane.width", paneWidth),
		)
		defer func() { telemetry.EndSpan(span, err) }()
	}

	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	win := s.mainWindow()
	if app == nil || win == nil {
		return nil
	}

	s.rightPaneMu.Lock()
	s.rightPaneAnimSeq++
	seq := s.rightPaneAnimSeq
	s.rightPaneAnimating = true
	s.rightPaneMu.Unlock()

	defer func() {
		s.rightPaneMu.Lock()
		if s.rightPaneAnimSeq == seq {
			s.rightPaneAnimating = false
		}
		s.rightPaneMu.Unlock()
	}()

	var (
		skip      bool
		cur       application.Rect
		work      application.Rect
		workWidth int
	)
	application.InvokeSync(func() {
		if s.IsQuitting() {
			skip = true
			return
		}
		if !win.IsVisible() || win.IsMaximised() || win.IsMinimised() {
			if !open || win.IsMaximised() {
				win.SetMinSize(mainWindowMinWidth, mainWindowMinHeight)
			}
			s.rightPaneMu.Lock()
			s.rightPaneExpanded = false
			s.rightPaneAnchor = windowGeometry{}
			s.rightPaneDeltaW = 0
			s.rightPaneShiftX = 0
			s.rightPaneMu.Unlock()
			skip = true
			return
		}

		cur = win.Bounds()
		screen := application.ScreenNearestDipRect(application.Rect{
			X:      cur.X,
			Y:      cur.Y,
			Width:  max(1, cur.Width),
			Height: max(1, cur.Height),
		})
		if screen == nil {
			screen = app.Screen.GetPrimary()
		}
		if screen != nil {
			work = screen.WorkArea
			workWidth = work.Width
		}
	})
	if skip {
		return nil
	}

	const animSteps = 16
	const stepInterval = 10 * time.Millisecond

	if open {
		s.rightPaneMu.Lock()
		alreadyExpanded := s.rightPaneExpanded
		s.rightPaneMu.Unlock()
		if alreadyExpanded {
			application.InvokeSync(func() {
				if !s.IsQuitting() && !win.IsMaximised() {
					win.SetMinSize(resolveMainWindowMinWidth(true, workWidth), mainWindowMinHeight)
				}
			})
			return nil
		}

		plan := planRightPaneAccordionOpen(cur, work, paneWidth)
		s.rightPaneMu.Lock()
		if s.rightPaneAnimSeq != seq {
			s.rightPaneMu.Unlock()
			return nil
		}
		s.rightPaneExpanded = true
		s.rightPaneAnchor = windowGeometry{X: cur.X, Y: cur.Y, Width: cur.Width, Height: cur.Height}
		s.rightPaneDeltaW = plan.DeltaW
		s.rightPaneShiftX = plan.ShiftX
		s.rightPaneMu.Unlock()

		if plan.Changed {
			for step := 1; step <= animSteps; step++ {
				if !s.isRightPaneSeqCurrent(seq) || s.IsQuitting() {
					return nil
				}
				frame := interpolateRect(cur, plan.Target, float64(step)/float64(animSteps))
				application.InvokeSync(func() {
					if s.IsQuitting() || !s.isRightPaneSeqCurrent(seq) || win.IsMaximised() {
						return
					}
					win.SetBounds(frame)
				})
				if step < animSteps {
					time.Sleep(stepInterval)
				}
			}
		}

		application.InvokeSync(func() {
			if s.IsQuitting() || !s.isRightPaneSeqCurrent(seq) || win.IsMaximised() {
				return
			}
			win.SetMinSize(resolveMainWindowMinWidth(true, workWidth), mainWindowMinHeight)
		})
		return nil
	}

	s.rightPaneMu.Lock()
	anchor := s.rightPaneAnchor
	deltaW := s.rightPaneDeltaW
	shiftX := s.rightPaneShiftX
	s.rightPaneExpanded = false
	s.rightPaneAnchor = windowGeometry{}
	s.rightPaneDeltaW = 0
	s.rightPaneShiftX = 0
	s.rightPaneMu.Unlock()

	// Lower MinWidth before shrinking bounds so Win32 allows contracting below 1079px.
	application.InvokeSync(func() {
		if s.IsQuitting() || !s.isRightPaneSeqCurrent(seq) {
			return
		}
		win.SetMinSize(resolveMainWindowMinWidth(false, workWidth), mainWindowMinHeight)
	})

	target, changed := planRightPaneAccordionClose(cur, work, anchor, deltaW, shiftX)
	if changed {
		for step := 1; step <= animSteps; step++ {
			if !s.isRightPaneSeqCurrent(seq) || s.IsQuitting() {
				return nil
			}
			frame := interpolateRect(cur, target, float64(step)/float64(animSteps))
			application.InvokeSync(func() {
				if s.IsQuitting() || !s.isRightPaneSeqCurrent(seq) || win.IsMaximised() {
					return
				}
				win.SetBounds(frame)
			})
			if step < animSteps {
				time.Sleep(stepInterval)
			}
		}
	}

	return nil
}

// SubscribeServiceLog registers a daemon-pushed log tailer so ServiceLogInspector needs zero polling.
func (s *Service) SubscribeServiceLog(key, projectID, service, containerRef string, sinceStart bool) ([]string, error) {
	lines, err := s.fetchTargetLogs("", projectID, service, containerRef, sinceStart)
	if err != nil {
		return nil, err
	}
	regMu.Lock()
	if strings.HasPrefix(key, "tool/") {
		parts := strings.SplitN(key, "/", 3)
		tool := toolWindowsBySession[parts[1]]
		if len(parts) != 3 || tool == nil || tool.closing {
			regMu.Unlock()
			return lines, nil
		}
	}
	logWatches[key] = &logWatchSpec{
		Key:          key,
		ProjectID:    projectID,
		Service:      service,
		ContainerRef: containerRef,
		SinceStart:   sinceStart,
		LastHash:     hashStrings(lines),
	}
	regMu.Unlock()
	return lines, nil
}

func (s *Service) UnsubscribeServiceLog(key string) {
	regMu.Lock()
	delete(logWatches, key)
	regMu.Unlock()
}

func (s *Service) fetchTargetLogs(_ string, projectID, service, containerRef string, sinceStart bool) ([]string, error) {
	if strings.TrimSpace(containerRef) != "" {
		return s.GetDockerContainerLogs(containerRef, 600, sinceStart)
	}
	return s.engine.Supervisor.ServiceLogs(projectID, service, 600)
}

func hashStrings(lines []string) uint64 {
	h := fnv.New64a()
	for _, l := range lines {
		_, _ = h.Write([]byte(l))
		_, _ = h.Write([]byte{'\n'})
	}
	return h.Sum64()
}

func (s *Service) pushWatchedLogs() {
	regMu.Lock()
	type watchSnapshot struct {
		original *logWatchSpec
		spec     logWatchSpec
	}
	specs := make([]watchSnapshot, 0, len(logWatches))
	for _, sp := range logWatches {
		specs = append(specs, watchSnapshot{original: sp, spec: *sp})
	}
	regMu.Unlock()
	for _, snapshot := range specs {
		sp := snapshot.spec
		lines, err := s.fetchTargetLogs("", sp.ProjectID, sp.Service, sp.ContainerRef, sp.SinceStart)
		if err != nil {
			continue
		}
		sum := hashStrings(lines)
		if sum == sp.LastHash {
			continue
		}
		regMu.Lock()
		cur := logWatches[sp.Key]
		if cur != snapshot.original {
			regMu.Unlock()
			continue
		}
		cur.LastHash = sum
		regMu.Unlock()
		s.emitAlways("service-log:changed", map[string]any{
			"key":   sp.Key,
			"lines": lines,
		})
	}
}
