package desktop

import (
	"context"
	"encoding/json"
	"hash/fnv"
	"sync"
	"time"

	"berth/internal/actionrun"
	"berth/internal/sshbroker"
	"berth/internal/supervisor"
	bsync "berth/internal/sync"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// Windows are created on first use: a tray-only start holds no web view until opened,
// and the popover web view stays hidden in memory for instant zero-flash reopening.
type lazyWindows struct {
	mu            sync.Mutex
	newMain       func() *application.WebviewWindow
	newCard       func() *application.WebviewWindow
	pushed        map[string]uint64
	lastFocusHide time.Time
	lastAnchor    *application.Rect
	lastBelow     bool
}

const (
	popoverWidth          = 405
	popoverMinHeight      = 215
	popoverMaxHeight      = 561
	popoverFocusDebounce  = 280 * time.Millisecond
	popoverResizeDeadband = 3
)

func (s *Service) AttachWails(app *application.App, newMain, newCard func() *application.WebviewWindow) {
	s.mu.Lock()
	s.app = app
	s.mu.Unlock()
	s.lazy.newMain, s.lazy.newCard = newMain, newCard
	s.lazy.pushed = map[string]uint64{}
	s.engine.Actions.SetOnChange(s.actionChanged)
	s.engine.Actions.SetOnLog(func(runID string, line actionrun.LogLine) {
		s.emitAlways("job:log", map[string]any{"run_id": runID, "stream": line.Stream, "text": line.Text})
	})
	s.engine.Sync.SetOnAuthChange(func(auth bsync.GitHubDeviceAuth) {
		s.emitAlways("auth:changed", auth)
	})
	s.engine.SSH.SetOnProbesChange(func(probes map[string]sshbroker.HostProbeSnapshot) {
		s.emit("ssh:probes", probes)
	})
	s.engine.SSH.SetOnStatefulOutput(func(hostID, text string) {
		s.emitAlways("ssh-stateful:output", map[string]any{"host_id": hostID, "text": text})
	})
	s.engine.Sampler.OnWorkspaceInvalidated(func(scopes []string) {
		if s.engine.Sampler.Demand().WindowVisible {
			s.emitAlways("workspace:invalidated", scopes)
		}
	})
	go s.pushLoop()
}

func (s *Service) mainWindow() *application.WebviewWindow {
	s.lazy.mu.Lock()
	defer s.lazy.mu.Unlock()
	s.mu.RLock()
	win := s.window
	s.mu.RUnlock()
	if win != nil || s.lazy.newMain == nil {
		return win
	}
	win = s.lazy.newMain()
	win.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		if !s.IsQuitting() {
			e.Cancel()
			go s.closeMainWindow("system")
		}
	})
	s.mu.Lock()
	s.window = win
	s.mu.Unlock()
	s.SetUpWindowAppearance(win)
	attachFramelessResizeSync(win)
	s.attachWindowDWM(win)
	return win
}

func (s *Service) cardWindow() *application.WebviewWindow {
	s.lazy.mu.Lock()
	defer s.lazy.mu.Unlock()
	s.mu.RLock()
	card := s.popover
	s.mu.RUnlock()
	if card != nil || s.lazy.newCard == nil || s.IsQuitting() {
		return card
	}
	card = s.lazy.newCard()
	created := card
	card.RegisterHook(events.Common.WindowLostFocus, func(*application.WindowEvent) { s.hidePopover(true) })
	card.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		if !s.IsQuitting() {
			e.Cancel()
			s.hidePopover(false)
			return
		}
		s.mu.Lock()
		if s.popover == created {
			s.popover = nil
		}
		s.mu.Unlock()
		dem := s.engine.Sampler.Demand()
		if dem.PopoverVisible {
			dem.PopoverVisible = false
			s.engine.Sampler.SetDemand(dem)
		}
	})
	s.mu.Lock()
	s.popover = card
	s.mu.Unlock()
	s.attachWindowDWM(card)
	return card
}

// HidePopover hides the popover card and stops its on-demand sampling while keeping
// the WebView warm for instant zero-flash reopening.
func (s *Service) HidePopover() {
	s.hidePopover(false)
}

func (s *Service) hidePopover(fromFocusLoss bool) {
	s.mu.RLock()
	card := s.popover
	s.mu.RUnlock()
	dem := s.engine.Sampler.Demand()
	wasOpen := dem.PopoverVisible
	if card != nil {
		card.Hide()
	}
	if dem.PopoverVisible {
		dem.PopoverVisible = false
		s.engine.Sampler.SetDemand(dem)
	}
	if fromFocusLoss && wasOpen {
		s.lazy.mu.Lock()
		s.lazy.lastFocusHide = time.Now()
		s.lazy.mu.Unlock()
	}
}

func clampPopoverHeight(contentHeight int) int {
	h := max(popoverMinHeight, min(popoverMaxHeight, contentHeight))
	if h%2 == 0 {
		h++
	}
	return min(popoverMaxHeight, h)
}

func (s *Service) computePopoverPosition(anchor *application.Rect, below bool, pw, ph int) (int, int, bool) {
	var screen *application.Screen
	x, y := 0, 0
	if anchor != nil {
		screen = application.ScreenNearestDipRect(*anchor)
		x, y = anchor.X+anchor.Width-pw, anchor.Y-ph-5
		if below || (screen != nil && y < screen.WorkArea.Y) {
			y = anchor.Y + anchor.Height + 5
		}
	} else {
		s.mu.RLock()
		app := s.app
		s.mu.RUnlock()
		if app == nil {
			return 0, 0, false
		}
		screen = app.Screen.GetPrimary()
		if screen != nil {
			x, y = screen.WorkArea.X+screen.WorkArea.Width-pw-11, screen.WorkArea.Y+screen.WorkArea.Height-ph-11
		}
	}
	if screen != nil {
		work := screen.WorkArea
		x = max(work.X, min(x, work.X+work.Width-pw))
		y = max(work.Y, min(y, work.Y+work.Height-ph))
	}
	return x, y, true
}

// ResizePopover dynamically adjusts the popover window height to match its rendered
// content and re-anchors it so its edge stays flush against the taskbar/tray.
func (s *Service) ResizePopover(contentHeight int) {
	targetH := clampPopoverHeight(contentHeight)
	s.mu.RLock()
	card := s.popover
	app := s.app
	s.mu.RUnlock()
	if card == nil || app == nil || s.IsQuitting() {
		return
	}
	application.InvokeSync(func() {
		s.mu.RLock()
		cur := s.popover
		s.mu.RUnlock()
		if cur == nil || s.IsQuitting() {
			return
		}
		curW, curH := cur.Size()
		diff := curH - targetH
		if diff < 0 {
			diff = -diff
		}
		if curW == popoverWidth && diff < popoverResizeDeadband {
			return
		}
		cur.SetSize(popoverWidth, targetH)

		s.lazy.mu.Lock()
		var anchorCopy *application.Rect
		if s.lazy.lastAnchor != nil {
			rect := *s.lazy.lastAnchor
			anchorCopy = &rect
		}
		below := s.lazy.lastBelow
		s.lazy.mu.Unlock()

		if x, y, ok := s.computePopoverPosition(anchorCopy, below, popoverWidth, targetH); ok {
			cur.SetPosition(x, y)
		}
	})
}

// ToggleCard shows the monitor card beside anchor (DIP), or hides it. With no
// anchor the card goes to the bottom right of the primary work area.
func (s *Service) ToggleCard(anchor *application.Rect) { s.toggleCard(anchor, false, "") }

// ToggleCardBelow opens the card under anchor, as a menu bar item needs.
func (s *Service) ToggleCardBelow(anchor application.Rect) { s.toggleCard(&anchor, true, "") }

func (s *Service) toggleCard(anchor *application.Rect, below bool, metric string) {
	s.mu.RLock()
	open := s.popover != nil && s.engine.Sampler.Demand().PopoverVisible
	s.mu.RUnlock()
	if open {
		if metric != "" {
			s.emitAlways("tray:focus", metric)
			return
		}
		s.HidePopover()
		return
	}
	s.lazy.mu.Lock()
	recentlyHidden := !s.lazy.lastFocusHide.IsZero() && time.Since(s.lazy.lastFocusHide) < popoverFocusDebounce
	if recentlyHidden {
		s.lazy.lastFocusHide = time.Time{}
	}
	s.lazy.mu.Unlock()
	if recentlyHidden {
		return
	}

	card := s.cardWindow()
	if card == nil {
		return
	}
	s.lazy.mu.Lock()
	if anchor != nil {
		rect := *anchor
		s.lazy.lastAnchor = &rect
	} else {
		s.lazy.lastAnchor = nil
	}
	s.lazy.lastBelow = below
	s.lazy.mu.Unlock()

	pw, ph := card.Size()
	if pw <= 0 {
		pw = popoverWidth
	}
	if x, y, ok := s.computePopoverPosition(anchor, below, pw, ph); ok {
		card.SetPosition(x, y)
	}
	dem := s.engine.Sampler.Demand()
	dem.PopoverVisible = true
	s.engine.Sampler.SetDemand(dem)
	card.Show()
	card.Focus()
	s.emitAlways("tray:focus", metric)
	s.emitAlways("monitor:changed", s.engine.MonitorView(context.Background(), 5))
	s.emitAlways("card:changed", s.engine.Sampler.TraySnapshot(context.Background()))
}

func (s *Service) emit(name string, payload any) {
	s.mu.RLock()
	app := s.app
	listening := s.window != nil || s.popover != nil
	s.mu.RUnlock()
	if app == nil || !listening {
		return
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	sum := fnv.New64a()
	_, _ = sum.Write(raw)
	s.lazy.mu.Lock()
	same := s.lazy.pushed[name] == sum.Sum64()
	s.lazy.pushed[name] = sum.Sum64()
	s.lazy.mu.Unlock()
	if !same {
		app.Event.Emit(name, payload)
	}
}

func (s *Service) emitMonitor() {
	dem := s.engine.Sampler.Demand()
	if !dem.WindowVisible && !dem.PopoverVisible {
		return
	}
	top := 0
	if dem.PopoverVisible {
		top = 5
	}
	s.emit("monitor:changed", s.engine.MonitorView(context.Background(), top))
}

// pushLoop replaces the timers the web views used to run: a fast 750ms TCP
// listener pulse lights up newly opened ports sub-second, while full runtime
// attribution runs immediately on port transitions and at steady cadence.
func (s *Service) pushLoop() {
	ticker := time.NewTicker(750 * time.Millisecond)
	defer ticker.Stop()
	var lastPortSig uint64
	var hasPortSig bool
	tick := 0
	for range ticker.C {
		if s.IsQuitting() {
			return
		}
		tick++
		dem := s.engine.Sampler.Demand()
		s.mu.RLock()
		taskManagerVisible := len(s.taskManagerOwners) != 0
		s.mu.RUnlock()
		if taskManagerVisible && tick%3 == 0 {
			if snapshot, err := s.GetTaskManager(); err == nil {
				s.emitAlways("tasks:changed", snapshot)
			}
		}
		if dem.PopoverVisible && tick%3 == 0 {
			s.emitMonitor()
			s.emit("card:changed", s.engine.Sampler.TraySnapshot(context.Background()))
		}
		if !dem.WindowVisible {
			s.pushWatchedLogs()
			continue
		}

		pausedRuntime := dem.ProcessPaused && dem.ActiveWorkspace == "machine"
		liveWorkspace := dem.ActiveWorkspace == "overview" || dem.ActiveWorkspace == "projects" || dem.ActiveWorkspace == "machine"

		portChanged := false
		if liveWorkspace && !pausedRuntime {
			pCtx, pCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			pulses, sig, err := s.engine.Supervisor.FastListeningPorts(pCtx)
			pCancel()
			if err == nil {
				if !hasPortSig || sig != lastPortSig {
					portChanged = hasPortSig
					lastPortSig = sig
					hasPortSig = true
					s.emit("ports:pulse", supervisor.PortPulseEvent{
						SampledAt: time.Now().UTC().Format(time.RFC3339),
						Ports:     pulses,
					})
				}
			}
		}

		if !portChanged && tick%3 != 0 {
			continue
		}

		if portChanged {
			s.engine.Supervisor.InvalidateContainerCache()
			s.engine.Sampler.Invalidate("runtime")
		}

		s.pushWatchedLogs()
		s.emit("header:changed", s.headerSummary())
		if pausedRuntime {
			continue
		}
		if liveWorkspace {
			s.emit("services:changed", s.GetServiceStates())
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			if snap, err := s.engine.Sampler.GetRuntime(ctx, portChanged); err == nil {
				s.emit("runtime:changed", snap)
				if portChanged {
					s.emit("header:changed", s.headerSummary())
				}
			}
			cancel()
		}
	}
}

// StartMonitorSurfaces brings up what shows the monitor without a web view:
// the taskbar strip and capsule on Windows, the menu bar item on macOS.
func (s *Service) StartMonitorSurfaces() {
	s.engine.Sampler.SetPowerProbe(powerState)
	s.startMonitorStrips()
}

// emitAlways sends an event that is a request, not state, so it is never deduplicated.
func (s *Service) emitAlways(name string, payload any) {
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app != nil {
		app.Event.Emit(name, payload)
	}
}
