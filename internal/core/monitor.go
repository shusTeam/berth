package core

import (
	"context"
	"os"
	"sort"
	"time"

	"berth/internal/monitor"
	"berth/internal/telemetry"

	"github.com/shirou/gopsutil/v4/process"
)

type monitorState struct {
	sensors     func() monitor.Sensors
	onChange    func(monitor.Snapshot)
	lastKey     string
	self        *process.Process
	selfCPU     float64
	selfAt      time.Time
	selfUsage   monitor.SelfUsage
	overBudget  int
	topCPU      map[int32]float64
	topAt       time.Time
	power       func() PowerState
	devDebounce monitor.DevDebouncer
	devVisible  map[string]bool
}

// DevVisible 返回去抖后的开发类指标占列结果，供各绘制入口构造 Layout 时使用。
func (sc *SamplingCoordinator) DevVisible() map[string]bool {
	sc.mu.RLock()
	defer sc.mu.RUnlock()
	return sc.mon.devVisible
}

// SetSensorProvider lets a plugin supply GPU, temperature and fan readings.
// The provider must return cached values and never block.
func (sc *SamplingCoordinator) SetSensorProvider(read func() monitor.Sensors) {
	sc.mu.Lock()
	sc.mon.sensors = read
	sc.mu.Unlock()
}

// OnMonitorChange registers the one listener told when what a strip shows changed.
func (sc *SamplingCoordinator) OnMonitorChange(notify func(monitor.Snapshot)) {
	sc.mu.Lock()
	sc.mon.onChange = notify
	sc.mon.lastKey = ""
	sc.mu.Unlock()
}

func (sc *SamplingCoordinator) monitorLayout() monitor.Layout {
	sc.mu.RLock()
	defer sc.mu.RUnlock()
	return monitor.Layout{Rows: sc.layout.Rows, Enabled: sc.layout.EnabledMetrics, ShowLogo: sc.layout.ShowLogo, DevVisible: sc.mon.devVisible}
}

// MonitorSnapshot reads memory only: no scan, no child process.
func (sc *SamplingCoordinator) MonitorSnapshot() monitor.Snapshot {
	sc.mu.RLock()
	var s monitor.Snapshot
	if sc.vital.Timestamp > 0 {
		last := sc.vital
		s.SampledAt = time.Unix(last.Timestamp, 0).UTC().Format(time.RFC3339)
		s.CPUPercent, s.MemPercent = last.CPUPercent, last.MemPercent
		s.NetRxBps, s.NetTxBps = last.NetRecvBps, last.NetSentBps
		s.DiskReadBps, s.DiskWriteBps = last.DiskReadBps, last.DiskWriteBps
	}
	rt := sc.rtSnap
	read := sc.mon.sensors
	s.Self = sc.mon.selfUsage
	if sc.batteryPct != nil {
		v := *sc.batteryPct
		s.BatteryPercent = &v
	}
	s.BatteryCharging = sc.batteryCharging
	sc.mu.RUnlock()

	if rt != nil {
		s.DevKnown = true
		s.RunningServices = rt.RunningCount
		s.WildProcesses = len(rt.Unregistered)
		// Two outside programs sharing a port (Docker and its WSL relay) is
		// not the user's problem; only conflicts touching a project count.
		conflicts := map[int]bool{}
		for _, slot := range rt.PortListeners {
			if slot.Kind == "conflict" && slot.ProjectID != "" {
				conflicts[slot.Port] = true
			}
		}
		s.PortConflicts = len(conflicts)
		for _, service := range rt.ManagedServices {
			if service.ActionIssue != "" || service.Status == "Failed" || service.Status == "Error" {
				s.FailedServices++
			}
		}
	}
	_, _, _, free, minFree, _, _, _, _ := sc.FastCounts()
	s.MinFreeGB = minFree
	if free >= 0 {
		s.SSDFreeGB = &free
	}
	if read != nil {
		s.Sensors = read()
	}
	if sc.eng != nil && sc.eng.Actions != nil {
		activeCnt, avgPct, primaryTitle, pendingApprovals := sc.eng.Actions.ActiveSummary()
		s.ActiveTaskCount = activeCnt
		s.ActiveTaskPct = avgPct
		s.ActiveTaskTitle = primaryTitle
		s.PendingApprovals = pendingApprovals
	}
	thresholds := monitor.DefaultThresholds()
	if snap, _ := sc.eng.Config.Snapshot(); snap != nil {
		thresholds = thresholds.Merge(snap.Monitor)
	}
	monitor.Evaluate(&s, thresholds)
	sc.mu.Lock()
	sc.mon.devVisible = sc.mon.devDebounce.Update(s, time.Now())
	sc.mu.Unlock()
	return s
}

// MonitorLines is the two-row status text every surface draws.
func (sc *SamplingCoordinator) MonitorLines() ([2][]monitor.Segment, monitor.Snapshot) {
	s := sc.MonitorSnapshot()
	return sc.MonitorLinesFrom(s), s
}

func (sc *SamplingCoordinator) MonitorLinesFrom(s monitor.Snapshot) [2][]monitor.Segment {
	return sc.monitorLayout().Lines(s)
}

func (sc *SamplingCoordinator) notifyMonitor() {
	sc.notifyMonitorWith(sc.MonitorSnapshot())
}

func (sc *SamplingCoordinator) notifyMonitorWith(s monitor.Snapshot) {
	lines := sc.MonitorLinesFrom(s)
	key := monitor.JoinSegments(lines[0]) + "\n" + monitor.JoinSegments(lines[1]) + "\n" + string(s.Overall)
	for _, row := range lines {
		for _, segment := range row {
			key += string(segment.Level[0])
		}
	}
	sc.mu.Lock()
	notify := sc.mon.onChange
	changed := notify != nil && sc.mon.lastKey != key
	if changed {
		sc.mon.lastKey = key
	}
	sc.mu.Unlock()
	if changed {
		notify(s)
	}
}

// RefreshMonitor invalidates monitor draw caches and pushes updated readings after threshold or layout edits.
func (sc *SamplingCoordinator) RefreshMonitor() {
	sc.mu.Lock()
	sc.lastTrayText = "\x00"
	sc.mon.lastKey = ""
	sc.mu.Unlock()
	sc.pushTrayLabel()
	sc.notifyMonitor()
}

// sampleSelf tracks Berth's own cost and drops to the slowest sampling tier
// after it stayed over budget for a while.
func (sc *SamplingCoordinator) sampleSelf(now time.Time, budgetPct float64) {
	sc.mu.Lock()
	defer sc.mu.Unlock()
	if sc.mon.self == nil {
		sc.mon.self, _ = process.NewProcess(int32(os.Getpid()))
	}
	if sc.mon.self == nil {
		return
	}
	times, err := sc.mon.self.Times()
	if err != nil {
		return
	}
	total := times.User + times.System
	if !sc.mon.selfAt.IsZero() {
		if dt := now.Sub(sc.mon.selfAt).Seconds(); dt > 0 {
			sc.mon.selfUsage.CPUPercent = (total - sc.mon.selfCPU) / dt * 100
		}
	}
	sc.mon.selfCPU, sc.mon.selfAt = total, now
	if mem, err := sc.mon.self.MemoryInfo(); err == nil && mem != nil {
		sc.mon.selfUsage.MemMB = float64(mem.RSS) / (1024 * 1024)
	}
	if budgetPct > 0 && sc.mon.selfUsage.CPUPercent > budgetPct {
		sc.mon.overBudget++
	} else if sc.mon.overBudget > 0 {
		sc.mon.overBudget--
	}
	sc.mon.selfUsage.Throttled = sc.mon.overBudget >= 15
}

// TopProcesses is on demand only: it walks every process, so callers ask for
// it while a card or the process page is open.
func (sc *SamplingCoordinator) TopProcesses(ctx context.Context, limit int) (out []monitor.TopProcess) {
	ctx, span := sc.eng.Telemetry.StartFlowIfActive(ctx, "采集设备监视")
	var retErr error
	defer func() {
		if span != nil && span.IsRecording() {
			telemetry.EndSpan(span, retErr)
		} else if retErr != nil && sc.eng != nil && sc.eng.Telemetry != nil {
			_, errSpan := sc.eng.Telemetry.StartFlow(context.Background(), "采集设备监视")
			telemetry.EndSpan(errSpan, retErr)
		}
	}()
	procs, err := sc.eng.listProcesses(ctx)
	if err != nil {
		retErr = err
		return nil
	}
	now := time.Now()
	sc.mu.Lock()
	previous, at := sc.mon.topCPU, sc.mon.topAt
	sc.mu.Unlock()
	dt := now.Sub(at).Seconds()
	current := make(map[int32]float64, len(procs))
	for _, p := range procs {
		times, err := p.TimesWithContext(ctx)
		if err != nil {
			continue
		}
		total := times.User + times.System
		current[p.Pid] = total
		before, seen := previous[p.Pid]
		if !seen || dt <= 0 || dt > 30 || total < before {
			continue
		}
		pct := (total - before) / dt * 100
		if pct < 0.5 {
			continue
		}
		out = append(out, monitor.TopProcess{PID: p.Pid, CPUPercent: pct})
	}
	sc.mu.Lock()
	sc.mon.topCPU, sc.mon.topAt = current, now
	sc.mu.Unlock()
	sort.Slice(out, func(i, j int) bool { return out[i].CPUPercent > out[j].CPUPercent })
	if len(out) > limit {
		out = out[:limit]
	}
	for index := range out {
		if p, err := process.NewProcessWithContext(ctx, out[index].PID); err == nil {
			out[index].Name, _ = p.NameWithContext(ctx)
			if mem, err := p.MemoryInfoWithContext(ctx); err == nil && mem != nil {
				out[index].MemMB = float64(mem.RSS) / (1024 * 1024)
			}
			if sc.eng.Projects != nil {
				cwd, _ := p.CwdWithContext(ctx)
				if cwd == "" {
					cwd, _ = p.ExeWithContext(ctx)
				}
				pid, pname, _, _ := sc.eng.Projects.ResolvePathAttribution(cwd)
				out[index].ProjectID = pid
				out[index].ProjectName = pname
			}
		}
	}
	sc.attachTopCulprits(out)
	return out
}

// MonitorView is what IPC, CLI and the card read.
type MonitorView struct {
	monitor.Snapshot
	Lines  [2][]monitor.Segment `json:"lines"`
	Trends []VitalTrendPoint    `json:"trends,omitempty"`
}

func (e *Engine) MonitorView(ctx context.Context, top int) MonitorView {
	e.Sampler.ensureVitals()
	lines, snap := e.Sampler.MonitorLines()
	view := MonitorView{Snapshot: snap, Lines: lines}
	if top > 0 {
		view.Top = e.Sampler.TopProcesses(ctx, min(top, 20))
		view.Trends = e.Sampler.recentTrends()
	}
	return view
}

// ensureVitals samples once when the loop is idle and the last point is stale,
// so a CLI read never returns an old or empty snapshot.
func (sc *SamplingCoordinator) ensureVitals() {
	sc.mu.RLock()
	stale := time.Since(sc.lastVitalTs) > 3*time.Second
	sc.mu.RUnlock()
	if !stale {
		return
	}
	sc.sampleVitalOnce()
	time.Sleep(250 * time.Millisecond)
	sc.sampleVitalOnce()
}

// PowerState is what the desktop layer knows about the session.
type PowerState struct {
	// Locked: the session is locked or the display is off; nobody is looking.
	Locked bool
	// Saver: on battery or in the system's power saving mode.
	Saver bool
}

// SetPowerProbe registers a cheap, non-blocking probe of the session state.
func (sc *SamplingCoordinator) SetPowerProbe(probe func() PowerState) {
	sc.mu.Lock()
	sc.mon.power = probe
	sc.mu.Unlock()
}

// SampleEvery is how many two-second ticks one sample takes: 0 pauses
// sampling, 1 is the normal pace.
func SampleEvery(state PowerState, throttled bool) int {
	switch {
	case state.Locked:
		return 0
	case throttled:
		return 5
	case state.Saver:
		return 2
	}
	return 1
}

func (sc *SamplingCoordinator) sampleEvery() int {
	sc.mu.RLock()
	probe, throttled := sc.mon.power, sc.mon.selfUsage.Throttled
	sc.mu.RUnlock()
	var state PowerState
	if probe != nil {
		state = probe()
	}
	return SampleEvery(state, throttled)
}
