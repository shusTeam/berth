package monitor

import (
	"reflect"
	"testing"
	"time"
)

func ptr(v float64) *float64 { return &v }

func TestEvaluateTreatsUnreadableValuesAsUnknown(t *testing.T) {
	s := Snapshot{CPUPercent: 12, MemPercent: 90}
	Evaluate(&s, DefaultThresholds())
	if s.Levels["cpu"] != LevelOK || s.Levels["memory"] != LevelWarn || s.Overall != LevelWarn {
		t.Fatalf("levels: %+v overall %s", s.Levels, s.Overall)
	}
	for _, metric := range []string{"gpu", "sensors", "ssd", "battery", "services", "wild"} {
		if s.Levels[metric] != LevelUnknown {
			t.Fatalf("%s must be unknown, got %s", metric, s.Levels[metric])
		}
	}
	s = Snapshot{CPUPercent: 97, DevKnown: true, FailedServices: 1, SSDFreeGB: ptr(150), MinFreeGB: 200, BatteryPercent: ptr(9), BatteryCharging: false, Sensors: Sensors{GPUTempC: ptr(70), CPUTempC: ptr(91)}}
	Evaluate(&s, DefaultThresholds())
	if s.Levels["cpu"] != LevelDanger || s.Levels["services"] != LevelDanger || s.Levels["ssd"] != LevelWarn || s.Levels["sensors"] != LevelDanger || s.Levels["battery"] != LevelDanger || s.Overall != LevelDanger {
		t.Fatalf("levels: %+v overall %s", s.Levels, s.Overall)
	}
	sBatWarn := Snapshot{BatteryPercent: ptr(20), BatteryCharging: false}
	Evaluate(&sBatWarn, DefaultThresholds())
	if sBatWarn.Levels["battery"] != LevelWarn {
		t.Fatalf("expected discharging 20%% battery warn, got %s", sBatWarn.Levels["battery"])
	}
	sBatCharging := Snapshot{BatteryPercent: ptr(5), BatteryCharging: true}
	Evaluate(&sBatCharging, DefaultThresholds())
	if sBatCharging.Levels["battery"] != LevelOK {
		t.Fatalf("expected charging battery to stay ok, got %s", sBatCharging.Levels["battery"])
	}
}

func TestThresholdMergeAndRate(t *testing.T) {
	merged := DefaultThresholds().Merge(Thresholds{CPUWarnPct: 70})
	if merged.CPUWarnPct != 70 || merged.CPUDangerPct != 95 {
		t.Fatalf("merge: %+v", merged)
	}
	if Rate(1000, 5000, 2) != 2000 || Rate(5000, 1000, 2) != 0 || Rate(1, 2, 0) != 0 {
		t.Fatal("rate")
	}
}

func TestLayoutRowsEnableMoveAndEmptyRow(t *testing.T) {
	layout := Layout{Rows: [][]string{{"cpu", "memory", "cpu", "bogus"}, {"ssd"}}, Enabled: []string{"cpu", "memory", "ssd"}}
	normal := layout.Normalized()
	if !reflect.DeepEqual(normal.Rows[0][:2], []string{"cpu", "memory"}) || normal.Rows[1][0] != "ssd" {
		t.Fatalf("normalized: %v", normal.Rows)
	}
	if total := len(normal.Rows[0]) + len(normal.Rows[1]); total != len(Metrics) {
		t.Fatalf("every metric must appear once, got %d", total)
	}
	s := Snapshot{CPUPercent: 7, MemPercent: 68, SSDFreeGB: ptr(498), ActiveTaskCount: 1, ActiveTaskPct: 42, PendingApprovals: 2}
	Evaluate(&s, DefaultThresholds())
	if s.Levels["task"] != LevelInfo || s.Levels["agent"] != LevelDanger {
		t.Fatalf("expected task=info and agent=danger, got %+v", s.Levels)
	}
	lines := layout.Lines(s)
	if JoinSegments(lines[0]) != "CPU 07%  MEM 68%" || JoinSegments(lines[1]) != "SSD 498G" {
		t.Fatalf("lines: %q / %q", JoinSegments(lines[0]), JoinSegments(lines[1]))
	}
	gridLayout := Layout{Rows: DefaultRows, Enabled: Metrics}
	cols := gridLayout.BuildGrid(s, false)
	// 没有 GPU、温度、风扇数据源，services/wild 尚未扫描：这些列不画也不留位。
	// 剩余 3 个硬件列 + 1 个开发列（task 与 agent），开发列前有分隔线。
	if len(cols) != 4 || !cols[3].DividerBefore {
		t.Fatalf("expected 3 hardware + 1 dev columns with divider before col 3, got %d cols", len(cols))
	}
	if cols[1].Top == nil || cols[1].Top.Icon != "rx" || cols[1].Bottom == nil || cols[1].Bottom.Icon != "tx" {
		t.Fatalf("expected col 2 to split network into rx/tx rows, got %+v", cols[1])
	}
	if cols[2].Top == nil || cols[2].Top.Metric != "disk" || cols[2].Bottom == nil || cols[2].Bottom.Metric != "ssd" {
		t.Fatalf("expected col 3 to pair single-cell disk with ssd, got %+v", cols[2])
	}
	if cols[3].Top == nil || cols[3].Top.Metric != "task" || cols[3].Bottom == nil || cols[3].Bottom.Metric != "agent" {
		t.Fatalf("expected col 4 to pair task with agent, got %+v", cols[3])
	}
	moved := layout.Move("ssd", 0, "memory")
	lines = moved.Lines(s)
	if JoinSegments(lines[0]) != "CPU 07%  SSD 498G  MEM 68%" || len(lines[1]) != 0 {
		t.Fatalf("moved: %q / %v", JoinSegments(lines[0]), lines[1])
	}
	layout.Enabled = []string{"cpu", "gpu", "sensors", "services"}
	lines = layout.Lines(s)
	if JoinSegments(lines[0]) != "CPU 07%" || len(lines[1]) != 0 {
		t.Fatalf("metrics without a data source must be hidden: %q / %v", JoinSegments(lines[0]), lines[1])
	}
}

func TestMetricsWithoutSourceOrContentAreHidden(t *testing.T) {
	layout := Layout{Rows: DefaultRows, Enabled: Metrics}
	empty := Snapshot{CPUPercent: 3, MemPercent: 40, DevKnown: true}
	for _, col := range layout.BuildGrid(empty, false) {
		for _, cell := range []*Segment{col.Top, col.Bottom} {
			if cell == nil {
				continue
			}
			switch cell.Metric {
			case "gpu", "fan", "sensors", "ssd", "services", "wild", "task", "agent":
				t.Fatalf("%s has no data source or content and must not take a column", cell.Metric)
			}
		}
	}
	full := Snapshot{CPUPercent: 3, MemPercent: 40, DevKnown: true, RunningServices: 1, WildProcesses: 2, ActiveTaskCount: 1, PendingApprovals: 1,
		SSDFreeGB: ptr(50), BatteryPercent: ptr(82), Sensors: Sensors{GPUPercent: ptr(5), CPUTempC: ptr(50), FanRPM: ptr(900)}}
	cells := 0
	for _, col := range layout.BuildGrid(full, false) {
		for _, cell := range []*Segment{col.Top, col.Bottom} {
			if cell != nil {
				cells++
			}
		}
	}
	if cells != 14 {
		t.Fatalf("with every source present all 13 metrics (14 cells) must show, got %d", cells)
	}
}

func TestDefaultEnabledAndNormalizeBarOrder(t *testing.T) {
	want := []string{"cpu", "memory", "network", "gpu", "sensors"}
	if !reflect.DeepEqual(DefaultEnabled, want) {
		t.Fatalf("default enabled set: %v", DefaultEnabled)
	}
	wantDarwin := []string{"cpu", "gpu", "memory", "ssd", "sensors", "fan", "network"}
	if !reflect.DeepEqual(DefaultEnabledForPlatform("darwin"), wantDarwin) {
		t.Fatalf("darwin default enabled set: %v", DefaultEnabledForPlatform("darwin"))
	}
	norm := NormalizeBarOrder([]string{"network", "cpu", "network", "bogus", "battery"})
	if !reflect.DeepEqual(norm[:3], []string{"network", "cpu", "battery"}) {
		t.Fatalf("normalized bar order prefix: %v", norm)
	}
	if len(norm) != len(Metrics) {
		t.Fatalf("normalized bar order len %d != %d", len(norm), len(Metrics))
	}
}

func TestDevDebouncerGrowsAtOnceAndShrinksAfterIdle(t *testing.T) {
	var d DevDebouncer
	start := time.Unix(1000, 0)
	idle := Snapshot{DevKnown: true}
	if d.Update(idle, start)["wild"] {
		t.Fatal("an empty dev metric must stay collapsed")
	}
	busy := Snapshot{DevKnown: true, WildProcesses: 3}
	if !d.Update(busy, start.Add(time.Second))["wild"] {
		t.Fatal("a dev metric with content must take its column at once")
	}
	if !d.Update(idle, start.Add(time.Second+DevIdleShrink-time.Millisecond))["wild"] {
		t.Fatal("the column must not shrink before the idle window ends")
	}
	if d.Update(idle, start.Add(time.Second+DevIdleShrink))["wild"] {
		t.Fatal("the column must shrink once idle for the full window")
	}
}

func TestMeasurementKeyKeepsWidthAcrossDigitCounts(t *testing.T) {
	if MeasurementKey("CPU 9%  MEM 68%") != MeasurementKey("CPU 10%  MEM 07%") {
		t.Fatal("one and two digit values must share a key")
	}
	if MeasurementKey("SSD 498G") != "SSD 000G" || MeasurementKey("↓1.2M ↑24K") != "↓00.0M ↑00K" {
		t.Fatalf("keys: %q %q", MeasurementKey("SSD 498G"), MeasurementKey("↓1.2M ↑24K"))
	}
	if MeasurementKey("CPU 100%") == MeasurementKey("CPU 99%") {
		t.Fatal("a wider value must not be truncated to the two digit key")
	}
}

func TestSingleDevMetricPacksWithoutEmptyTopSlotAndSensorsHasRatio(t *testing.T) {
	layout := Layout{Rows: DefaultRows, Enabled: Metrics}
	s := Snapshot{
		CPUPercent: 35, MemPercent: 59,
		NetRxBps: 21 * 1024, NetTxBps: 56 * 1024,
		DiskReadBps: 13 * 1024 * 1024,
		SSDFreeGB:   ptr(253),
		DevKnown:    true, WildProcesses: 14,
		Sensors: Sensors{GPUPercent: ptr(19), GPUTempC: ptr(40)},
	}
	Evaluate(&s, DefaultThresholds())
	cols := layout.BuildGrid(s, false)
	if len(cols) != 5 {
		t.Fatalf("expected 4 hardware + 1 dev columns, got %d", len(cols))
	}
	if cols[1].Bottom == nil || cols[1].Bottom.Metric != "sensors" || cols[1].Bottom.Ratio != 0.4 {
		t.Fatalf("expected sensors cell with ratio=0.4, got %+v", cols[1].Bottom)
	}
	if !cols[4].DividerBefore || cols[4].Top == nil || cols[4].Top.Metric != "wild" || cols[4].Bottom != nil {
		t.Fatalf("expected lone wild dev metric in Top with Bottom=nil, got %+v", cols[4])
	}
}
