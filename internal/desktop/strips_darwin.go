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
	"math"
	"strings"
	"sync"
	"unicode/utf16"
	"unicode/utf8"
	"unsafe"

	"berth/internal/i18n"
	"berth/internal/monitor"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// The menu bar item follows DevStop: the width is measured on the
// digit-normalized text and cached, and nothing is sent when the text is unchanged.
var statusItem struct {
	mu       sync.Mutex
	service  *Service
	shown    string
	widthKey string
	width    float64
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
	demand := s.engine.Sampler.Demand()
	demand.StatusBarVisible = true
	s.engine.Sampler.SetDemand(demand)
	s.drawStatusItem()
}

func (s *Service) closeMonitorStrips()      {}
func (s *Service) applyStrips(Appearance)   { s.drawStatusItem() }
func (s *Service) StripStatus() StripStatus { return StripStatus{} }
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

func textWidth(text string) float64 {
	raw := C.CString(text)
	defer C.free(unsafe.Pointer(raw))
	return float64(C.berthStatusTextWidth(raw))
}

func statusGridText(columns []monitor.GridColumn, short, colour bool) ([2]string, [2][]C.int) {
	glyphs := map[string]string{
		"cpu": "▣", "gpu": "▤", "memory": "▥", "sensors": "♨", "fan": "✣", "rx": "↓", "tx": "↑",
		"disk": "▱", "ssd": "▰", "services": "◈", "wild": "◎", "task": "◷", "agent": "!",
	}
	var rows [2]strings.Builder
	var warning [2][]C.int
	for index, column := range columns {
		cells := [2]*monitor.Segment{column.Top, column.Bottom}
		width := 0
		for _, cell := range cells {
			if cell != nil {
				width = max(width, 2+max(utf8.RuneCountInString(cell.Value), utf8.RuneCountInString(monitor.ValueSlotTemplate(cell.Icon, short))))
			}
		}
		for indexRow, cell := range cells {
			row := &rows[indexRow]
			if column.DividerBefore {
				row.WriteString(" │ ")
			} else if index > 0 {
				row.WriteByte(' ')
			}
			if cell == nil {
				row.WriteString(strings.Repeat(" ", width))
				continue
			}
			value := glyphs[cell.Icon] + " " + cell.Value
			if colour && (cell.Level == monitor.LevelWarn || cell.Level == monitor.LevelDanger) {
				warning[indexRow] = append(warning[indexRow], C.int(len(utf16.Encode([]rune(row.String())))), C.int(len(utf16.Encode([]rune(value)))))
			}
			row.WriteString(value)
			row.WriteString(strings.Repeat(" ", max(0, width-utf8.RuneCountInString(value))))
		}
	}
	return [2]string{rows[0].String(), rows[1].String()}, warning
}

func (s *Service) drawStatusItem() {
	_, snapshot := s.engine.Sampler.MonitorLines()
	layout := s.engine.Sampler.StatusLayout()
	demand := s.engine.Sampler.Demand()
	visible := layout.Enabled && (layout.ShowWhileWindowOpen || !demand.WindowVisible)
	short := layout.CompressionMode == "compact"
	colour := layout.ColorMode != "mono" && !s.appearance().StripMono
	grid := monitor.Layout{Rows: layout.Rows, Enabled: layout.EnabledMetrics, DevVisible: s.engine.Sampler.DevVisible()}.BuildGrid(snapshot, short)
	rows, warnings := statusGridText(grid, short, colour)
	first, second := rows[0], rows[1]
	branded := layout.ShowLogo || (first == "" && second == "")
	key := first + "\n" + second
	for _, row := range warnings {
		for _, position := range row {
			key += string(rune(position + 1))
		}
	}
	if branded {
		key += "\nlogo"
	}
	if !visible {
		key = "hidden"
	}
	statusItem.mu.Lock()
	if statusItem.shown == key {
		statusItem.mu.Unlock()
		return
	}
	statusItem.shown = key
	widthKey := monitor.MeasurementKey(first) + "\n" + monitor.MeasurementKey(second)
	if branded {
		widthKey += "\nlogo"
	}
	if statusItem.widthKey != widthKey {
		statusItem.widthKey = widthKey
		w1 := textWidth(monitor.MeasurementKey(first))
		w2 := textWidth(monitor.MeasurementKey(second))
		if branded {
			switch {
			case first == "" && second == "":
				w1 = 14
			case first == "":
				w2 += 18
			default:
				w1 += 18
			}
		}
		statusItem.width = math.Ceil(math.Max(w1, w2)) + 4
	}
	width := statusItem.width
	statusItem.mu.Unlock()

	warnFirst, warnSecond := warnings[0], warnings[1]
	ptr := func(values []C.int) *C.int {
		if len(values) == 0 {
			return nil
		}
		return &values[0]
	}
	tooltip := first
	if second != "" {
		if tooltip != "" {
			tooltip += " · " + second
		} else {
			tooltip = second
		}
	}
	dragHint := i18n.T("statusbar.drag_hint")
	cFirst, cSecond, cTip, cHint := C.CString(first), C.CString(second), C.CString(tooltip), C.CString(dragHint)
	defer C.free(unsafe.Pointer(cFirst))
	defer C.free(unsafe.Pointer(cSecond))
	defer C.free(unsafe.Pointer(cTip))
	defer C.free(unsafe.Pointer(cHint))
	flag := func(v bool) C.int {
		if v {
			return 1
		}
		return 0
	}
	C.berthStatusItemUpdate(cFirst, cSecond, flag(branded), C.double(width), flag(visible),
		ptr(warnFirst), C.int(len(warnFirst)/2), ptr(warnSecond), C.int(len(warnSecond)/2), cTip, cHint)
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
