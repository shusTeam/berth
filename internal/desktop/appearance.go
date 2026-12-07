package desktop

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"berth/internal/i18n"
	"berth/internal/safety"
	"berth/internal/telemetry"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"go.opentelemetry.io/otel/attribute"
)

type Appearance struct {
	Accent      string `json:"accent"`
	TextSize    int    `json:"text_size"`
	Blur        int    `json:"blur"`
	Veil        int    `json:"veil"`
	Sidebar     int    `json:"sidebar"`
	Collapsed   bool   `json:"collapsed"`
	CompactRows bool   `json:"compact_rows"`
	Pinned      bool   `json:"pinned"`
	StatusBar   bool   `json:"status_bar"`
	Wallpaper   string `json:"wallpaper"`
	// Taskbar shows the monitor strip on the Windows taskbar; StatusBar is the
	// floating capsule. TaskbarSide is "tray" or "left".
	Taskbar     bool   `json:"taskbar"`
	TaskbarSide string `json:"taskbar_side"`
	StripBars   bool   `json:"strip_bars"`
	// StripRows is 1 or 2: the taskbar strip on one line or on two.
	StripRows int `json:"strip_rows"`
	// StripMono keeps the macOS menu bar text in one colour even over a threshold.
	StripMono bool `json:"strip_mono"`
	// Locale selects the UI language: "system" | "zh-CN" | "en-US".
	Locale              string `json:"locale"`
	RenderTier          string `json:"render_tier,omitempty"`
	EffectiveRenderTier string `json:"effective_render_tier,omitempty"`
}

type StripStatus struct {
	Supported       bool   `json:"supported"`
	TaskbarAttached bool   `json:"taskbar_attached"`
	Reason          string `json:"reason,omitempty"`
}

type windowGeometry struct{ X, Y, Width, Height int }

func defaultAppearance() Appearance {
	return Appearance{TextSize: 100, Veil: 76, Sidebar: 199, Taskbar: true, TaskbarSide: "tray", StripBars: true, StripRows: 2, Locale: i18n.PrefSystem}
}

var accentColor = regexp.MustCompile("^#[0-9A-Fa-f]{6}$")

func (s *Service) appearancePath() string {
	return filepath.Join(s.engine.DataDir, "state", "appearance.json")
}
func (s *Service) wallpaperPath() string {
	return filepath.Join(s.engine.DataDir, "state", "wallpaper")
}

func (s *Service) appearance() Appearance {
	s.appearanceMu.RLock()
	if s.appearanceLoaded {
		cached := s.appearanceCache
		s.appearanceMu.RUnlock()
		return cached
	}
	s.appearanceMu.RUnlock()

	prefs := defaultAppearance()
	err := safety.ReadJSON(s.appearancePath(), &prefs)
	if prefs.StripRows == 0 {
		prefs.StripRows = 2
	}
	if prefs.Taskbar {
		prefs.StatusBar = false
	}
	if prefs.TaskbarSide == "" {
		prefs.TaskbarSide = "tray"
	}
	prefs.Locale = i18n.NormalizePref(prefs.Locale)
	if err != nil || !validAppearance(prefs) {
		prefs = defaultAppearance()
	}

	s.appearanceMu.Lock()
	if !s.appearanceLoaded {
		s.appearanceCache = prefs
		s.appearanceLoaded = true
	} else {
		prefs = s.appearanceCache
	}
	s.appearanceMu.Unlock()
	return prefs
}

func validAppearance(prefs Appearance) bool {
	loc := prefs.Locale
	validLocale := loc == "" || loc == i18n.PrefSystem || loc == i18n.LocaleZhCN || loc == i18n.LocaleEnUS
	return validLocale && (prefs.RenderTier == "" || validRenderTier(prefs.RenderTier)) &&
		(prefs.EffectiveRenderTier == "" || prefs.EffectiveRenderTier == "high" || prefs.EffectiveRenderTier == "low") &&
		(prefs.Accent == "" || accentColor.MatchString(prefs.Accent)) &&
		(prefs.TextSize == 90 || prefs.TextSize == 100 || prefs.TextSize == 110 || prefs.TextSize == 120) &&
		prefs.Blur >= 0 && prefs.Blur <= 31 && prefs.Veil >= 35 && prefs.Veil <= 100 &&
		prefs.Sidebar >= 149 && prefs.Sidebar <= 319 && prefs.Sidebar%2 == 1 &&
		(prefs.TaskbarSide == "tray" || prefs.TaskbarSide == "left") && (prefs.StripRows == 1 || prefs.StripRows == 2)
}

func (s *Service) GetAppearance() Appearance {
	prefs := s.appearance()
	prefs.EffectiveRenderTier = s.effectiveRenderTier()
	raw, err := os.ReadFile(s.wallpaperPath())
	if err == nil && len(raw) > 0 && len(raw) <= 16<<20 {
		mime := http.DetectContentType(raw)
		if mime == "image/png" || mime == "image/jpeg" || mime == "image/gif" || mime == "image/webp" {
			prefs.Wallpaper = "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(raw)
		}
	}
	return prefs
}

func (s *Service) updateAppearance(flow string, mutate func(cur Appearance) Appearance) (err error) {
	ctx, span := s.startFlow(context.Background(), flow)
	defer func() { telemetry.EndSpan(span, err) }()

	s.appearanceWriteMu.Lock()
	cur := s.appearance()
	next := mutate(cur)
	if strings.TrimSpace(next.Locale) == "" {
		next.Locale = cur.Locale
	} else {
		next.Locale = i18n.NormalizePref(next.Locale)
	}
	prevLocale := i18n.CurrentLocale()
	prevPref := i18n.CurrentPref()
	if wErr := s.writeAppearance(next); wErr != nil {
		s.appearanceWriteMu.Unlock()
		if s.engine != nil && s.engine.Telemetry != nil {
			s.engine.Telemetry.Audit(ctx, flow, "saved", "main", "error", nil)
		}
		return wErr
	}
	saved := s.appearance()
	resolvedLocale := i18n.SetPref(saved.Locale)
	localeChanged := prevPref != saved.Locale || prevLocale != resolvedLocale
	// Emit inside appearanceWriteMu so event ordering matches committed state on disk.
	s.emitAlways("appearance:changed", saved)
	if localeChanged {
		s.emitAlways("locale:changed", map[string]any{
			"pref":      i18n.CurrentPref(),
			"effective": i18n.CurrentLocale(),
		})
	}
	s.appearanceWriteMu.Unlock()

	if span != nil {
		span.SetAttributes(attribute.Bool("window.pinned", saved.Pinned), attribute.Int("window.text_size", saved.TextSize))
	}
	s.applyAppearance(saved)
	if cur.RenderTier != saved.RenderTier {
		tier := s.effectiveRenderTier()
		s.appearanceMu.Lock()
		s.lastEffectiveRenderTier = tier
		s.appearanceMu.Unlock()
		s.syncWindowRenderTier()
	}
	if localeChanged {
		s.runLocaleSideEffects()
	}
	if s.engine != nil && s.engine.Telemetry != nil {
		s.engine.Telemetry.Audit(ctx, flow, "saved", "main", "ok", map[string]string{
			"pinned":    strconv.FormatBool(saved.Pinned),
			"text_size": strconv.Itoa(saved.TextSize),
			"locale":    saved.Locale,
		})
	}
	return nil
}

func (s *Service) SaveAppearance(prefs Appearance) error {
	return s.updateAppearance("保存窗口外观", func(cur Appearance) Appearance {
		if strings.TrimSpace(prefs.Locale) == "" {
			prefs.Locale = cur.Locale
		}
		if prefs.RenderTier == "" {
			prefs.RenderTier = cur.RenderTier
		}
		return prefs
	})
}

// SyncLocaleFromAppearance loads persisted locale into internal/i18n.
func (s *Service) SyncLocaleFromAppearance() string {
	return i18n.SetPref(s.appearance().Locale)
}

// SetOnLocaleChange registers a hook invoked whenever UI locale preference changes.
func (s *Service) SetOnLocaleChange(cb func()) {
	s.mu.Lock()
	s.onLocaleChange = cb
	s.mu.Unlock()
}

// GetLocale returns both stored preference ("system"|"zh-CN"|"en-US") and effective locale.
func (s *Service) GetLocale() map[string]string {
	pref := i18n.NormalizePref(s.appearance().Locale)
	effective := i18n.SetPref(pref)
	return map[string]string{
		"pref":      pref,
		"effective": effective,
	}
}

// SetLocale updates only the locale preference in appearance.json and notifies all windows/menus.
func (s *Service) SetLocale(pref string) error {
	norm := i18n.NormalizePref(pref)
	return s.updateAppearance("切换界面语言", func(cur Appearance) Appearance {
		cur.Locale = norm
		return cur
	})
}

func (s *Service) runLocaleSideEffects() {
	s.refreshLocalizedSurfaces()
	s.mu.RLock()
	cb := s.onLocaleChange
	s.mu.RUnlock()
	if cb != nil {
		cb()
	}
}

func (s *Service) writeAppearance(prefs Appearance) error {
	prefs.Wallpaper = ""
	prefs.Locale = i18n.NormalizePref(prefs.Locale)
	if prefs.Taskbar {
		prefs.StatusBar = false
	}
	if !validAppearance(prefs) {
		return safety.NewInvalidError("外观参数超出支持范围")
	}
	prefs.EffectiveRenderTier = ""
	if err := safety.WriteJSONAtomic(s.appearancePath(), prefs); err != nil {
		return err
	}
	s.appearanceMu.Lock()
	s.appearanceCache = prefs
	s.appearanceLoaded = true
	s.appearanceMu.Unlock()
	return nil
}

type wallpaperBackup struct {
	Path    string
	Before  []byte
	Existed bool
}

func init() {
	safety.RegisterReplayer("wallpaper_replace", func(_ context.Context, raw json.RawMessage) error {
		var backup wallpaperBackup
		if err := json.Unmarshal(raw, &backup); err != nil {
			return err
		}
		return restoreWallpaper(backup)
	})
}

func restoreWallpaper(backup wallpaperBackup) error {
	if backup.Existed {
		return safety.WriteFileAtomic(backup.Path, backup.Before, 0o600)
	}
	if _, err := os.Stat(backup.Path); os.IsNotExist(err) {
		return nil
	}
	return safety.MoveToTrash(backup.Path, safety.ConfirmToken{Confirmed: true})
}

func wallpaperDimensions(raw []byte, mime string) (width, height int) {
	if mime != "image/webp" {
		info, _, err := image.DecodeConfig(bytes.NewReader(raw))
		if err == nil {
			return info.Width, info.Height
		}
		return 0, 0
	}
	if len(raw) < 30 || int64(binary.LittleEndian.Uint32(raw[4:8]))+8 != int64(len(raw)) {
		return 0, 0
	}
	switch string(raw[12:16]) {
	case "VP8X":
		return 1 + int(raw[24]) + int(raw[25])<<8 + int(raw[26])<<16, 1 + int(raw[27]) + int(raw[28])<<8 + int(raw[29])<<16
	case "VP8L":
		if raw[20] != 0x2f {
			return 0, 0
		}
		bits := binary.LittleEndian.Uint32(raw[21:25])
		return 1 + int(bits&0x3fff), 1 + int((bits>>14)&0x3fff)
	case "VP8 ":
		if raw[23] != 0x9d || raw[24] != 0x01 || raw[25] != 0x2a {
			return 0, 0
		}
		return int(binary.LittleEndian.Uint16(raw[26:28]) & 0x3fff), int(binary.LittleEndian.Uint16(raw[28:30]) & 0x3fff)
	}
	return 0, 0
}

func (s *Service) SetWallpaper(encoded string) (dataURL string, err error) {
	if len(encoded) > base64.StdEncoding.EncodedLen(16<<20) {
		return "", safety.NewInvalidError("背景图片不能超过 16 MiB")
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return "", safety.NewInvalidError("图像数据无效")
	}
	mime := ""
	if len(raw) > 0 {
		mime = http.DetectContentType(raw)
		if mime != "image/png" && mime != "image/jpeg" && mime != "image/gif" && mime != "image/webp" {
			return "", safety.NewInvalidError("请选择 PNG、JPEG、GIF 或 WebP")
		}
		width, height := wallpaperDimensions(raw, mime)
		if width <= 0 || height <= 0 || int64(width)*int64(height) > 40_000_000 {
			return "", safety.NewInvalidError("图片损坏或尺寸过大")
		}

	}
	target := s.wallpaperPath()
	before, err := os.ReadFile(target)
	if err != nil && !os.IsNotExist(err) {
		return "", err
	}
	if encoded == "" && os.IsNotExist(err) {
		return "", nil
	}
	backup := wallpaperBackup{Path: target, Before: before, Existed: err == nil}
	ctx, span := s.startFlow(context.Background(), "设置窗口背景")
	defer func() { telemetry.EndSpan(span, err) }()
	tok := safety.ConfirmToken{Confirmed: true}
	_, jErr := safety.RunJournaled(ctx, s.engine.DataDir, "设置窗口背景", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind: "wallpaper_replace", Target: target, Summary: "更新本机背景", Payload: backup,
		Apply: func(context.Context) error {
			if len(raw) == 0 {
				return safety.MoveToTrash(target, tok)
			}
			return safety.WriteFileAtomic(target, raw, 0o600)
		},
		Rollback: func(context.Context) error { return restoreWallpaper(backup) },
	}})
	if jErr != nil {
		err = jErr
		return "", err
	}
	if mime == "" {
		return "", nil
	}
	return "data:" + mime + ";base64," + encoded, nil
}

func (s *Service) applyAppearance(prefs Appearance) {
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app != nil {
		application.InvokeSync(func() {
			s.mu.RLock()
			main := s.window
			s.mu.RUnlock()
			if main != nil {
				main.SetAlwaysOnTop(prefs.Pinned)
			}
		})
	}
	s.applyStrips(prefs)
}

func (s *Service) mainWindowGeometryPath() string {
	return filepath.Join(s.engine.DataDir, "state", "window-main.json")
}

func (s *Service) saveMainWindowGeometry(win *application.WebviewWindow) {
	if win == nil || !win.IsVisible() || win.IsMaximised() || win.IsFullscreen() || win.IsMinimised() {
		return
	}
	if s.isShellAnimating() {
		return
	}
	x, y := win.Position()
	width, height := win.Size()
	if width <= 0 || height <= 0 {
		return
	}
	geom := s.normalizeMainWindowGeometryForSave(x, y, width, height)
	_ = safety.WriteJSONAtomic(s.mainWindowGeometryPath(), geom)
}

func (s *Service) SetUpWindowAppearance(main *application.WebviewWindow) {
	for name, win := range map[string]*application.WebviewWindow{"main": main} {
		if win == nil {
			continue
		}
		s.attachWindowAppearance(win)
		path := filepath.Join(s.engine.DataDir, "state", "window-"+name+".json")
		save := func(*application.WindowEvent) {
			if name == "main" {
				s.saveMainWindowGeometry(win)
				return
			}
			if !win.IsVisible() || win.IsMaximised() || win.IsFullscreen() || win.IsMinimised() {
				return
			}
			x, y := win.Position()
			width, height := win.Size()
			_ = safety.WriteJSONAtomic(path, windowGeometry{X: x, Y: y, Width: width, Height: height})
		}
		var saveMu sync.Mutex
		var saveTimer *time.Timer
		scheduleSave := func(event *application.WindowEvent) {
			saveMu.Lock()
			defer saveMu.Unlock()
			if saveTimer != nil {
				saveTimer.Stop()
			}
			saveTimer = time.AfterFunc(330*time.Millisecond, func() { save(event) })
		}
		win.OnWindowEvent(events.Common.WindowDidMove, scheduleSave)
		win.OnWindowEvent(events.Common.WindowDidResize, scheduleSave)
		if name == "main" {
			syncMaxState := func(*application.WindowEvent) {
				maximised := win.IsMaximised() || win.IsFullscreen()
				if maximised {
					s.resetShellAccordionState()
					win.SetMinSize(mainWindowMinWidth, mainWindowMinHeight)
				}
				s.emitAlways("main-window:maximised", map[string]any{"maximised": maximised})
			}
			win.OnWindowEvent(events.Common.WindowMaximise, syncMaxState)
			win.OnWindowEvent(events.Common.WindowUnMaximise, syncMaxState)
			win.OnWindowEvent(events.Common.WindowRestore, syncMaxState)
			win.OnWindowEvent(events.Common.WindowFullscreen, syncMaxState)
			win.OnWindowEvent(events.Common.WindowUnFullscreen, syncMaxState)
		}
		var restored atomic.Bool
		win.OnWindowEvent(events.Common.WindowShow, func(*application.WindowEvent) {
			if !restored.CompareAndSwap(false, true) {
				return
			}
			var area windowGeometry
			if safety.ReadJSON(path, &area) != nil || area.Width <= 0 || area.Height <= 0 {
				if name != "main" {
					return
				}
				area.X, area.Y = win.Position()
				area.Width, area.Height = win.Size()
			}
			screen := application.ScreenNearestDipRect(application.Rect{X: area.X, Y: area.Y, Width: area.Width, Height: area.Height})
			if screen == nil {
				return
			}
			work := screen.WorkArea
			width := min(max(area.Width, mainWindowMinWidth), work.Width)
			height := min(max(area.Height, mainWindowMinHeight), work.Height)
			if name == "main" {
				win.SetMinSize(resolveMainWindowMinWidth(false, work.Width), mainWindowMinHeight)
				win.SetSize(width, height)
			}
			win.SetPosition(max(work.X, min(area.X, work.X+work.Width-width)), max(work.Y, min(area.Y, work.Y+work.Height-height)))
		})
	}
	main.SetAlwaysOnTop(s.appearance().Pinned)
}

// SetStripPlace puts the monitor strip on the taskbar (0), floating (1) or nowhere (2).
func (s *Service) SetStripPlace(place int) {
	_ = s.updateAppearance("切换监视条位置", func(cur Appearance) Appearance {
		cur.Taskbar, cur.StatusBar = place == 0, place == 1
		return cur
	})
}

type persistedTheme struct {
	Theme string `json:"theme"`
}

var (
	windowLightBG = application.NewRGB(244, 245, 247)
	windowDarkBG  = application.NewRGB(20, 22, 26)
)

func windowBackgroundForTheme(dark bool) application.RGBA {
	if dark {
		return windowDarkBG
	}
	return windowLightBG
}

func (s *Service) themePath() string {
	return filepath.Join(s.engine.DataDir, "state", "theme.json")
}

// InitialDarkTheme returns the persisted dark/light preference (falling back to OS preference).
func (s *Service) InitialDarkTheme() bool {
	s.mu.RLock()
	if s.themeLoaded {
		dark := s.themeDark
		s.mu.RUnlock()
		return dark
	}
	s.mu.RUnlock()

	dark := systemPrefersDark()
	var saved persistedTheme
	if safety.ReadJSON(s.themePath(), &saved) == nil {
		switch saved.Theme {
		case "dark":
			dark = true
		case "light":
			dark = false
		}
	}

	s.mu.Lock()
	if !s.themeLoaded {
		s.themeDark = dark
		s.themeLoaded = true
	} else {
		dark = s.themeDark
	}
	s.mu.Unlock()
	return dark
}

// WindowBackgroundColour returns the matching native WebView backdrop for the active theme.
func (s *Service) WindowBackgroundColour() application.RGBA {
	return windowBackgroundForTheme(s.InitialDarkTheme())
}

// SetWindowTheme syncs the frontend's effective theme ("dark" | "light") to persisted state,
// WebView backgrounds, and native Windows 11 DWM frame attributes across all open windows.
func (s *Service) SetWindowTheme(theme string) {
	if theme != "dark" && theme != "light" {
		return
	}
	dark := theme == "dark"
	s.mu.Lock()
	s.themeDark = dark
	s.themeLoaded = true
	s.mu.Unlock()

	_ = safety.WriteJSONAtomic(s.themePath(), persistedTheme{Theme: theme})

	s.syncNativeAppearance("theme:changed")
}

func validRenderTier(tier string) bool {
	return tier == "auto" || tier == "high" || tier == "low"
}

func resolveRenderTier(tier string, onSaver bool) string {
	if tier == "low" || (tier != "high" && onSaver) {
		return "low"
	}
	return "high"
}

var powerStateFn = powerState

func (s *Service) effectiveRenderTier() string {
	tier := s.appearance().RenderTier
	return resolveRenderTier(tier, (tier == "" || tier == "auto") && powerStateFn().Saver)
}

func (s *Service) checkPowerRenderTier() bool {
	tier := s.effectiveRenderTier()
	s.appearanceMu.Lock()
	prev := s.lastEffectiveRenderTier
	if prev == "" {
		s.lastEffectiveRenderTier = tier
		s.appearanceMu.Unlock()
		return false
	}
	if prev == tier {
		s.appearanceMu.Unlock()
		return false
	}
	s.lastEffectiveRenderTier = tier
	s.appearanceMu.Unlock()
	s.syncWindowRenderTier()
	return true
}

func (s *Service) SetWindowRenderTier(tier string) error {
	if !validRenderTier(tier) {
		return safety.NewInvalidError("渲染档必须为 auto、high 或 low")
	}
	return s.updateAppearance("切换窗口渲染档", func(cur Appearance) Appearance {
		cur.RenderTier = tier
		return cur
	})
}

func (s *Service) applyNativeAppearance(win *application.WebviewWindow, dark bool, tier string) {
	win.SetBackgroundColour(windowBackgroundForTheme(dark))
	ApplyWindowAppearance(win, dark, tier)
}

func (s *Service) attachWindowAppearance(win *application.WebviewWindow) {
	apply := func() {
		tier := s.effectiveRenderTier()
		s.appearanceMu.Lock()
		prev := s.lastEffectiveRenderTier
		changed := prev != "" && prev != tier
		s.lastEffectiveRenderTier = tier
		s.appearanceMu.Unlock()
		s.applyNativeAppearance(win, s.InitialDarkTheme(), tier)
		if changed {
			s.syncWindowRenderTier()
			return
		}
		s.emitAlways("appearance:render_tier", map[string]string{"render_tier": s.appearance().RenderTier, "effective": tier})
	}
	win.OnWindowEvent(events.Common.WindowShow, func(*application.WindowEvent) { apply() })
	apply()
}

func (s *Service) syncWindowRenderTier() {
	s.syncNativeAppearance("appearance:render_tier")
}

func (s *Service) syncNativeAppearance(event string) {
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app == nil || s.IsQuitting() {
		return
	}
	application.InvokeSync(func() {
		dark, tier := s.InitialDarkTheme(), s.effectiveRenderTier()
		s.appearanceMu.Lock()
		s.lastEffectiveRenderTier = tier
		s.appearanceMu.Unlock()
		s.mu.RLock()
		mainWin := s.window
		popWin := s.popover
		s.mu.RUnlock()

		var targets []*application.WebviewWindow
		if mainWin != nil {
			targets = append(targets, mainWin)
		}
		if popWin != nil {
			targets = append(targets, popWin)
		}
		regMu.Lock()
		for _, tool := range toolWindows {
			if tool != nil && !tool.closing && tool.window != nil {
				targets = append(targets, tool.window)
			}
		}
		regMu.Unlock()

		for _, win := range targets {
			s.applyNativeAppearance(win, dark, tier)
		}
		if event == "appearance:render_tier" {
			s.emitAlways(event, map[string]string{"render_tier": s.appearance().RenderTier, "effective": tier})
		} else {
			theme := "light"
			if dark {
				theme = "dark"
			}
			s.emitAlways(event, map[string]string{"theme": theme})
		}
	})
}
