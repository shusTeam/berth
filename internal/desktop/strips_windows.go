//go:build windows

package desktop

import (
	"fmt"
	"image"
	"path/filepath"
	"strings"

	"berth/internal/desktop/stripwin"
	"berth/internal/i18n"
	"berth/internal/monitor"
	"berth/internal/monitor/strip"
	"berth/internal/safety"

	"github.com/wailsapp/wails/v3/pkg/application"
)

type monitorStrips struct {
	taskbar, float *stripwin.Strip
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
	events := func(mode stripwin.Mode) stripwin.Events {
		return stripwin.Events{
			Click:       func(point image.Point) { s.toggleCardAt(mode, point) },
			DoubleClick: s.ShowMainWindow,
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
	strips := &monitorStrips{}
	strips.taskbar = stripwin.New(stripwin.Taskbar, events(stripwin.Taskbar))
	strips.float = stripwin.New(stripwin.Float, events(stripwin.Float))
	var saved windowGeometry
	if safety.ReadJSON(s.floatPositionPath(), &saved) == nil && (saved.X != 0 || saved.Y != 0) {
		strips.float.SetPosition(saved.X, saved.Y)
	}
	s.mu.Lock()
	s.strips = strips
	s.mu.Unlock()
	s.engine.Sampler.OnMonitorChange(func(monitor.Snapshot) { s.drawStrips(false) })
	s.applyStrips(s.appearance())
}

func (s *Service) closeMonitorStrips() {
	s.mu.Lock()
	strips, _ := s.strips.(*monitorStrips)
	s.strips = nil
	s.mu.Unlock()
	if strips != nil {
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
	demand := s.engine.Sampler.Demand()
	allowed := layoutCfg.Enabled && (layoutCfg.ShowWhileWindowOpen || !demand.WindowVisible)
	// One place at a time; the capsule also stands in when the taskbar strip cannot attach.
	showTaskbar := allowed && prefs.Taskbar
	showFloat := allowed && ((prefs.StatusBar && !prefs.Taskbar) || (prefs.Taskbar && !strips.taskbar.Env().Attached))
	strips.taskbar.SetLeftSide(prefs.TaskbarSide == "left")
	strips.taskbar.SetVisible(showTaskbar)
	strips.float.SetVisible(showFloat)
	demand.StatusBarVisible = showTaskbar || showFloat
	s.engine.Sampler.SetDemand(demand)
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
	lines, snap := s.engine.Sampler.MonitorLines()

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
	anchor := application.PhysicalToDipRect(application.Rect{X: at.X, Y: at.Y, Width: at.W, Height: at.H})
	s.toggleCard(&anchor, false, metric)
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
