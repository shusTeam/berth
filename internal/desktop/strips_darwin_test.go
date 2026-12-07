//go:build darwin

package desktop

import (
	"reflect"
	"testing"

	"berth/internal/core"
	"berth/internal/monitor"
)

func TestDarwinStatusFormattingAndOrdering(t *testing.T) {
	gpuPct := 12.4
	temp := 54.6
	fan := 2150.0
	ssd := 117.3
	bat := 82.4
	snap := monitor.Snapshot{
		CPUPercent:      18.2,
		MemPercent:      56.7,
		NetTxBps:        1536,
		NetRxBps:        2 * 1024 * 1024,
		DiskReadBps:     512 * 1024,
		DiskWriteBps:    512 * 1024,
		SSDFreeGB:       &ssd,
		BatteryPercent:  &bat,
		BatteryCharging: false,
		DevKnown:        true,
		RunningServices: 3,
		WildProcesses:   2,
		Sensors: monitor.Sensors{
			GPUPercent: &gpuPct,
			CPUTempC:   &temp,
			FanRPM:     &fan,
		},
	}

	if got := darwinFormatNetRate(snap.NetTxBps); got != "1.5 K/s" {
		t.Fatalf("darwinFormatNetRate(1536) = %q, want 1.5 K/s", got)
	}
	if got := darwinFormatNetRate(snap.NetRxBps); got != "2.0 M/s" {
		t.Fatalf("darwinFormatNetRate(2MiB) = %q, want 2.0 M/s", got)
	}
	if got := darwinFormatSingleValue("cpu", snap); got != "18%" {
		t.Fatalf("cpu value = %q", got)
	}
	if got := darwinFormatSingleValue("gpu", snap); got != "12%" {
		t.Fatalf("gpu value = %q", got)
	}
	if got := darwinFormatSingleValue("sensors", snap); got != "55°" {
		t.Fatalf("sensors value = %q", got)
	}
	if got := darwinFormatSingleValue("fan", snap); got != "2150" {
		t.Fatalf("fan value = %q", got)
	}
	if got := darwinFormatSingleValue("ssd", snap); got != "117G" {
		t.Fatalf("ssd value = %q", got)
	}
	if got := darwinFormatSingleValue("battery", snap); got != "82%" {
		t.Fatalf("battery value = %q", got)
	}
	if got := darwinMetricMicroLabel("sensors", false); got != "TMP" {
		t.Fatalf("sensors english label = %q, want TMP", got)
	}
	if got := darwinMetricMicroLabel("memory", false); got != "MEM" {
		t.Fatalf("english label = %q", got)
	}
	if got := darwinMetricMicroLabel("memory", true); got != "内存" {
		t.Fatalf("chinese label = %q", got)
	}
	if got := darwinBatteryMicroLabel(false, false); got != "BAT" {
		t.Fatalf("battery discharging EN = %q, want BAT", got)
	}
	if got := darwinBatteryMicroLabel(true, false); got != "CHG" {
		t.Fatalf("battery charging EN = %q, want CHG", got)
	}
	if got := darwinBatteryMicroLabel(false, true); got != "电池" {
		t.Fatalf("battery discharging ZH = %q, want 电池", got)
	}
	if got := darwinBatteryMicroLabel(true, true); got != "充电" {
		t.Fatalf("battery charging ZH = %q, want 充电", got)
	}

	if got := darwinColorCode(monitor.LevelWarn, "mono"); got != 0 {
		t.Fatalf("mono color code for warn = %d, want 0", got)
	}
	if got := darwinColorCode(monitor.LevelWarn, "anomaly"); got != 2 {
		t.Fatalf("anomaly color code for warn = %d, want 2", got)
	}
	if got := darwinColorCode(monitor.LevelOK, "always"); got != 1 {
		t.Fatalf("always color code for ok = %d, want 1", got)
	}
	if got := darwinSlotWidth("network", "", false); got != 48 {
		t.Fatalf("darwinSlotWidth(network, false) = %v, want 48", got)
	}
	if got := darwinSlotWidth("network", "", true); got != 44 {
		t.Fatalf("darwinSlotWidth(network, true) = %v, want 44", got)
	}

	layout := core.DefaultStatusLayout()
	// Verify exact BarOrder preservation without silently moving dev metrics to the right.
	layout.BarOrder = []string{"services", "battery", "cpu", "wild", "memory", "sensors", "fan"}
	layout.EnabledMetrics = []string{"services", "battery", "cpu", "wild", "memory", "sensors", "fan"}
	order := orderedDarwinMetrics(layout, snap, map[string]bool{"services": true, "wild": true})
	wantOrder := []string{"services", "battery", "cpu", "wild", "memory", "sensors", "fan"}
	if !reflect.DeepEqual(order, wantOrder) {
		t.Fatalf("orderedDarwinMetrics = %v, want exact BarOrder %v", order, wantOrder)
	}

	// Missing battery or fan source must omit the metric without panic.
	snap.BatteryPercent = nil
	snap.Sensors.FanRPM = nil
	filtered := orderedDarwinMetrics(layout, snap, map[string]bool{"services": true, "wild": true})
	wantFiltered := []string{"services", "cpu", "wild", "memory", "sensors"}
	if !reflect.DeepEqual(filtered, wantFiltered) {
		t.Fatalf("orderedDarwinMetrics without battery/fan = %v, want %v", filtered, wantFiltered)
	}
}
