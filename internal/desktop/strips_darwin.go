//go:build darwin

package desktop

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa
#include <stdlib.h>
#include "statusitem_darwin.h"
*/
import "C"

import (
	"fmt"
	"strings"
	"sync"
	"unsafe"

	"berth/internal/core"
	"berth/internal/i18n"
	"berth/internal/monitor"

	"github.com/wailsapp/wails/v3/pkg/application"
)

var statusItem struct {
	mu      sync.Mutex
	service *Service
	shown   string
}

var statusMenu = []struct {
	key string
	run func(*Service)
}{
	{"statusbar.open", func(s *Service) { s.ShowMainWindow() }},
	{"statusbar.check_update", func(s *Service) { s.OpenUpdaterAndCheck() }},
	{"statusbar.settings", func(s *Service) { s.ShowMainWindowTarget("settings:statusbar") }},
	{"", nil},
	{"statusbar.quit", func(s *Service) { s.RequestQuit() }},
}

func buildStatusMenuCTitles() ([]*C.char, func()) {
	titles := make([]*C.char, len(statusMenu))
	for index, entry := range statusMenu {
		label := ""
		if entry.key != "" {
			label = i18n.T(entry.key)
		}
		titles[index] = C.CString(label)
	}
	return titles, func() {
		for _, title := range titles {
			C.free(unsafe.Pointer(title))
		}
	}
}

func (s *Service) startMonitorStrips() {
	statusItem.mu.Lock()
	statusItem.service = s
	statusItem.mu.Unlock()
	mark := RenderTemplateTrayIconPNG()
	titles, freeTitles := buildStatusMenuCTitles()
	defer freeTitles()
	var markPtr unsafe.Pointer
	if len(mark) > 0 {
		markPtr = unsafe.Pointer(&mark[0])
	}
	C.berthStatusItemCreate(markPtr, C.int(len(mark)), &titles[0], C.int(len(titles)))
	s.engine.Sampler.OnMonitorChange(func(monitor.Snapshot) { s.drawStatusItem() })
	s.engine.Sampler.SetTrayUpdater(func(string, string, string, bool) { s.drawStatusItem() })
	s.setStatusBarVisible(true)
	s.drawStatusItem()
}

func (s *Service) closeMonitorStrips()                              {}
func (s *Service) applyStrips(Appearance)                           { s.drawStatusItem() }
func (s *Service) StripStatus() StripStatus                         { return StripStatus{} }
func (s *Service) ResetFloatPosition() error                        { return nil }
func (s *Service) hasNativeCard() bool                              { return false }
func (s *Service) toggleNativeCard(*application.Rect, bool, string) {}
func (s *Service) hideNativeCard()                                  {}
func (s *Service) refreshNativeCard()                               {}
func (s *Service) refreshLocalizedSurfaces() {
	statusItem.mu.Lock()
	hasSvc := statusItem.service != nil
	statusItem.shown = ""
	statusItem.mu.Unlock()
	if !hasSvc {
		return
	}
	titles, freeTitles := buildStatusMenuCTitles()
	defer freeTitles()
	C.berthStatusItemUpdateMenu(&titles[0], C.int(len(titles)))
	s.drawStatusItem()
}

type darwinStatusCell struct {
	ID            string
	Top           string
	Bottom        string
	Kind          int // 0=logo, 1=metric, 2=network
	ColorLevel    int // 0=normal, 1=ok, 2=warn, 3=danger, 4=info, 5=dim
	DividerBefore bool
	Width         float64
}

func darwinMetricMicroLabel(metric string, chinese bool) string {
	if chinese {
		switch metric {
		case "cpu":
			return "核心"
		case "gpu":
			return "显卡"
		case "memory":
			return "内存"
		case "sensors":
			return "温度"
		case "fan":
			return "风扇"
		case "disk":
			return "读写"
		case "ssd":
			return "余量"
		case "battery":
			return "电池"
		case "services":
			return "服务"
		case "wild":
			return "野进"
		case "task":
			return "任务"
		case "agent":
			return "审批"
		}
		return metric
	}
	switch metric {
	case "cpu":
		return "CPU"
	case "gpu":
		return "GPU"
	case "memory":
		return "MEM"
	case "sensors":
		return "TMP"
	case "fan":
		return "RPM"
	case "disk":
		return "DSK"
	case "ssd":
		return "SSD"
	case "battery":
		return "BAT"
	case "services":
		return "SVC"
	case "wild":
		return "DEV"
	case "task":
		return "TSK"
	case "agent":
		return "AGT"
	}
	return strings.ToUpper(metric)
}

func darwinBatteryMicroLabel(charging, chinese bool) string {
	if chinese {
		if charging {
			return "充电"
		}
		return "电池"
	}
	if charging {
		return "CHG"
	}
	return "BAT"
}

func darwinFormatNetRate(bps float64) string {
	if bps < 0 {
		bps = 0
	}
	switch {
	case bps >= 1024*1024*1024:
		return fmt.Sprintf("%.1f G/s", bps/(1024*1024*1024))
	case bps >= 100*1024*1024:
		return fmt.Sprintf("%.0f M/s", bps/(1024*1024))
	case bps >= 1024*1024:
		return fmt.Sprintf("%.1f M/s", bps/(1024*1024))
	case bps >= 100*1024:
		return fmt.Sprintf("%.0f K/s", bps/1024)
	case bps >= 1024:
		return fmt.Sprintf("%.1f K/s", bps/1024)
	default:
		return fmt.Sprintf("%.0f K/s", bps/1024)
	}
}

func darwinFormatSingleValue(metric string, s monitor.Snapshot) string {
	switch metric {
	case "cpu":
		return fmt.Sprintf("%.0f%%", s.CPUPercent)
	case "gpu":
		if s.GPUPercent == nil {
			return "--"
		}
		return fmt.Sprintf("%.0f%%", *s.GPUPercent)
	case "memory":
		return fmt.Sprintf("%.0f%%", s.MemPercent)
	case "sensors":
		if hottest, ok := s.HottestC(); ok {
			return fmt.Sprintf("%.0f°", hottest)
		}
		return "--°"
	case "fan":
		if s.FanRPM == nil {
			return "--"
		}
		return fmt.Sprintf("%.0f", *s.FanRPM)
	case "disk":
		bps := s.DiskReadBps + s.DiskWriteBps
		switch {
		case bps >= 1024*1024*1024:
			return fmt.Sprintf("%.1fG", bps/(1024*1024*1024))
		case bps >= 100*1024*1024:
			return fmt.Sprintf("%.0fM", bps/(1024*1024))
		case bps >= 1024*1024:
			return fmt.Sprintf("%.1fM", bps/(1024*1024))
		default:
			return fmt.Sprintf("%.0fK", bps/1024)
		}
	case "ssd":
		if s.SSDFreeGB == nil {
			return "--"
		}
		if *s.SSDFreeGB >= 1000 {
			return fmt.Sprintf("%.1fT", *s.SSDFreeGB/1024)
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

func darwinColorCode(level monitor.Level, colorMode string) int {
	if colorMode == "mono" {
		if level == monitor.LevelDim {
			return 5
		}
		return 0
	}
	switch level {
	case monitor.LevelWarn:
		return 2
	case monitor.LevelDanger:
		return 3
	case monitor.LevelInfo:
		if colorMode == "always" {
			return 4
		}
		return 4
	case monitor.LevelDim:
		return 5
	case monitor.LevelOK:
		if colorMode == "always" {
			return 1
		}
		return 0
	default:
		return 0
	}
}

func darwinSlotWidth(metric, topText string, compact bool) float64 {
	if metric == "network" {
		if compact {
			return 44
		}
		return 48
	}
	base := 30.0
	if compact {
		base = 27.0
	}
	switch metric {
	case "fan", "ssd", "disk", "services":
		if len(topText) >= 4 {
			if compact {
				return 33.0
			}
			return 36.0
		}
		if compact {
			return 30.0
		}
		return 32.0
	default:
		if len(topText) >= 4 {
			if compact {
				return 31.0
			}
			return 34.0
		}
		return base
	}
}

func orderedDarwinMetrics(layout core.StatusLayoutConfig, s monitor.Snapshot, devVisible map[string]bool) []string {
	enabled := map[string]bool{}
	for _, m := range layout.EnabledMetrics {
		enabled[m] = true
	}

	isShown := func(metric string) bool {
		if !enabled[metric] || !monitor.HasSource(metric, s) {
			return false
		}
		if !monitor.IsDevMetric(metric) {
			return true
		}
		if devVisible != nil {
			return devVisible[metric]
		}
		return monitor.DevActive(metric, s)
	}

	order := monitor.NormalizeBarOrder(layout.BarOrder)
	out := make([]string, 0, len(order))
	for _, m := range order {
		if isShown(m) {
			out = append(out, m)
		}
	}
	return out
}

func (s *Service) drawStatusItem() {
	_, snapshot := s.engine.Sampler.MonitorLines()
	layout := s.engine.Sampler.StatusLayout()
	demand := s.engine.Sampler.Demand()
	visible := layout.Enabled && (layout.ShowWhileWindowOpen || !demand.WindowVisible)
	if demand.StatusBarVisible != visible {
		demand.StatusBarVisible = visible
		s.engine.Sampler.SetDemand(demand)
	}

	compact := layout.CompressionMode == "compact" || layout.Compact
	chineseLabels := layout.LabelMode == "text"
	colorMode := layout.ColorMode
	if s.appearance().StripMono {
		colorMode = "mono"
	}

	ordered := orderedDarwinMetrics(layout, snapshot, s.engine.Sampler.DevVisible())
	var cells []darwinStatusCell
	if layout.ShowLogo || len(ordered) == 0 {
		cells = append(cells, darwinStatusCell{
			ID:    "logo",
			Kind:  0,
			Width: 22,
		})
	}

	var tipParts []string
	for idx, metric := range ordered {
		divider := idx > 0 && monitor.IsDevMetric(metric) != monitor.IsDevMetric(ordered[idx-1])
		lvl := snapshot.Levels[metric]
		if lvl == "" {
			lvl = monitor.LevelOK
		}
		cLevel := darwinColorCode(lvl, colorMode)
		if metric == "network" {
			tx := darwinFormatNetRate(snapshot.NetTxBps)
			rx := darwinFormatNetRate(snapshot.NetRxBps)
			cells = append(cells, darwinStatusCell{
				ID:            "network",
				Top:           tx,
				Bottom:        rx,
				Kind:          2,
				ColorLevel:    cLevel,
				DividerBefore: divider,
				Width:         darwinSlotWidth("network", "", compact),
			})
			tipParts = append(tipParts, "↑"+tx+" ↓"+rx)
			continue
		}
		val := darwinFormatSingleValue(metric, snapshot)
		lbl := darwinMetricMicroLabel(metric, chineseLabels)
		if metric == "battery" {
			lbl = darwinBatteryMicroLabel(snapshot.BatteryCharging, chineseLabels)
		}
		cells = append(cells, darwinStatusCell{
			ID:            metric,
			Top:           val,
			Bottom:        lbl,
			Kind:          1,
			ColorLevel:    cLevel,
			DividerBefore: divider,
			Width:         darwinSlotWidth(metric, val, compact),
		})
		tipParts = append(tipParts, lbl+" "+val)
	}

	var keyBuf strings.Builder
	fmt.Fprintf(&keyBuf, "v=%v|s=%v|c=%v|", visible, layout.SplitItems, compact)
	for _, c := range cells {
		fmt.Fprintf(&keyBuf, "%s:%s:%s:%d:%d:%v:%.0f|", c.ID, c.Top, c.Bottom, c.Kind, c.ColorLevel, c.DividerBefore, c.Width)
	}
	key := keyBuf.String()

	statusItem.mu.Lock()
	if statusItem.shown == key {
		statusItem.mu.Unlock()
		return
	}
	statusItem.shown = key
	statusItem.mu.Unlock()

	cCells := make([]C.BerthStatusCell, len(cells))
	var toFree []*C.char
	allocStr := func(v string) *C.char {
		p := C.CString(v)
		toFree = append(toFree, p)
		return p
	}
	for i, c := range cells {
		cCells[i] = C.BerthStatusCell{
			id:            allocStr(c.ID),
			top:           allocStr(c.Top),
			bottom:        allocStr(c.Bottom),
			kind:          C.int(c.Kind),
			colorLevel:    C.int(c.ColorLevel),
			dividerBefore: boolToCInt(c.DividerBefore),
			width:         C.double(c.Width),
		}
	}
	cTip := allocStr(strings.Join(tipParts, " · "))
	cHint := allocStr(i18n.T("statusbar.drag_hint"))
	var cellsPtr *C.BerthStatusCell
	if len(cCells) > 0 {
		cellsPtr = &cCells[0]
	}
	C.berthStatusItemRender(cellsPtr, C.int(len(cCells)), boolToCInt(visible), boolToCInt(layout.SplitItems), boolToCInt(compact), cTip, cHint)
	for _, p := range toFree {
		C.free(unsafe.Pointer(p))
	}
}

func boolToCInt(v bool) C.int {
	if v {
		return 1
	}
	return 0
}

//export berthStatusItemClicked
func berthStatusItemClicked(x, y, width, height C.double) {
	statusItem.mu.Lock()
	s := statusItem.service
	statusItem.mu.Unlock()
	if s == nil {
		return
	}
	// The card opens right below the item; its own focus loss closes it.
	anchor := application.Rect{X: int(x), Y: int(y) - int(height), Width: int(width), Height: int(height)}
	go s.ToggleCardBelow(anchor)
}

//export berthStatusItemMenu
func berthStatusItemMenu(index C.int) {
	statusItem.mu.Lock()
	s := statusItem.service
	statusItem.mu.Unlock()
	if s != nil && int(index) < len(statusMenu) && statusMenu[index].run != nil {
		go statusMenu[index].run(s)
	}
}
