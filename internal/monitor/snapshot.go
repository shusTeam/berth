// Package monitor holds the one device snapshot every Berth surface reads:
// taskbar strip, floating capsule, menu bar item, popover card and CLI.
package monitor

type Level string

const (
	LevelOK      Level = "ok"
	LevelWarn    Level = "warn"
	LevelDanger  Level = "danger"
	LevelInfo    Level = "info"
	LevelDim     Level = "dim"
	LevelUnknown Level = "unknown"
)

// Sensors are provided by plugins. A nil field means the value could not be read.
type Sensors struct {
	GPUName       string   `json:"gpu_name,omitempty"`
	GPUPercent    *float64 `json:"gpu_pct"`
	GPUMemUsedMB  *float64 `json:"gpu_mem_used_mb"`
	GPUMemTotalMB *float64 `json:"gpu_mem_total_mb"`
	GPUTempC      *float64 `json:"gpu_temp_c"`
	CPUTempC      *float64 `json:"cpu_temp_c"`
	FanRPM        *float64 `json:"fan_rpm"`
}

type TopProcess struct {
	PID         int32   `json:"pid"`
	Name        string  `json:"name"`
	ProjectID   string  `json:"project_id,omitempty"`
	ProjectName string  `json:"project_name,omitempty"`
	CPUPercent  float64 `json:"cpu_pct"`
	MemMB       float64 `json:"mem_mb"`
}

type SelfUsage struct {
	CPUPercent float64 `json:"cpu_pct"`
	MemMB      float64 `json:"mem_mb"`
	Throttled  bool    `json:"throttled"`
}

type Snapshot struct {
	SampledAt    string  `json:"sampled_at"`
	CPUPercent   float64 `json:"cpu_pct"`
	MemPercent   float64 `json:"mem_pct"`
	NetRxBps     float64 `json:"net_rx_bps"`
	NetTxBps     float64 `json:"net_tx_bps"`
	DiskReadBps  float64 `json:"disk_read_bps"`
	DiskWriteBps float64 `json:"disk_write_bps"`

	SSDFreeGB       *float64 `json:"ssd_free_gb"`
	MinFreeGB       float64  `json:"min_free_gb"`
	BatteryPercent  *float64 `json:"battery_pct"`
	BatteryCharging bool     `json:"battery_charging,omitempty"`

	// DevKnown is false until the first process and port scan has finished.
	DevKnown         bool   `json:"dev_known"`
	RunningServices  int    `json:"running_services"`
	FailedServices   int    `json:"failed_services"`
	WildProcesses    int    `json:"wild_processes"`
	PortConflicts    int    `json:"port_conflicts"`
	ActiveTaskCount  int    `json:"active_tasks"`
	ActiveTaskPct    int    `json:"active_task_pct"`
	ActiveTaskTitle  string `json:"active_task_title,omitempty"`
	PendingApprovals int    `json:"pending_approvals"`

	Sensors
	// Top is only sampled while a card or the process page asks for it.
	Top []TopProcess `json:"top,omitempty"`

	Levels  map[string]Level `json:"levels"`
	Overall Level            `json:"overall"`
	Self    SelfUsage        `json:"self"`
}

type Thresholds struct {
	CPUWarnPct       float64 `toml:"cpu_warn_pct,omitempty" json:"cpu_warn_pct,omitempty"`
	CPUDangerPct     float64 `toml:"cpu_danger_pct,omitempty" json:"cpu_danger_pct,omitempty"`
	MemWarnPct       float64 `toml:"mem_warn_pct,omitempty" json:"mem_warn_pct,omitempty"`
	MemDangerPct     float64 `toml:"mem_danger_pct,omitempty" json:"mem_danger_pct,omitempty"`
	TempWarnC        float64 `toml:"temp_warn_c,omitempty" json:"temp_warn_c,omitempty"`
	TempDangerC      float64 `toml:"temp_danger_c,omitempty" json:"temp_danger_c,omitempty"`
	GPUWarnPct       float64 `toml:"gpu_warn_pct,omitempty" json:"gpu_warn_pct,omitempty"`
	BatteryWarnPct   float64 `toml:"battery_warn_pct,omitempty" json:"battery_warn_pct,omitempty"`
	BatteryDangerPct float64 `toml:"battery_danger_pct,omitempty" json:"battery_danger_pct,omitempty"`
	SelfCPUMaxPct    float64 `toml:"self_cpu_max_pct,omitempty" json:"self_cpu_max_pct,omitempty"`
}

func DefaultThresholds() Thresholds {
	return Thresholds{
		CPUWarnPct:       85,
		CPUDangerPct:     95,
		MemWarnPct:       85,
		MemDangerPct:     93,
		TempWarnC:        80,
		TempDangerC:      90,
		GPUWarnPct:       95,
		BatteryWarnPct:   20,
		BatteryDangerPct: 10,
		SelfCPUMaxPct:    3,
	}
}

// Merge overlays the non-zero fields of next.
func (t Thresholds) Merge(next Thresholds) Thresholds {
	for _, pair := range []struct{ dst, src *float64 }{
		{&t.CPUWarnPct, &next.CPUWarnPct}, {&t.CPUDangerPct, &next.CPUDangerPct},
		{&t.MemWarnPct, &next.MemWarnPct}, {&t.MemDangerPct, &next.MemDangerPct},
		{&t.TempWarnC, &next.TempWarnC}, {&t.TempDangerC, &next.TempDangerC},
		{&t.GPUWarnPct, &next.GPUWarnPct},
		{&t.BatteryWarnPct, &next.BatteryWarnPct}, {&t.BatteryDangerPct, &next.BatteryDangerPct},
		{&t.SelfCPUMaxPct, &next.SelfCPUMaxPct},
	} {
		if *pair.src > 0 {
			*pair.dst = *pair.src
		}
	}
	return t
}

func grade(value, warn, danger float64) Level {
	switch {
	case danger > 0 && value >= danger:
		return LevelDanger
	case warn > 0 && value >= warn:
		return LevelWarn
	}
	return LevelOK
}

// HottestC returns the highest known temperature.
func (s Sensors) HottestC() (float64, bool) {
	var best float64
	known := false
	for _, v := range []*float64{s.CPUTempC, s.GPUTempC} {
		if v != nil && (!known || *v > best) {
			best, known = *v, true
		}
	}
	return best, known
}

// Evaluate fills Levels and Overall. An unreadable value is unknown, never ok.
func Evaluate(s *Snapshot, t Thresholds) {
	levels := map[string]Level{
		"cpu":    grade(s.CPUPercent, t.CPUWarnPct, t.CPUDangerPct),
		"memory": grade(s.MemPercent, t.MemWarnPct, t.MemDangerPct),
	}
	levels["gpu"] = LevelUnknown
	if s.GPUPercent != nil {
		levels["gpu"] = grade(*s.GPUPercent, t.GPUWarnPct, 0)
	}
	levels["sensors"] = LevelUnknown
	if hottest, ok := s.HottestC(); ok {
		levels["sensors"] = grade(hottest, t.TempWarnC, t.TempDangerC)
	}
	levels["fan"] = LevelUnknown
	if s.FanRPM != nil {
		levels["fan"] = LevelOK
	}
	levels["ssd"] = LevelUnknown
	if s.SSDFreeGB != nil {
		levels["ssd"] = LevelOK
		if s.MinFreeGB > 0 && *s.SSDFreeGB < s.MinFreeGB {
			levels["ssd"] = LevelWarn
		}
	}
	levels["battery"] = LevelUnknown
	if s.BatteryPercent != nil {
		levels["battery"] = LevelOK
		if !s.BatteryCharging {
			switch {
			case t.BatteryDangerPct > 0 && *s.BatteryPercent <= t.BatteryDangerPct:
				levels["battery"] = LevelDanger
			case t.BatteryWarnPct > 0 && *s.BatteryPercent <= t.BatteryWarnPct:
				levels["battery"] = LevelWarn
			}
		}
	}
	levels["services"], levels["wild"] = LevelUnknown, LevelUnknown
	if s.DevKnown {
		levels["services"], levels["wild"] = LevelOK, LevelOK
		if s.FailedServices > 0 || s.PortConflicts > 0 {
			levels["services"] = LevelDanger
		}
		if s.WildProcesses > 20 {
			levels["wild"] = LevelDanger
		} else if s.WildProcesses > 0 {
			levels["wild"] = LevelWarn
		}
	}
	if s.ActiveTaskCount > 0 {
		levels["task"] = LevelInfo
	} else {
		levels["task"] = LevelDim
	}
	if s.PendingApprovals > 0 {
		levels["agent"] = LevelDanger
	} else {
		levels["agent"] = LevelDim
	}
	s.Levels = levels
	s.Overall = LevelOK
	for _, level := range levels {
		if level == LevelDanger {
			s.Overall = LevelDanger
			break
		}
		if level == LevelWarn {
			s.Overall = LevelWarn
		}
	}
}

// Rate turns two readings of a growing counter into a per-second rate.
// A counter that went backwards (interface reset, wrap) yields 0.
func Rate(previous, current uint64, seconds float64) float64 {
	if seconds <= 0 || current < previous {
		return 0
	}
	return float64(current-previous) / seconds
}
