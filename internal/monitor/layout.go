package monitor

import (
	"fmt"
	"strings"
)

// Metrics is the complete 13-item set shown across taskbar, menu bar, floating capsule and tray popover.
var Metrics = []string{"cpu", "gpu", "memory", "sensors", "fan", "network", "disk", "ssd", "battery", "services", "wild", "task", "agent"}

// DefaultRows places hardware on the left (5 columns) and dev governance on the right (2 columns).
var DefaultRows = [][]string{
	{"cpu", "gpu", "network", "disk", "fan", "services", "task"},
	{"memory", "sensors", "ssd", "battery", "wild", "agent"},
}

// DefaultEnabled 是 Windows 新安装默认启用的精简指标：硬件三项，gpu 与 sensors 仅在有数据源时才会占列。
// 其余指标在设置页“设备监视”里按需开启；已保存的用户配置不受影响。
var DefaultEnabled = []string{"cpu", "memory", "network", "gpu", "sensors"}

// DefaultDarwinOrder defines the default single-row left-to-right metric order on macOS menu bar.
var DefaultDarwinOrder = []string{"cpu", "gpu", "memory", "ssd", "sensors", "fan", "network", "battery", "disk", "services", "wild", "task", "agent"}

// DefaultDarwinEnabled matches LemonMonitor's 7 hardware status bar items; items without a hardware
// source (such as fan on fanless MacBooks) are omitted automatically via HasSource.
var DefaultDarwinEnabled = []string{"cpu", "gpu", "memory", "ssd", "sensors", "fan", "network"}

// DefaultEnabledForPlatform returns the default enabled metrics for goos.
func DefaultEnabledForPlatform(goos string) []string {
	if goos == "darwin" {
		return append([]string(nil), DefaultDarwinEnabled...)
	}
	return append([]string(nil), DefaultEnabled...)
}

// NormalizeBarOrder keeps valid unique metrics in order, then appends missing items in DefaultDarwinOrder.
func NormalizeBarOrder(order []string) []string {
	known := make(map[string]bool, len(Metrics))
	for _, m := range Metrics {
		known[m] = true
	}
	seen := make(map[string]bool, len(Metrics))
	out := make([]string, 0, len(Metrics))
	for _, m := range order {
		if known[m] && !seen[m] {
			seen[m] = true
			out = append(out, m)
		}
	}
	for _, m := range DefaultDarwinOrder {
		if known[m] && !seen[m] {
			seen[m] = true
			out = append(out, m)
		}
	}
	return out
}

func IsDevMetric(metric string) bool {
	switch metric {
	case "services", "wild", "task", "agent":
		return true
	}
	return false
}

type Layout struct {
	Rows     [][]string
	Enabled  []string
	ShowLogo bool
	// DevVisible 由 DevDebouncer 给出：非 nil 时决定开发类指标是否占列（去抖后的结果），
	// 为 nil 时按当前快照即时判断。
	DevVisible map[string]bool
}

// HasSource 报告指标在当前快照里是否有数据源；没有数据源的指标整列不画、不留位。
func HasSource(metric string, s Snapshot) bool {
	switch metric {
	case "gpu":
		return s.GPUPercent != nil
	case "fan":
		return s.FanRPM != nil
	case "sensors":
		_, ok := s.HottestC()
		return ok
	case "ssd":
		return s.SSDFreeGB != nil
	case "battery":
		return s.BatteryPercent != nil
	}
	return true
}

// DevActive 报告开发类指标当前是否有内容：值为 0 或空时折叠。
func DevActive(metric string, s Snapshot) bool {
	switch metric {
	case "services":
		return s.DevKnown && (s.RunningServices > 0 || s.FailedServices > 0)
	case "wild":
		return s.DevKnown && s.WildProcesses > 0
	case "task":
		return s.ActiveTaskCount > 0
	case "agent":
		return s.PendingApprovals > 0
	}
	return true
}

func (l Layout) metricShown(metric string, s Snapshot) bool {
	if !HasSource(metric, s) {
		return false
	}
	if !IsDevMetric(metric) {
		return true
	}
	if l.DevVisible != nil {
		return l.DevVisible[metric]
	}
	return DevActive(metric, s)
}

// Segment is one metric cell on a status surface.
type Segment struct {
	Metric string  `json:"metric"`
	Icon   string  `json:"icon,omitempty"`
	Value  string  `json:"value,omitempty"`
	Text   string  `json:"text"`
	Level  Level   `json:"level"`
	Ratio  float64 `json:"ratio"`
}

// GridColumn pairs up to two vertically aligned cells under a shared slot width.
type GridColumn struct {
	Top           *Segment `json:"top,omitempty"`
	Bottom        *Segment `json:"bottom,omitempty"`
	Dev           bool     `json:"dev"`
	DividerBefore bool     `json:"divider_before,omitempty"`
}

const Separator = "  "

func (l Layout) Normalized() Layout {
	known := map[string]bool{}
	for _, m := range Metrics {
		known[m] = true
	}
	seen := map[string]bool{}
	rows := [][]string{{}, {}}
	for row := 0; row < 2 && row < len(l.Rows); row++ {
		for _, metric := range l.Rows[row] {
			if known[metric] && !seen[metric] {
				seen[metric] = true
				rows[row] = append(rows[row], metric)
			}
		}
	}
	for row, defaults := range DefaultRows {
		for _, metric := range defaults {
			if !seen[metric] {
				seen[metric] = true
				rows[row] = append(rows[row], metric)
			}
		}
	}
	return Layout{Rows: rows, Enabled: l.Enabled, ShowLogo: l.ShowLogo}
}

func (l Layout) Move(metric string, row int, before string) Layout {
	next := l.Normalized()
	if row < 0 || row > 1 || metric == before {
		return next
	}
	for index := range next.Rows {
		kept := next.Rows[index][:0:0]
		for _, item := range next.Rows[index] {
			if item != metric {
				kept = append(kept, item)
			}
		}
		next.Rows[index] = kept
	}
	at := len(next.Rows[row])
	for index, item := range next.Rows[row] {
		if item == before {
			at = index
			break
		}
	}
	next.Rows[row] = append(next.Rows[row][:at:at], append([]string{metric}, next.Rows[row][at:]...)...)
	return next
}

func compactRate(bps float64, shortUnit bool) string {
	unit := func(u string) string {
		if shortUnit {
			return ""
		}
		return u
	}
	switch {
	case bps >= 1024*1024*1024:
		return fmt.Sprintf("%.1f%s", bps/(1024*1024*1024), unit("G"))
	case bps >= 100*1024*1024:
		return fmt.Sprintf("%.0f%s", bps/(1024*1024), unit("M"))
	case bps >= 10*1024*1024:
		return fmt.Sprintf("%.0f%s", bps/(1024*1024), unit("M"))
	case bps >= 1024*1024:
		return fmt.Sprintf("%.1f%s", bps/(1024*1024), unit("M"))
	}
	return fmt.Sprintf("%02.0f%s", bps/1024, unit("K"))
}

func metricValue(metric string, s Snapshot, shortUnit bool) string {
	switch metric {
	case "cpu":
		return fmt.Sprintf("%.0f%%", s.CPUPercent)
	case "memory":
		return fmt.Sprintf("%.0f%%", s.MemPercent)
	case "gpu":
		if s.GPUPercent == nil {
			return "--"
		}
		return fmt.Sprintf("%.0f%%", *s.GPUPercent)
	case "sensors":
		if hottest, ok := s.HottestC(); ok {
			return fmt.Sprintf("%.0f°", hottest)
		}
		return "--°"
	case "fan":
		if s.FanRPM == nil {
			return "--"
		}
		if *s.FanRPM >= 1000 {
			if shortUnit {
				return fmt.Sprintf("%.1f", *s.FanRPM/1000)
			}
			return fmt.Sprintf("%.1fk", *s.FanRPM/1000)
		}
		return fmt.Sprintf("%.0f", *s.FanRPM)
	case "rx":
		return compactRate(s.NetRxBps, shortUnit)
	case "tx":
		return compactRate(s.NetTxBps, shortUnit)
	case "network":
		return "↓" + compactRate(s.NetRxBps, shortUnit) + " ↑" + compactRate(s.NetTxBps, shortUnit)
	case "disk":
		return compactRate(s.DiskReadBps+s.DiskWriteBps, shortUnit)
	case "ssd":
		if s.SSDFreeGB == nil {
			return "--"
		}
		if *s.SSDFreeGB >= 1000 {
			if shortUnit {
				return fmt.Sprintf("%.1f", *s.SSDFreeGB/1024)
			}
			return fmt.Sprintf("%.1fT", *s.SSDFreeGB/1024)
		}
		if shortUnit {
			return fmt.Sprintf("%.0f", *s.SSDFreeGB)
		}
		return fmt.Sprintf("%.0fG", *s.SSDFreeGB)
	case "battery":
		if s.BatteryPercent == nil {
			return "--"
		}
		return fmt.Sprintf("%.0f%%", *s.BatteryPercent)
	case "services":
		if !s.DevKnown {
			return "--"
		}
		if s.FailedServices > 0 {
			if shortUnit {
				return fmt.Sprintf("%d!", s.RunningServices)
			}
			return fmt.Sprintf("%d·%d!", s.RunningServices, s.FailedServices)
		}
		return fmt.Sprintf("%d", s.RunningServices)
	case "wild":
		if !s.DevKnown {
			return "--"
		}
		return fmt.Sprintf("%d", s.WildProcesses)
	case "task":
		if s.ActiveTaskCount <= 0 {
			return "—"
		}
		return fmt.Sprintf("%d%%", s.ActiveTaskPct)
	case "agent":
		return fmt.Sprintf("%d", s.PendingApprovals)
	}
	return ""
}

func metricText(metric string, s Snapshot) string {
	switch metric {
	case "cpu":
		return fmt.Sprintf("CPU %02.0f%%", s.CPUPercent)
	case "memory":
		return fmt.Sprintf("MEM %02.0f%%", s.MemPercent)
	case "gpu":
		if s.GPUPercent == nil {
			return "GPU --"
		}
		return fmt.Sprintf("GPU %02.0f%%", *s.GPUPercent)
	case "sensors":
		if hottest, ok := s.HottestC(); ok {
			return fmt.Sprintf("%02.0f°C", hottest)
		}
		return "--°C"
	case "fan":
		if s.FanRPM == nil {
			return "FAN --"
		}
		return fmt.Sprintf("FAN %02.0f", *s.FanRPM)
	case "network":
		return "↓" + compactRate(s.NetRxBps, false) + " ↑" + compactRate(s.NetTxBps, false)
	case "disk":
		return "DSK " + compactRate(s.DiskReadBps+s.DiskWriteBps, false)
	case "services":
		if !s.DevKnown {
			return "SVC --"
		}
		if s.FailedServices > 0 {
			return fmt.Sprintf("SVC %d·%d!", s.RunningServices, s.FailedServices)
		}
		return fmt.Sprintf("SVC %d", s.RunningServices)
	case "wild":
		if !s.DevKnown {
			return "WILD --"
		}
		return fmt.Sprintf("WILD %d", s.WildProcesses)
	case "ssd":
		if s.SSDFreeGB == nil {
			return "SSD --"
		}
		return fmt.Sprintf("SSD %.0fG", *s.SSDFreeGB)
	case "battery":
		if s.BatteryPercent == nil {
			return "BAT --"
		}
		if s.BatteryCharging {
			return fmt.Sprintf("BAT %.0f%%+", *s.BatteryPercent)
		}
		return fmt.Sprintf("BAT %.0f%%", *s.BatteryPercent)
	case "task":
		if s.ActiveTaskCount <= 0 {
			return "TASK —"
		}
		return fmt.Sprintf("TASK %d%%", s.ActiveTaskPct)
	case "agent":
		return fmt.Sprintf("AG %d", s.PendingApprovals)
	}
	return ""
}

func metricRatio(metric string, s Snapshot) float64 {
	var value *float64
	switch metric {
	case "cpu":
		value = &s.CPUPercent
	case "memory":
		value = &s.MemPercent
	case "gpu":
		value = s.GPUPercent
	case "sensors":
		if hottest, ok := s.HottestC(); ok {
			value = &hottest
		}
	case "battery":
		value = s.BatteryPercent
	case "task":
		if s.ActiveTaskCount > 0 {
			pct := float64(s.ActiveTaskPct)
			value = &pct
		}
	}
	if value == nil {
		return -1
	}
	return min(1, max(0, *value/100))
}

func makeCell(metric, icon string, s Snapshot, shortUnit bool) *Segment {
	lookup := metric
	if metric == "rx" || metric == "tx" {
		lookup = "network"
	}
	level := s.Levels[lookup]
	if level == "" {
		level = LevelOK
	}
	val := metricValue(metric, s, shortUnit)
	return &Segment{
		Metric: lookup,
		Icon:   icon,
		Value:  val,
		Text:   metricText(lookup, s),
		Level:  level,
		Ratio:  metricRatio(lookup, s),
	}
}

// BuildGrid pairs metrics into strict hardware | dev two-row columns.
// Network expands into top(rx ↓) and bottom(tx ↑); disk is a single cell.
func (l Layout) BuildGrid(s Snapshot, shortUnit bool) []GridColumn {
	enabled := map[string]bool{}
	for _, m := range l.Enabled {
		enabled[m] = true
	}
	norm := l.Normalized()
	var cols []GridColumn
	sawHardware := false
	dividerAdded := false

	for _, devGroup := range []bool{false, true} {
		var top, bot []string
		for _, k := range norm.Rows[0] {
			if enabled[k] && IsDevMetric(k) == devGroup && l.metricShown(k, s) {
				top = append(top, k)
			}
		}
		for _, k := range norm.Rows[1] {
			if enabled[k] && IsDevMetric(k) == devGroup && l.metricShown(k, s) {
				bot = append(bot, k)
			}
		}
		for len(top) > 0 || len(bot) > 0 {
			divider := false
			if devGroup && sawHardware && !dividerAdded {
				divider = true
				dividerAdded = true
			}
			if len(top) > 0 && top[0] == "network" {
				top = top[1:]
				cols = append(cols, GridColumn{
					Top:           makeCell("rx", "rx", s, shortUnit),
					Bottom:        makeCell("tx", "tx", s, shortUnit),
					Dev:           devGroup,
					DividerBefore: divider,
				})
				if !devGroup {
					sawHardware = true
				}
				continue
			}
			if len(bot) > 0 && bot[0] == "network" {
				bot = bot[1:]
				cols = append(cols, GridColumn{
					Top:           makeCell("rx", "rx", s, shortUnit),
					Bottom:        makeCell("tx", "tx", s, shortUnit),
					Dev:           devGroup,
					DividerBefore: divider,
				})
				if !devGroup {
					sawHardware = true
				}
				continue
			}
			var tSeg, bSeg *Segment
			if devGroup && (len(top) == 0 || len(bot) == 0) {
				// 开发治理指标按实时激活态出现：当仅一侧有激活项时，优先两两凑满一列；
				// 若全局仅 1 个激活项则放入 Top，由渲染层在双行高度内垂直居中，避免上半格悬空。
				rest := top
				if len(rest) == 0 {
					rest = bot
				}
				tSeg = makeCell(rest[0], rest[0], s, shortUnit)
				rest = rest[1:]
				if len(rest) > 0 {
					bSeg = makeCell(rest[0], rest[0], s, shortUnit)
					rest = rest[1:]
				}
				if len(top) > 0 {
					top = rest
				} else {
					bot = rest
				}
			} else {
				if len(top) > 0 {
					k := top[0]
					top = top[1:]
					tSeg = makeCell(k, k, s, shortUnit)
				}
				if len(bot) > 0 {
					k := bot[0]
					bot = bot[1:]
					bSeg = makeCell(k, k, s, shortUnit)
				}
			}
			cols = append(cols, GridColumn{
				Top:           tSeg,
				Bottom:        bSeg,
				Dev:           devGroup,
				DividerBefore: divider,
			})
			if !devGroup {
				sawHardware = true
			}
		}
	}
	return cols
}

func (l Layout) Lines(s Snapshot) [2][]Segment {
	enabled := map[string]bool{}
	for _, metric := range l.Enabled {
		enabled[metric] = true
	}
	var out [2][]Segment
	for row, metrics := range l.Normalized().Rows {
		for _, metric := range metrics {
			if !enabled[metric] || !l.metricShown(metric, s) {
				continue
			}
			cell := makeCell(metric, metric, s, false)
			out[row] = append(out[row], *cell)
		}
	}
	return out
}

func SegmentsFor(metrics []string, s Snapshot) []Segment {
	known := map[string]bool{}
	for _, m := range Metrics {
		known[m] = true
	}
	seen := map[string]bool{}
	var out []Segment
	for _, metric := range metrics {
		if !known[metric] || seen[metric] {
			continue
		}
		seen[metric] = true
		cell := makeCell(metric, metric, s, false)
		out = append(out, *cell)
	}
	return out
}

// ValueSlotTemplate returns the steady-state value width template for icon+value cells
// so columns keep a stable width across routine digit fluctuations without dead padding.
func ValueSlotTemplate(iconKey string, shortUnit bool) string {
	switch iconKey {
	case "cpu", "memory", "gpu", "battery", "task":
		return "00%"
	case "sensors":
		return "00°"
	case "fan":
		if shortUnit {
			return "0.0k"
		}
		return "0000"
	case "rx", "tx", "disk":
		if shortUnit {
			return "000"
		}
		return "000K"
	case "ssd":
		if shortUnit {
			return "000"
		}
		return "000G"
	case "services":
		if shortUnit {
			return "00!"
		}
		return "00·00!"
	case "wild", "agent":
		return "00"
	}
	return "000"
}

// ValueMeasurementKey normalizes digits in a cell value without inflating decimal rates
// like "1.2M" into 5-char "00.0M".
func ValueMeasurementKey(val string) string {
	hasDot := strings.ContainsRune(val, '.')
	var out strings.Builder
	digits, afterDot := 0, false
	flush := func() {
		if digits == 0 {
			return
		}
		count := digits
		if !hasDot && !afterDot && count < 2 {
			count = 2
		}
		out.WriteString(strings.Repeat("0", count))
		digits = 0
	}
	for _, r := range val {
		if r >= '0' && r <= '9' {
			digits++
			continue
		}
		flush()
		if r == '.' {
			afterDot = true
		}
		out.WriteRune(r)
	}
	flush()
	return out.String()
}

func MetricSlotTemplate(metric string) string {
	switch metric {
	case "cpu":
		return "CPU 100%"
	case "memory":
		return "MEM 100%"
	case "gpu":
		return "GPU 100%"
	case "sensors":
		return "100°C"
	case "fan":
		return "FAN 0000"
	case "network":
		return "↓000.0M ↑000.0M"
	case "disk":
		return "DSK 000.0M"
	case "services":
		return "SVC 00·0!"
	case "wild":
		return "WILD 000"
	case "ssd":
		return "SSD 0000G"
	case "battery":
		return "BAT 100%"
	case "task":
		return "TASK 100%"
	case "agent":
		return "AG 00"
	}
	return "000000"
}

func JoinSegments(segments []Segment) string {
	parts := make([]string, len(segments))
	for index, segment := range segments {
		parts[index] = segment.Text
	}
	return strings.Join(parts, Separator)
}

func MeasurementKey(line string) string {
	var out strings.Builder
	digits, fractional := 0, false
	flush := func() {
		if digits == 0 {
			return
		}
		count := digits
		if !fractional && count < 2 {
			count = 2
		}
		out.WriteString(strings.Repeat("0", count))
		digits = 0
	}
	for _, r := range line {
		if r >= '0' && r <= '9' {
			digits++
			continue
		}
		flush()
		fractional = r == '.'
		out.WriteRune(r)
	}
	flush()
	return out.String()
}
