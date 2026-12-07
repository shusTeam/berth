package desktop

import (
	"context"
	"time"

	"berth/internal/telemetry"

	"github.com/wailsapp/wails/v3/pkg/application"
	"go.opentelemetry.io/otel/attribute"
)

// 壳层手风琴（ADR 0051）：主内容区在屏幕上的矩形是锚点。
// 左侧栏只有 175 / 57 两档，右侧面板最小 381，主内容区最小 641。
// 任一侧展开都让窗口向外长；工作区一侧不够时只平移最小距离；
// 工作区整宽都放不下时才压缩：主区让到 641 → 右栏压到 381 → 侧栏收为窄轨。
const (
	shellRailExpandedW  = 175
	shellRailCollapsedW = 57
	shellMainProtectW   = 641
	shellPaneMinW       = mainWindowRightPaneMinW

	shellAnimSteps    = 16
	shellAnimInterval = 10 * time.Millisecond
)

// ShellSyncRequest 由前端在侧栏或右栏宽度变化时发送。
// Cur* 是发送时界面实际渲染的两侧宽度，用来从窗口外框反推主区锚点。
type ShellSyncRequest struct {
	RailW    int  `json:"rail_w"`
	PaneW    int  `json:"pane_w"`
	CurRailW int  `json:"cur_rail_w"`
	CurPaneW int  `json:"cur_pane_w"`
	Drag     bool `json:"drag"`
}

// ShellLayout 是落定后的三段宽度；Resized 表示原生窗口外框是否被改动。
// Applied 表示普通窗口的外框确实落到了这份布局：最大化、全屏、隐藏或被后续同步取消时为 false，
// 前端只在 Applied 时把它记为「已同步」，否则保留旧记录，等还原或重新显示后补同步。
type ShellLayout struct {
	RailW   int  `json:"rail_w"`
	PaneW   int  `json:"pane_w"`
	MainW   int  `json:"main_w"`
	Resized bool `json:"resized"`
	Applied bool `json:"applied"`
}

type shellAnchor struct {
	MainX int
	MainW int
}

func normalizeShellRail(w int) int {
	if w > shellRailCollapsedW {
		return shellRailExpandedW
	}
	return shellRailCollapsedW
}

func normalizeShellPane(w int) int {
	if w <= 0 {
		return 0
	}
	if w < shellPaneMinW {
		return shellPaneMinW
	}
	if w%2 == 0 {
		return w - 1
	}
	return w
}

// resolveShellSides 在总宽 total 内按保护顺序分配三段宽度。
// 与前端 app/shell/shellLayout.ts 的 resolveShellSides 逐条对应，
// 两端共用 testdata/shell_sides_cases.json 断言零漂移。
func resolveShellSides(total, railW, paneW int) ShellLayout {
	rail := normalizeShellRail(railW)
	pane := normalizeShellPane(paneW)
	if total <= 0 {
		return ShellLayout{RailW: rail, PaneW: pane}
	}
	if rail+shellMainProtectW+pane > total {
		if pane > 0 {
			pane = normalizeShellPane(max(shellPaneMinW, total-rail-shellMainProtectW))
		}
		if rail+shellMainProtectW+pane > total {
			rail = shellRailCollapsedW
		}
	}
	return ShellLayout{RailW: rail, PaneW: pane, MainW: max(0, total-rail-pane)}
}

// planShellAccordion 以主区锚点 home 计算目标窗口外框。
// drag=true 用于拖拽右栏分隔条：窗口左缘固定，只向右长，右侧到工作区边缘后压缩主区。
func planShellAccordion(cur, work application.Rect, home shellAnchor, railW, paneW int, drag bool) (application.Rect, ShellLayout) {
	rail := normalizeShellRail(railW)
	pane := normalizeShellPane(paneW)
	mainW := max(shellMainProtectW, home.MainW)
	needW := rail + mainW + pane
	target := application.Rect{X: home.MainX - rail, Y: cur.Y, Width: needW, Height: cur.Height}
	if drag {
		target.X = cur.X
	}
	if work.Width <= 0 {
		return target, ShellLayout{RailW: rail, PaneW: pane, MainW: mainW}
	}
	workRight := work.X + work.Width
	if drag {
		avail := workRight - cur.X
		if needW > avail {
			layout := resolveShellSides(avail, rail, pane)
			target.Width = layout.RailW + layout.MainW + layout.PaneW
			return target, layout
		}
		return target, ShellLayout{RailW: rail, PaneW: pane, MainW: mainW}
	}
	if needW > work.Width {
		layout := resolveShellSides(work.Width, rail, pane)
		return application.Rect{X: work.X, Y: cur.Y, Width: work.Width, Height: cur.Height}, layout
	}
	target.X = max(work.X, min(target.X, workRight-needW))
	return target, ShellLayout{RailW: rail, PaneW: pane, MainW: mainW}
}

func (s *Service) isShellAnimating() bool {
	s.shellMu.Lock()
	defer s.shellMu.Unlock()
	return s.shellAnimating
}

func (s *Service) isShellSeqCurrent(seq uint64) bool {
	s.shellMu.Lock()
	defer s.shellMu.Unlock()
	return s.shellSeq == seq
}

// isShellSeqLanded 判断序号 seq 的同步目标是否已落到原生外框。
func (s *Service) isShellSeqLanded(seq uint64) bool {
	s.shellMu.Lock()
	defer s.shellMu.Unlock()
	return s.shellSeq == seq || s.shellSettledSeq == seq
}

// resetShellAccordionState 在最大化、全屏、隐藏或卸载主窗时调用：
// 取消在途动画，并让下一次同步从当前外框重新取锚点。
func (s *Service) resetShellAccordionState() {
	s.shellMu.Lock()
	s.shellSeq++
	s.shellAnimating = false
	s.shellHomeValid = false
	s.shellMu.Unlock()
}

// settleShellAnimation 取消在途的壳层动画，并把外框直接落到这次同步已确认的目标。
// 主窗隐藏前调用：保存与托盘重新显示都基于同一个落点，前端拿到的布局也与外框一致。
func (s *Service) settleShellAnimation(win *application.WebviewWindow) {
	if win == nil {
		return
	}
	target, ok := s.settleShellAnimationState()
	if !ok {
		return
	}
	s.shellMu.Lock()
	paneOpen := s.shellPaneW > 0
	s.shellMu.Unlock()
	application.InvokeSync(func() {
		if win.IsMaximised() || win.IsFullscreen() || win.IsMinimised() {
			return
		}
		win.SetMinSize(resolveMainWindowMinWidth(paneOpen, 0), mainWindowMinHeight)
		setWindowFrameImmediate(win, target.X, target.Y, target.Width, target.Height)
	})
}

// settleShellAnimationState 取消在途同步；只有在途同步已经写入自己的目标时才返回该目标并记为已落位。
// 本次同步尚未写入目标时，shellLastFrame 还是上一次的外框，不能重放。
func (s *Service) settleShellAnimationState() (application.Rect, bool) {
	s.shellMu.Lock()
	defer s.shellMu.Unlock()
	if !s.shellAnimating {
		return application.Rect{}, false
	}
	settle := s.shellFrameSeq == s.shellSeq && s.shellLastFrame.Width > 0 && s.shellLastFrame.Height > 0
	if settle {
		s.shellSettledSeq = s.shellSeq
	}
	s.shellSeq++
	s.shellAnimating = false
	return s.shellLastFrame, settle
}

// normalizeMainWindowGeometryForSave 让 window-main.json 只保存不含右栏的基础几何：
// 外框仍停在上次手风琴落点时按锚点还原，用户手动改过外框时按当前宽度扣除右栏。
func (s *Service) normalizeMainWindowGeometryForSave(x, y, width, height int) windowGeometry {
	s.shellMu.Lock()
	homeValid := s.shellHomeValid
	home := s.shellHome
	last := s.shellLastFrame
	rail := s.shellRailW
	pane := s.shellPaneW
	s.shellMu.Unlock()
	if pane <= 0 {
		return windowGeometry{X: x, Y: y, Width: width, Height: height}
	}
	if homeValid && last == (application.Rect{X: x, Y: y, Width: width, Height: height}) {
		return windowGeometry{X: home.MainX - rail, Y: y, Width: max(mainWindowMinWidth, rail+home.MainW), Height: height}
	}
	eff := resolveShellSides(width, rail, pane)
	return windowGeometry{X: x, Y: y, Width: max(mainWindowMinWidth, width-eff.PaneW), Height: height}
}

// SyncMainWindowShell 是壳层两侧宽度变化的唯一窗口入口：侧栏展开/收起、右栏打开/关闭/换宽、
// 拖拽分隔条都经此按主区锚点改窗口外框，返回落定的三段宽度供前端渲染。
func (s *Service) SyncMainWindowShell(req ShellSyncRequest) (layout ShellLayout, err error) {
	const flow = "同步壳层手风琴"
	if s.engine != nil {
		_, span := s.engine.Telemetry.StartFlow(
			context.Background(),
			flow,
			attribute.Int("shell.rail_w", req.RailW),
			attribute.Int("shell.pane_w", req.PaneW),
			attribute.Bool("shell.drag", req.Drag),
		)
		defer func() {
			span.SetAttributes(
				attribute.Int("shell.result.main_w", layout.MainW),
				attribute.Bool("shell.result.resized", layout.Resized),
			)
			telemetry.EndSpan(span, err)
		}()
	}

	layout = ShellLayout{RailW: normalizeShellRail(req.RailW), PaneW: normalizeShellPane(req.PaneW)}
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	win := s.mainWindow()
	if app == nil || win == nil {
		// 无原生窗口（无头模式）：没有外框需要同步，按请求视为已落定。
		layout.Applied = true
		return layout, nil
	}

	s.shellMu.Lock()
	s.shellSeq++
	seq := s.shellSeq
	wasAnimating := s.shellAnimating
	s.shellAnimating = true
	s.shellMu.Unlock()
	defer func() {
		s.shellMu.Lock()
		if s.shellSeq == seq {
			s.shellAnimating = false
		}
		s.shellMu.Unlock()
	}()

	var (
		skip  bool
		fixed bool
		cur   application.Rect
		work  application.Rect
	)
	application.InvokeSync(func() {
		if s.IsQuitting() {
			skip = true
			return
		}
		cur = win.Bounds()
		if !win.IsVisible() || win.IsMaximised() || win.IsFullscreen() || win.IsMinimised() {
			if win.IsMaximised() || win.IsFullscreen() {
				win.SetMinSize(mainWindowMinWidth, mainWindowMinHeight)
			}
			fixed = true
			return
		}
		screen := application.ScreenNearestDipRect(application.Rect{
			X: cur.X, Y: cur.Y, Width: max(1, cur.Width), Height: max(1, cur.Height),
		})
		if screen == nil {
			screen = app.Screen.GetPrimary()
		}
		if screen != nil {
			work = screen.WorkArea
		}
	})
	if skip {
		return layout, nil
	}
	if fixed {
		// 最大化、全屏或不可见时窗口外框不动，只在当前宽度内按保护顺序分配。
		layout = resolveShellSides(cur.Width, req.RailW, req.PaneW)
		s.shellMu.Lock()
		s.shellHomeValid = false
		s.shellRailW, s.shellPaneW = layout.RailW, layout.PaneW
		s.shellMu.Unlock()
		return layout, nil
	}

	s.shellMu.Lock()
	if !s.shellHomeValid || (!wasAnimating && cur != s.shellLastFrame) {
		// 首次同步，或用户手动移动、缩放过窗口：从当前外框与界面实际渲染宽度重取锚点。
		curRail := normalizeShellRail(req.CurRailW)
		curPane := max(0, req.CurPaneW)
		s.shellHome = shellAnchor{MainX: cur.X + curRail, MainW: cur.Width - curRail - curPane}
		s.shellHomeValid = true
	}
	home := s.shellHome
	s.shellMu.Unlock()

	target, planned := planShellAccordion(cur, work, home, req.RailW, req.PaneW, req.Drag)
	planned.Resized = target != cur
	layout = planned

	s.shellMu.Lock()
	if s.shellSeq != seq {
		s.shellMu.Unlock()
		return layout, nil
	}
	s.shellLastFrame = target
	s.shellFrameSeq = seq
	s.shellRailW, s.shellPaneW = layout.RailW, layout.PaneW
	s.shellMu.Unlock()
	// 外框最终是否落到 target：本次同步走完未被取消，或被隐藏前的 settleShellAnimation 直接落位。
	defer func() { layout.Applied = s.isShellSeqLanded(seq) }()

	minW := resolveMainWindowMinWidth(layout.PaneW > 0, work.Width)
	if !layout.Resized {
		application.InvokeSync(func() {
			if !s.IsQuitting() && s.isShellSeqCurrent(seq) {
				win.SetMinSize(minW, mainWindowMinHeight)
			}
		})
		return layout, nil
	}

	shrinking := target.Width < cur.Width
	if shrinking {
		// 先放低最小宽，Win32 才允许外框收缩到 1079 以下。
		application.InvokeSync(func() {
			if !s.IsQuitting() && s.isShellSeqCurrent(seq) {
				win.SetMinSize(minW, mainWindowMinHeight)
			}
		})
	}
	if req.Drag {
		application.InvokeSync(func() {
			if s.IsQuitting() || !s.isShellSeqCurrent(seq) || win.IsMaximised() || win.IsFullscreen() {
				return
			}
			setWindowFrameImmediate(win, target.X, target.Y, target.Width, target.Height)
		})
	} else {
		s.emitAlways("main-window:shell-plan", layout)
		for step := 1; step <= shellAnimSteps; step++ {
			if !s.isShellSeqCurrent(seq) || s.IsQuitting() {
				return layout, nil
			}
			frame := interpolateRect(cur, target, float64(step)/float64(shellAnimSteps))
			application.InvokeSync(func() {
				if s.IsQuitting() || !s.isShellSeqCurrent(seq) || win.IsMaximised() || win.IsFullscreen() {
					return
				}
				setWindowFrameImmediate(win, frame.X, frame.Y, frame.Width, frame.Height)
			})
			if step < shellAnimSteps {
				time.Sleep(shellAnimInterval)
			}
		}
	}
	if !shrinking {
		application.InvokeSync(func() {
			if !s.IsQuitting() && s.isShellSeqCurrent(seq) && !win.IsMaximised() && !win.IsFullscreen() {
				win.SetMinSize(minW, mainWindowMinHeight)
			}
		})
	}
	return layout, nil
}
