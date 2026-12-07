//go:build windows

package desktop

import (
	"context"
	"fmt"
	"image"
	"math"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"berth/internal/clipboard"
	"berth/internal/desktop/stripwin"
	"berth/internal/i18n"
	"berth/internal/monitor"
	"berth/internal/monitor/strip"
	"berth/internal/safety"
	"berth/internal/supervisor"
	"berth/internal/telemetry"

	"github.com/wailsapp/wails/v3/pkg/application"
	"golang.org/x/sys/windows"
)

type monitorStrips struct {
	taskbar, float *stripwin.Strip
	card           *stripwin.CardWindow
	cardFocus      string
	cardTargets    []strip.CardTarget
	lastKey        [2]string
	taskbarSig     string
	taskbarMinW    int
	barHits        []strip.CellHit
	floatHits      []strip.CellHit
}

func (s *Service) floatPositionPath() string {
	return filepath.Join(s.engine.DataDir, "state", "window-float.json")
}

func (s *Service) ResetFloatPosition() error {
	if err := safety.WriteJSONAtomic(s.floatPositionPath(), windowGeometry{}); err != nil {
		return err
	}
	s.mu.RLock()
	strips, _ := s.strips.(*monitorStrips)
	s.mu.RUnlock()
	if strips != nil {
		strips.float.ResetPosition()
	}
	return nil
}

// startMonitorStrips creates the two native strips. They hold no web view and
// only redraw when the monitor reports a change.
func (s *Service) startMonitorStrips() {
	strips := &monitorStrips{}
	events := func(mode stripwin.Mode) stripwin.Events {
		return stripwin.Events{
			Click:       func(point image.Point) { s.toggleCardAt(mode, point) },
			DoubleClick: s.ShowMainWindow,
			BeforeMenuOpen: func() {
				if strips.card != nil {
					strips.card.Close()
				}
			},
			MenuRender: func(hover int, env stripwin.Env) (*image.RGBA, []image.Rectangle) {
				return s.renderStripMenu(mode, hover, env)
			},
			MenuSelect:  func(hit int, env stripwin.Env) bool { return s.selectStripMenu(mode, hit, env) },
			Environment: func() { s.applyStrips(s.appearance()) },
			Moved: func(x, y int) {
				_ = safety.WriteJSONAtomic(s.floatPositionPath(), windowGeometry{X: x, Y: y})
			},
		}
	}
	strips.taskbar = stripwin.New(stripwin.Taskbar, events(stripwin.Taskbar))
	strips.float = stripwin.New(stripwin.Float, events(stripwin.Float))
	strips.card = stripwin.NewCard(stripwin.CardEvents{
		Render: func(hover int, env stripwin.Env) (*image.RGBA, []image.Rectangle) {
			return s.renderNativeCard(strips, hover, env)
		},
		Select: func(hit int, rightClick bool, env stripwin.Env) bool {
			return s.selectNativeCard(strips, hit, rightClick)
		},
		IgnoreWindows: func() []windows.HWND {
			return []windows.HWND{strips.taskbar.HWND(), strips.float.HWND()}
		},
		OnOpen: func() {
			dem := s.engine.Sampler.Demand()
			if !dem.PopoverVisible {
				dem.PopoverVisible = true
				s.engine.Sampler.SetDemand(dem)
			}
			s.wakePushLoop()
		},
		OnClose: func() {
			dem := s.engine.Sampler.Demand()
			if dem.PopoverVisible {
				dem.PopoverVisible = false
				s.engine.Sampler.SetDemand(dem)
			}
			s.wakePushLoop()
		},
	})
	var saved windowGeometry
	if safety.ReadJSON(s.floatPositionPath(), &saved) == nil && (saved.X != 0 || saved.Y != 0) {
		strips.float.SetPosition(saved.X, saved.Y)
	}
	s.mu.Lock()
	s.strips = strips
	s.mu.Unlock()
	s.engine.Sampler.OnMonitorChange(func(snap monitor.Snapshot) { s.drawStripsWith(false, &snap) })
	s.applyStrips(s.appearance())
}

func (s *Service) closeMonitorStrips() {
	s.mu.Lock()
	strips, _ := s.strips.(*monitorStrips)
	s.strips = nil
	s.mu.Unlock()
	if strips != nil {
		if strips.card != nil {
			strips.card.Destroy()
		}
		if strips.taskbar != nil {
			strips.taskbar.Close()
		}
		if strips.float != nil {
			strips.float.Close()
		}
	}
}

func (s *Service) stripsRef() *monitorStrips {
	s.mu.RLock()
	defer s.mu.RUnlock()
	strips, _ := s.strips.(*monitorStrips)
	return strips
}

func formatLayoutRows(rows [][]string) string {
	parts := make([]string, len(rows))
	for i, row := range rows {
		parts[i] = strings.Join(row, ",")
	}
	return strings.Join(parts, ";")
}

// applyStrips shows or hides each strip. A taskbar strip that cannot attach
// falls back to the floating one, so monitoring never silently disappears.
func (s *Service) applyStrips(prefs Appearance) {
	strips := s.stripsRef()
	if strips == nil {
		return
	}
	layoutCfg := s.engine.Sampler.StatusLayout()
	allowed := layoutCfg.Enabled && (layoutCfg.ShowWhileWindowOpen || !s.isWindowVisibleDemand())
	// One place at a time; the capsule also stands in when the taskbar strip cannot attach.
	showTaskbar := allowed && prefs.Taskbar
	showFloat := allowed && ((prefs.StatusBar && !prefs.Taskbar) || (prefs.Taskbar && !strips.taskbar.Env().Attached))
	strips.taskbar.SetLeftSide(prefs.TaskbarSide == "left")
	strips.taskbar.SetVisible(showTaskbar)
	strips.float.SetVisible(showFloat)
	s.setStatusBarVisible(showTaskbar || showFloat)
	if showTaskbar || showFloat {
		s.drawStrips(true)
	}
}

func chunkSegments(segs []monitor.Segment, perRow int) [][]monitor.Segment {
	if len(segs) == 0 || perRow <= 0 {
		return nil
	}
	var rows [][]monitor.Segment
	for i := 0; i < len(segs); i += perRow {
		end := min(len(segs), i+perRow)
		rows = append(rows, segs[i:end])
	}
	return rows
}

func (s *Service) drawStrips(force bool) {
	s.drawStripsWith(force, nil)
}

func (s *Service) drawStripsWith(force bool, precomputed *monitor.Snapshot) {
	strips := s.stripsRef()
	if strips == nil {
		return
	}
	prefs := s.appearance()
	layoutCfg := s.engine.Sampler.StatusLayout()
	demand := s.engine.Sampler.Demand()
	if !layoutCfg.Enabled || (!layoutCfg.ShowWhileWindowOpen && demand.WindowVisible) {
		return
	}
	var snap monitor.Snapshot
	if precomputed != nil {
		snap = *precomputed
	} else {
		snap = s.engine.Sampler.MonitorSnapshot()
	}
	lines := s.engine.Sampler.MonitorLinesFrom(snap)

	devVisible := s.engine.Sampler.DevVisible()
	barLayout := monitor.Layout{Rows: layoutCfg.Rows, Enabled: layoutCfg.EnabledMetrics, ShowLogo: layoutCfg.ShowLogo, DevVisible: devVisible}
	floatLayout := monitor.Layout{Rows: layoutCfg.FloatRows, Enabled: layoutCfg.FloatEnabledMetrics, DevVisible: devVisible}
	if len(floatLayout.Rows) != 2 {
		floatLayout = barLayout
	}
	fullAll := monitor.Layout{Rows: monitor.DefaultRows, Enabled: monitor.Metrics}

	mono := layoutCfg.ColorMode == "mono" || prefs.StripMono
	comp := layoutCfg.CompressionMode
	if comp == "" {
		comp = "auto"
	}

	var tbKeyBuilder strings.Builder
	tbKeyBuilder.WriteString(monitor.JoinSegments(lines[0]))
	tbKeyBuilder.WriteByte('\n')
	tbKeyBuilder.WriteString(monitor.JoinSegments(lines[1]))
	tbKeyBuilder.WriteByte('\n')
	tbKeyBuilder.WriteString(string(snap.Overall))
	fmt.Fprintf(&tbKeyBuilder, "|%s|%t|%d|%t|%s", comp, mono, prefs.StripRows, prefs.StripBars, formatLayoutRows(barLayout.Rows))
	for _, row := range lines {
		for _, segment := range row {
			tbKeyBuilder.WriteString(string(segment.Level))
		}
	}
	tbKey := tbKeyBuilder.String()

	floatLines := floatLayout.Lines(snap)
	allLines := fullAll.Lines(snap)
	var flKeyBuilder strings.Builder
	flKeyBuilder.WriteString(monitor.JoinSegments(floatLines[0]))
	flKeyBuilder.WriteByte('\n')
	flKeyBuilder.WriteString(monitor.JoinSegments(floatLines[1]))
	flKeyBuilder.WriteByte('\n')
	flKeyBuilder.WriteString(monitor.JoinSegments(allLines[0]))
	flKeyBuilder.WriteByte('\n')
	flKeyBuilder.WriteString(monitor.JoinSegments(allLines[1]))
	flKeyBuilder.WriteByte('\n')
	flKeyBuilder.WriteString(string(snap.Overall))
	fmt.Fprintf(&flKeyBuilder, "|%s|%t|%t|%s|%s", comp, mono, prefs.StripBars, strings.Join(floatLayout.Enabled, ","), formatLayoutRows(floatLayout.Rows))
	for _, row := range floatLines {
		for _, seg := range row {
			flKeyBuilder.WriteString(string(seg.Level))
		}
	}
	for _, row := range allLines {
		for _, seg := range row {
			flKeyBuilder.WriteString(string(seg.Level))
		}
	}
	flKey := flKeyBuilder.String()

	theme := func(env stripwin.Env) strip.Theme {
		if env.Dark {
			return strip.Dark
		}
		return strip.Light
	}
	taskbar := strips.taskbar.Env()
	var devSig strings.Builder
	for _, m := range []string{"services", "wild", "task", "agent"} {
		if devVisible[m] {
			devSig.WriteString(m + ",")
		}
	}
	tbSig := fmt.Sprintf("%.2f|%d|%d|%s|%t|%d|%t|%s|%s|%s",
		taskbar.Scale, taskbar.Height, taskbar.AvailableWidth, comp, mono,
		prefs.StripRows, prefs.StripBars,
		strings.Join(layoutCfg.EnabledMetrics, ","), formatLayoutRows(layoutCfg.Rows), devSig.String())

	s.mu.Lock()
	if strips.taskbarSig != tbSig {
		strips.taskbarSig = tbSig
		strips.taskbarMinW = 0
	}
	minW := strips.taskbarMinW
	sameTaskbar := !force && strips.lastKey[0] == tbKey
	sameFloat := !force && strips.lastKey[1] == flKey
	strips.lastKey = [2]string{tbKey, flKey}
	s.mu.Unlock()

	if prefs.Taskbar && taskbar.Height > 0 && !sameTaskbar {
		res := strip.TaskbarGrid(barLayout, snap, strip.Options{
			Theme: theme(taskbar), Scale: taskbar.Scale, Height: taskbar.Height,
			Bars: prefs.StripBars, SingleRow: prefs.StripRows == 1,
			Mono: mono, Compression: comp, MinWidth: minW, AvailableWidth: taskbar.AvailableWidth,
		})
		s.mu.Lock()
		strips.barHits = res.Hits
		s.mu.Unlock()
		if w := res.Image.Bounds().Dx(); w > minW {
			s.mu.Lock()
			if strips.taskbarSig == tbSig && w > strips.taskbarMinW {
				strips.taskbarMinW = w
			}
			s.mu.Unlock()
		}
		strips.taskbar.SetImage(res.Image)
	}
	if env := strips.float.Env(); (prefs.StatusBar || (prefs.Taskbar && !taskbar.Attached)) && !sameFloat {
		fOpt := strip.Options{Theme: theme(env), Scale: env.Scale, Bars: prefs.StripBars, Mono: mono, Compression: comp}
		collapsed := strip.CapsuleGrid(floatLayout, snap, fOpt)
		fOpt.MinWidth = collapsed.Image.Bounds().Dx()
		expanded := strip.CapsuleGrid(fullAll, snap, fOpt)
		s.mu.Lock()
		strips.floatHits = expanded.Hits
		s.mu.Unlock()
		strips.float.SetImages(collapsed.Image, expanded.Image)
	}
}

type stripAction struct {
	entry strip.MenuEntry
	// choose handles a choice entry's option, toggle a switch, run a command.
	choose func(*Appearance, int)
	toggle func(*Appearance)
	run    func()
}

func stripPlace(a Appearance) int {
	switch {
	case a.Taskbar:
		return 0
	case a.StatusBar:
		return 1
	}
	return 2
}

func (s *Service) stripActions(mode stripwin.Mode) []stripAction {
	prefs := s.appearance()
	flag := func(v bool) *bool { return &v }
	actions := []stripAction{{entry: strip.MenuEntry{Label: i18n.T("strip.show_in"), Options: []string{i18n.T("strip.place.taskbar"), i18n.T("strip.place.float"), i18n.T("strip.place.none")}, Selected: stripPlace(prefs)},
		choose: func(a *Appearance, option int) { a.Taskbar, a.StatusBar = option == 0, option == 1 }}}
	if mode == stripwin.Taskbar {
		side := 0
		if prefs.TaskbarSide == "left" {
			side = 1
		}
		actions = append(actions,
			stripAction{entry: strip.MenuEntry{Label: i18n.T("strip.position"), Options: []string{i18n.T("strip.side.tray"), i18n.T("strip.side.left")}, Selected: side},
				choose: func(a *Appearance, option int) { a.TaskbarSide = []string{"tray", "left"}[option] }},
			stripAction{entry: strip.MenuEntry{Label: i18n.T("strip.layout"), Options: []string{i18n.T("strip.rows.two"), i18n.T("strip.rows.one")}, Selected: 2 - prefs.StripRows},
				choose: func(a *Appearance, option int) { a.StripRows = 2 - option }})
	}
	return append(actions,
		stripAction{entry: strip.MenuEntry{Label: i18n.T("strip.mini_bars"), Checked: flag(prefs.StripBars)}, toggle: func(a *Appearance) { a.StripBars = !a.StripBars }},
		stripAction{entry: strip.MenuEntry{Separator: true}},
		stripAction{entry: strip.MenuEntry{Label: i18n.T("strip.open")}, run: s.ShowMainWindow},
		stripAction{entry: strip.MenuEntry{Label: i18n.T("strip.check_update")}, run: s.OpenUpdaterAndCheck},
		stripAction{entry: strip.MenuEntry{Label: i18n.T("strip.settings")}, run: func() { s.ShowMainWindowTarget("settings:statusbar") }},
		stripAction{entry: strip.MenuEntry{Label: i18n.T("strip.quit")}, run: s.RequestQuit})
}

func (s *Service) stripMenuModel(mode stripwin.Mode) (strip.MenuModel, []stripAction) {
	_, snap := s.engine.Sampler.MonitorLines()
	text := func(metric string) string {
		lines := monitor.Layout{Rows: [][]string{{metric}, {}}, Enabled: []string{metric}}.Lines(snap)
		if len(lines[0]) == 0 {
			return ""
		}
		return lines[0][0].Text
	}
	value := func(metric string) string {
		parts := strings.SplitN(text(metric), " ", 2)
		return parts[len(parts)-1]
	}
	ratio := func(v *float64) float64 {
		if v == nil {
			return -1
		}
		return *v / 100
	}
	model := strip.MenuModel{Title: i18n.T("strip.level.ok"), Summary: text("network") + "  " + text("services") + "  " + text("ssd"), Level: snap.Overall,
		Gauges: []strip.Gauge{
			{Label: i18n.T("strip.gauge.cpu"), Value: value("cpu"), Ratio: snap.CPUPercent / 100, Level: snap.Levels["cpu"]},
			{Label: i18n.T("strip.gauge.memory"), Value: value("memory"), Ratio: snap.MemPercent / 100, Level: snap.Levels["memory"]},
			{Label: i18n.T("strip.gauge.gpu"), Value: value("gpu"), Ratio: ratio(snap.GPUPercent), Level: snap.Levels["gpu"]},
			{Label: i18n.T("strip.gauge.sensors"), Value: value("sensors"), Ratio: -1, Level: snap.Levels["sensors"]},
		}}
	switch snap.Overall {
	case monitor.LevelWarn:
		model.Title = i18n.T("strip.level.warn")
	case monitor.LevelDanger:
		model.Title = i18n.T("strip.level.danger")
	}
	actions := s.stripActions(mode)
	for _, action := range actions {
		model.Entries = append(model.Entries, action.entry)
	}
	return model, actions
}

func stripOptions(env stripwin.Env) strip.Options {
	if env.Dark {
		return strip.Options{Theme: strip.Dark, Scale: env.Scale}
	}
	return strip.Options{Theme: strip.Light, Scale: env.Scale}
}

func (s *Service) renderStripMenu(mode stripwin.Mode, hover int, env stripwin.Env) (*image.RGBA, []image.Rectangle) {
	model, _ := s.stripMenuModel(mode)
	img, rects, _ := strip.Menu(model, hover, stripOptions(env))
	return img, rects
}

// selectStripMenu reports whether the panel stays open: it does after a
// setting that leaves the clicked strip where it is.
func (s *Service) selectStripMenu(mode stripwin.Mode, hit int, env stripwin.Env) bool {
	model, actions := s.stripMenuModel(mode)
	_, _, targets := strip.Menu(model, -1, stripOptions(env))
	if hit < 0 || hit >= len(targets) {
		return false
	}
	action := actions[targets[hit].Entry]
	if action.run != nil {
		go action.run()
		return false
	}
	next := s.appearance()
	before := stripPlace(next)
	if action.choose != nil {
		action.choose(&next, targets[hit].Option)
	} else if action.toggle != nil {
		action.toggle(&next)
	}
	// This callback runs on the strip's message thread. Updating the main
	// window's pin state would synchronously invoke the Wails message thread.
	if err := s.writeAppearance(next); err != nil {
		return true
	}
	s.applyStrips(next)
	return stripPlace(next) == before
}

// toggleCardAt opens the monitor card beside the strip that was clicked.
func (s *Service) toggleCardAt(mode stripwin.Mode, point image.Point) {
	strips := s.stripsRef()
	if strips == nil {
		return
	}
	source := strips.taskbar
	s.mu.RLock()
	hits := strips.barHits
	if mode == stripwin.Float {
		source = strips.float
		hits = strips.floatHits
	}
	s.mu.RUnlock()
	metric := ""
	for _, hit := range hits {
		if point.In(hit.Rect) {
			metric = hit.Metric
			break
		}
	}
	at := source.Rect()
	if strips.card != nil {
		anchor := stripwin.Rect{X: at.X, Y: at.Y, W: at.W, H: at.H}
		s.toggleNativeCardWithRect(strips, &anchor, false, metric)
		return
	}
	anchor := application.PhysicalToDipRect(application.Rect{X: at.X, Y: at.Y, Width: at.W, Height: at.H})
	s.toggleCard(&anchor, false, metric)
}

func (s *Service) hasNativeCard() bool {
	strips := s.stripsRef()
	return strips != nil && strips.card != nil
}

func (s *Service) toggleNativeCard(anchor *application.Rect, below bool, metric string) {
	strips := s.stripsRef()
	if strips == nil || strips.card == nil {
		return
	}
	var rect *stripwin.Rect
	if anchor != nil {
		phys := application.DipToPhysicalRect(*anchor)
		r := stripwin.Rect{X: phys.X, Y: phys.Y, W: phys.Width, H: phys.Height}
		rect = &r
	}
	s.toggleNativeCardWithRect(strips, rect, below, metric)
}

func (s *Service) toggleNativeCardWithRect(strips *monitorStrips, anchor *stripwin.Rect, below bool, metric string) {
	if strips.card == nil {
		return
	}
	if strips.card.IsOpen() {
		if metric != "" {
			s.mu.Lock()
			strips.cardFocus = metric
			s.mu.Unlock()
			strips.card.Refresh()
			return
		}
		strips.card.Close()
		return
	}
	if strips.card.RecentlyClosed(popoverFocusDebounce) {
		return
	}
	if strips.taskbar != nil {
		strips.taskbar.ClosePanel()
	}
	if strips.float != nil {
		strips.float.ClosePanel()
	}
	s.mu.Lock()
	strips.cardFocus = metric
	s.mu.Unlock()
	dem := s.engine.Sampler.Demand()
	dem.PopoverVisible = true
	s.engine.Sampler.SetDemand(dem)
	s.wakePushLoop()
	strips.card.Open(anchor, below)
}

func (s *Service) hideNativeCard() {
	strips := s.stripsRef()
	if strips != nil && strips.card != nil {
		strips.card.Close()
	}
}

func (s *Service) refreshNativeCard() {
	strips := s.stripsRef()
	if strips != nil && strips.card != nil && strips.card.IsOpen() {
		strips.card.Refresh()
	}
}

func cardShortRate(bps float64) string {
	switch {
	case bps >= 1024*1024*1024:
		return fmt.Sprintf("%.1fG", bps/(1024*1024*1024))
	case bps >= 100*1024*1024:
		return fmt.Sprintf("%.0fM", bps/(1024*1024))
	case bps >= 1024*1024:
		return fmt.Sprintf("%.1fM", bps/(1024*1024))
	}
	return fmt.Sprintf("%.0fK", bps/1024)
}

func cardWebLikelyPort(port int) bool {
	switch port {
	case 3306, 5432, 5439, 6379, 6389, 27017, 9092, 4222:
		return false
	}
	return port > 0
}

func cardMetricJumpTarget(metric string) string {
	switch metric {
	case "services":
		return "projects"
	case "wild":
		return "machine:gate"
	case "ssd", "disk":
		return "space:volumes"
	case "task", "agent":
		return "activity"
	default:
		return "machine:resources"
	}
}

func (s *Service) buildCardModel(focusMetric string) strip.CardModel {
	ctx := telemetry.WithSilentPoll(context.Background())
	mv := s.engine.MonitorView(ctx, 5)
	dev := s.engine.Sampler.TraySnapshot(ctx)

	title := "采样同步"
	switch mv.Overall {
	case monitor.LevelOK:
		title = "一切正常"
	case monitor.LevelWarn:
		title = "需要留意"
	case monitor.LevelDanger:
		title = "需要处理"
	}
	summary := ""
	switch {
	case len(dev.HealthIssues) > 0:
		summary = dev.HealthIssues[0].Message
	case mv.PortConflicts > 0:
		summary = fmt.Sprintf("%d 个端口冲突", mv.PortConflicts)
	case mv.FailedServices > 0:
		summary = fmt.Sprintf("%d 个服务异常", mv.FailedServices)
	case dev.SecondaryLine != "":
		summary = dev.SecondaryLine
	default:
		summary = fmt.Sprintf("CPU %.0f%% · 内存 %.0f%%", mv.CPUPercent, mv.MemPercent)
	}

	hottest, hasTemp := mv.HottestC()
	gpuVal, gpuRatio := "未知", -1.0
	if mv.GPUPercent != nil {
		gpuVal = fmt.Sprintf("%.0f%%", math.Round(*mv.GPUPercent))
		gpuRatio = *mv.GPUPercent / 100
	}
	tempVal, tempRatio := "未知", -1.0
	if hasTemp {
		tempVal = fmt.Sprintf("%.0f°C", math.Round(hottest))
		tempRatio = min(1.0, hottest/100)
	}
	fanVal, fanRatio := "未知", -1.0
	if mv.FanRPM != nil {
		fanVal = fmt.Sprintf("%.0f rpm", math.Round(*mv.FanRPM))
		fanRatio = min(1.0, *mv.FanRPM/4000)
	}
	ssdVal, ssdRatio := "未知", -1.0
	if mv.SSDFreeGB != nil {
		ssdVal = fmt.Sprintf("%.0f GB", math.Round(*mv.SSDFreeGB))
		ssdRatio = max(0.05, 1-*mv.SSDFreeGB/max(256, mv.MinFreeGB*2))
	}
	svcVal := "未知"
	if mv.DevKnown {
		if mv.FailedServices > 0 {
			svcVal = fmt.Sprintf("%d · 失败 %d", mv.RunningServices, mv.FailedServices)
		} else {
			svcVal = fmt.Sprintf("%d 运行中", mv.RunningServices)
		}
	}
	wildVal := "未知"
	if mv.DevKnown {
		wildVal = fmt.Sprintf("%d 个进程", mv.WildProcesses)
	}
	taskVal, taskRatio, taskLevel := "空闲", -1.0, monitor.LevelDim
	if mv.ActiveTaskCount > 0 {
		taskVal = fmt.Sprintf("%d%%", mv.ActiveTaskPct)
		taskRatio = float64(mv.ActiveTaskPct) / 100
		taskLevel = monitor.LevelInfo
	}
	agentLevel := monitor.LevelDim
	if mv.PendingApprovals > 0 {
		agentLevel = monitor.LevelDanger
	}
	lvl := func(k string) monitor.Level {
		if v, ok := mv.Levels[k]; ok && v != "" {
			return v
		}
		return monitor.LevelUnknown
	}

	tiles := []strip.CardTile{
		{Key: "cpu", Label: "CPU", Value: fmt.Sprintf("%.0f%%", math.Round(mv.CPUPercent)), Level: lvl("cpu"), Ratio: mv.CPUPercent / 100, Highlighted: focusMetric == "cpu"},
		{Key: "gpu", Label: "GPU", Value: gpuVal, Level: lvl("gpu"), Ratio: gpuRatio, Highlighted: focusMetric == "gpu"},
		{Key: "memory", Label: "内存", Value: fmt.Sprintf("%.0f%%", math.Round(mv.MemPercent)), Level: lvl("memory"), Ratio: mv.MemPercent / 100, Highlighted: focusMetric == "memory"},
		{Key: "sensors", Label: "温度", Value: tempVal, Level: lvl("sensors"), Ratio: tempRatio, Highlighted: focusMetric == "sensors"},
		{Key: "fan", Label: "风扇", Value: fanVal, Level: lvl("fan"), Ratio: fanRatio, Highlighted: focusMetric == "fan"},
		{Key: "network", Label: "网络", Value: fmt.Sprintf("↓%s ↑%s", cardShortRate(mv.NetRxBps), cardShortRate(mv.NetTxBps)), Level: monitor.LevelOK, Ratio: -1, SparkKind: "net", Highlighted: focusMetric == "network"},
		{Key: "disk", Label: "磁盘吞吐", Value: cardShortRate(mv.DiskReadBps+mv.DiskWriteBps) + "/s", Level: monitor.LevelOK, Ratio: -1, SparkKind: "disk", Highlighted: focusMetric == "disk"},
		{Key: "ssd", Label: "系统盘", Value: ssdVal, Level: lvl("ssd"), Ratio: ssdRatio, Highlighted: focusMetric == "ssd"},
		{Key: "services", Label: "服务", Value: svcVal, Level: lvl("services"), Ratio: -1, Highlighted: focusMetric == "services"},
		{Key: "wild", Label: "未登记", Value: wildVal, Level: lvl("wild"), Ratio: -1, Highlighted: focusMetric == "wild"},
		{Key: "task", Label: "后台任务", Value: taskVal, Level: taskLevel, Ratio: taskRatio, Highlighted: focusMetric == "task"},
		{Key: "agent", Label: "待确认", Value: fmt.Sprintf("%d 项", mv.PendingApprovals), Level: agentLevel, Ratio: -1, Highlighted: focusMetric == "agent"},
	}

	// Sparklines read the RingStore directly; null (unsampled) buckets draw as 0.
	recent := s.engine.History.Recent(monitor.HistoryLocalKey, monitor.RecentHistoryPoints)
	netSpark := make([]float64, 0, len(recent))
	diskSpark := make([]float64, 0, len(recent))
	for _, pt := range recent {
		netSpark = append(netSpark, pt.Value(monitor.LocalNetRxBps))
		diskSpark = append(diskSpark, pt.Value(monitor.LocalDiskReadBps)+pt.Value(monitor.LocalDiskWriteBps))
	}

	var taskRows []strip.CardTaskRow
	if mv.ActiveTaskCount > 0 {
		tTitle := mv.ActiveTaskTitle
		if tTitle == "" {
			tTitle = "后台任务运行中"
		}
		taskRows = append(taskRows, strip.CardTaskRow{
			Tone: monitor.LevelInfo, Text: tTitle, Meta: fmt.Sprintf("%d%%", mv.ActiveTaskPct),
			ActionLabel: "查看", ActionTarget: "activity",
		})
	}
	if mv.PendingApprovals > 0 {
		taskRows = append(taskRows, strip.CardTaskRow{
			Tone: monitor.LevelDanger, Text: fmt.Sprintf("%d 个 Agent 操作待确认", mv.PendingApprovals),
			ActionLabel: "处理", ActionTarget: "activity", Primary: true,
		})
	}
	if mv.WildProcesses > 0 {
		taskRows = append(taskRows, strip.CardTaskRow{
			Tone: monitor.LevelWarn, Text: fmt.Sprintf("%d 个未登记开发进程", mv.WildProcesses),
			ActionLabel: "归属", ActionTarget: "machine:gate",
		})
	}

	var devRows []strip.CardDevRow
	for _, svc := range dev.RunningServices {
		devRows = append(devRows, strip.CardDevRow{
			Kind: "managed", Tone: monitor.LevelOK,
			Title: svc.ProjectName + " · " + svc.Name,
			Port:  svc.Port, WebPort: cardWebLikelyPort(svc.Port),
			ProjectID: svc.ProjectID, ServiceName: svc.Name,
		})
		if len(devRows) >= 5 {
			break
		}
	}
	if len(devRows) < 5 && len(dev.TopUnregistered) > 0 {
		unreg := append([]supervisor.UnregisteredService(nil), dev.TopUnregistered...)
		sort.SliceStable(unreg, func(i, j int) bool {
			pi := len(unreg[i].Ports) > 0
			pj := len(unreg[j].Ports) > 0
			if pi != pj {
				return pi
			}
			return unreg[i].CPUPercent > unreg[j].CPUPercent
		})
		for _, proc := range unreg {
			if len(devRows) >= 5 {
				break
			}
			port := 0
			if len(proc.Ports) > 0 {
				port = proc.Ports[0]
			}
			tone := monitor.LevelInfo
			if port > 0 {
				tone = monitor.LevelWarn
			}
			titleText := proc.ShortLabel
			if proc.ProjectName != "" {
				titleText += " · " + proc.ProjectName
			}
			devRows = append(devRows, strip.CardDevRow{
				Kind: "unregistered", Tone: tone, Title: titleText,
				Port: port, WebPort: cardWebLikelyPort(port), ActionTarget: "machine:gate",
			})
		}
	}

	devSectionTitle := "活跃服务与开发端口"
	devHeaderActionLabel := "全部项目"
	devHeaderActionTarget := "projects"
	if len(devRows) == 0 && len(mv.Top) > 0 {
		devSectionTitle = "当前活跃负载"
		devHeaderActionLabel = "进程"
		devHeaderActionTarget = "machine:processes"
		limit := min(2, len(mv.Top))
		for _, proc := range mv.Top[:limit] {
			label := proc.Name
			if proc.ProjectName != "" {
				label += " · " + proc.ProjectName
			}
			devRows = append(devRows, strip.CardDevRow{
				Kind:         "load",
				Title:        label,
				Meta:         fmt.Sprintf("%.1f%%  %.0f MB", proc.CPUPercent, proc.MemMB),
				ActionTarget: "machine:processes",
			})
		}
	}
	if len(devRows) == 0 {
		devHeaderActionLabel = ""
		devHeaderActionTarget = ""
	}

	return strip.CardModel{
		Title: title, Summary: summary, Level: mv.Overall,
		Tiles: tiles, NetSpark: netSpark, DiskSpark: diskSpark,
		TaskRows:              taskRows,
		DevSectionTitle:       devSectionTitle,
		DevHeaderActionLabel:  devHeaderActionLabel,
		DevHeaderActionTarget: devHeaderActionTarget,
		DevRows:               devRows,
		EmptyText:             "当前安静 · 无活跃开发服务",
	}
}

func (s *Service) renderNativeCard(strips *monitorStrips, hover int, env stripwin.Env) (*image.RGBA, []image.Rectangle) {
	s.mu.RLock()
	focus := strips.cardFocus
	s.mu.RUnlock()
	model := s.buildCardModel(focus)
	img, rects, targets := strip.Card(model, hover, stripOptions(env))
	s.mu.Lock()
	strips.cardTargets = targets
	s.mu.Unlock()
	return img, rects
}

func (s *Service) selectNativeCard(strips *monitorStrips, hit int, rightClick bool) bool {
	s.mu.RLock()
	var target strip.CardTarget
	if hit >= 0 && hit < len(strips.cardTargets) {
		target = strips.cardTargets[hit]
	}
	s.mu.RUnlock()
	if target.Kind == "" {
		return false
	}
	switch target.Kind {
	case strip.CardActionOpenSettings, strip.CardActionOpenMain, strip.CardActionJumpTarget:
		go s.ShowMainWindowTarget(target.Target)
		return false
	case strip.CardActionJumpMetric:
		go s.ShowMainWindowTarget(cardMetricJumpTarget(target.Target))
		return false
	case strip.CardActionOpenPort:
		if rightClick {
			_ = clipboard.Copy(fmt.Sprintf("http://localhost:%d", target.Port))
			return true
		}
		go func(port int) {
			_ = s.OpenLocalURL(port)
		}(target.Port)
		return false
	case strip.CardActionCopyPort:
		_ = clipboard.Copy(fmt.Sprintf("http://localhost:%d", target.Port))
		return true
	case strip.CardActionStopService:
		go func(projectID, serviceName string) {
			_, _ = s.StopService(projectID, serviceName)
			time.Sleep(120 * time.Millisecond)
			s.refreshNativeCard()
		}(target.ProjectID, target.Service)
		return true
	}
	return false
}

// StripStatus tells the settings page whether the taskbar strip could attach.
func (s *Service) StripStatus() StripStatus {
	strips := s.stripsRef()
	if strips == nil {
		return StripStatus{Supported: true, Reason: i18n.T("strip.not_started")}
	}
	env := strips.taskbar.Env()
	return StripStatus{Supported: true, TaskbarAttached: env.Attached, Reason: env.Reason}
}

func (s *Service) refreshLocalizedSurfaces() {
	s.drawStrips(true)
}
