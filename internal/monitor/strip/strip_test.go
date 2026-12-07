package strip

import (
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"

	"berth/internal/monitor"
)

func ptr(v float64) *float64 { return &v }

func TestConcurrentRenderingWithSharedFontSizes(t *testing.T) {
	lines, level := sample(75)
	options := Options{Theme: Dark, Scale: 1, Height: 48, Bars: true}
	var workers sync.WaitGroup
	for range 6 {
		workers.Go(func() {
			for range 20 {
				Taskbar(lines, level, options)
				Capsule(lines, level, options)
				Menu(MenuModel{}, -1, options)
			}
		})
	}
	workers.Wait()
}

func sample(cpu float64) ([2][]monitor.Segment, monitor.Level) {
	s := monitor.Snapshot{CPUPercent: cpu, MemPercent: 68, NetRxBps: 24 << 10, NetTxBps: 3 << 10, DevKnown: true, RunningServices: 3,
		SSDFreeGB: ptr(498), Sensors: monitor.Sensors{GPUPercent: ptr(20), GPUTempC: ptr(41)}}
	monitor.Evaluate(&s, monitor.DefaultThresholds())
	layout := monitor.Layout{Rows: monitor.DefaultRows, Enabled: []string{"cpu", "gpu", "memory", "sensors", "network", "services"}}
	return layout.Lines(s), s.Overall
}

func TestWidthHoldsAcrossDigitCountsAndGrowsForWiderValues(t *testing.T) {
	opt := Options{Theme: Dark, Scale: 1, Height: 48, Bars: true}
	one, _ := sample(9)
	two, _ := sample(10)
	three, _ := sample(100)
	a, b, c := Taskbar(one, monitor.LevelOK, opt), Taskbar(two, monitor.LevelOK, opt), Taskbar(three, monitor.LevelOK, opt)
	if a.Bounds() != b.Bounds() {
		t.Fatalf("9%% and 10%% must not change the strip width: %v %v", a.Bounds(), b.Bounds())
	}
	if c.Bounds().Dx() <= b.Bounds().Dx() {
		t.Fatal("100% must widen the strip instead of being cut")
	}
	if a.Bounds().Dy() != 48 {
		t.Fatalf("height %d", a.Bounds().Dy())
	}
	if Taskbar([2][]monitor.Segment{}, monitor.LevelOK, opt).Bounds().Dx() <= 0 {
		t.Fatal("an empty layout still shows the status dot")
	}
}

func TestThemeMatchesDesignTokens(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "frontend", "src", "styles", "tokens.css"))
	if err != nil {
		t.Fatal(err)
	}
	blocks := strings.SplitN(string(raw), `[data-theme="dark"]`, 2)
	if len(blocks) != 2 {
		t.Fatal("dark theme block not found")
	}
	token := func(block, name string) string {
		m := regexp.MustCompile(`--palette-` + name + `:\s*(#[0-9a-fA-F]{6})`).FindStringSubmatch(block)
		if m == nil {
			t.Fatalf("token %s missing", name)
		}
		return strings.ToLower(m[1])
	}
	hexOf := func(c color.NRGBA) string { return fmt.Sprintf("#%02x%02x%02x", c.R, c.G, c.B) }
	for index, theme := range []Theme{Light, Dark} {
		for name, got := range map[string]color.NRGBA{"ink": theme.Text, "ink-muted": theme.Muted, "ok": theme.OK, "warn": theme.Warn,
			"danger": theme.Danger, "accent": theme.Accent} {
			if want := token(blocks[index], name); hexOf(got) != want {
				t.Errorf("theme %d %s: strip %s, tokens.css %s", index, name, hexOf(got), want)
			}
		}
	}
}

func TestTaskbarGridZeroWidthJumpAndCompressionTiers(t *testing.T) {
	layout := monitor.Layout{Rows: monitor.DefaultRows, Enabled: monitor.Metrics}
	calm := monitor.Snapshot{CPUPercent: 6, MemPercent: 54, NetRxBps: 1.2 * 1024 * 1024, NetTxBps: 100 * 1024, DiskReadBps: 3.4 * 1024 * 1024,
		DevKnown: true, RunningServices: 4, WildProcesses: 1, ActiveTaskCount: 1, ActiveTaskPct: 5, PendingApprovals: 1, SSDFreeGB: ptr(61), BatteryPercent: ptr(76), Sensors: monitor.Sensors{GPUPercent: ptr(6), CPUTempC: ptr(52), FanRPM: ptr(1200)}}
	monitor.Evaluate(&calm, monitor.DefaultThresholds())

	busy := calm
	busy.CPUPercent = 100
	busy.MemPercent = 100
	busy.NetRxBps = 512 * 1024
	busy.NetTxBps = 8.9 * 1024 * 1024
	busy.DiskReadBps = 240 * 1024 * 1024
	busy.SSDFreeGB = ptr(1450)
	busy.BatteryPercent = ptr(100)
	busy.Sensors.GPUPercent = ptr(100)
	busy.Sensors.CPUTempC = ptr(100)
	busy.FailedServices = 1
	busy.WildProcesses = 44
	busy.ActiveTaskCount = 1
	busy.ActiveTaskPct = 100
	busy.PendingApprovals = 2
	monitor.Evaluate(&busy, monitor.DefaultThresholds())

	opt := Options{Theme: Dark, Scale: 1, Height: 47}
	rCalm := TaskbarGrid(layout, calm, opt)
	rBusy := TaskbarGrid(layout, busy, opt)
	if rCalm.Image.Bounds().Dx() != rBusy.Image.Bounds().Dx() {
		t.Fatalf("expected 0px width jump across calm/busy/task/approvals, got %d vs %d", rCalm.Image.Bounds().Dx(), rBusy.Image.Bounds().Dx())
	}
	if len(rCalm.Hits) < 13 {
		t.Fatalf("expected hit rects for all 13 metrics (14 cells), got %d", len(rCalm.Hits))
	}

	// Verify 3-tier automatic compression without hiding any cells
	fullW := rCalm.Image.Bounds().Dx()
	rShort := TaskbarGrid(layout, calm, Options{Theme: Dark, Scale: 1, Height: 47, AvailableWidth: fullW - 10})
	if rShort.Tier == 0 || len(rShort.Hits) != len(rCalm.Hits) {
		t.Fatalf("expected compression tier > 0 keeping all cells, got tier=%d hits=%d", rShort.Tier, len(rShort.Hits))
	}
	rOver := TaskbarGrid(layout, calm, Options{Theme: Dark, Scale: 1, Height: 47, AvailableWidth: 80})
	if rOver.Tier != 2 || !rOver.Overflow || len(rOver.Hits) != len(rCalm.Hits) {
		t.Fatalf("expected tier 2 overflow=true keeping all cells, got tier=%d overflow=%v hits=%d", rOver.Tier, rOver.Overflow, len(rOver.Hits))
	}

	// Verify single active dev metric (e.g. only wild=14) and mixed 1/2/3-digit readings keep 0px jump and full-height centered hit rect
	loneWild := monitor.Snapshot{
		CPUPercent: 21, MemPercent: 59,
		NetRxBps: 27 * 1024, NetTxBps: 824 * 1024,
		DiskReadBps: 20 * 1024 * 1024,
		SSDFreeGB:   ptr(262),
		DevKnown:    true, WildProcesses: 14,
		Sensors: monitor.Sensors{GPUPercent: ptr(8), GPUTempC: ptr(40)},
	}
	monitor.Evaluate(&loneWild, monitor.DefaultThresholds())
	rWild := TaskbarGrid(layout, loneWild, Options{Theme: Dark, Scale: 1.5, Height: 71, Bars: true})
	loneWildFull := loneWild
	loneWildFull.CPUPercent = 100
	loneWildFull.MemPercent = 100
	loneWildFull.NetRxBps = 999 * 1024
	loneWildFull.DiskReadBps = 240 * 1024 * 1024
	loneWildFull.Sensors = monitor.Sensors{GPUPercent: ptr(100), GPUTempC: ptr(100)}
	monitor.Evaluate(&loneWildFull, monitor.DefaultThresholds())
	rWildFull := TaskbarGrid(layout, loneWildFull, Options{Theme: Dark, Scale: 1.5, Height: 71, Bars: true})
	if rWild.Image.Bounds().Dx() != rWildFull.Image.Bounds().Dx() {
		t.Fatalf("expected 0px width jump between 1/2-digit and 3-digit readings at 150%%, got %d vs %d", rWild.Image.Bounds().Dx(), rWildFull.Image.Bounds().Dx())
	}
	var wildHit *CellHit
	for i := range rWild.Hits {
		if rWild.Hits[i].Metric == "wild" {
			wildHit = &rWild.Hits[i]
		}
	}
	if wildHit == nil || wildHit.Rect.Dy() <= rWild.Hits[0].Rect.Dy() {
		t.Fatalf("expected lone wild cell hit rect to span full two-row block height, got %+v vs row %+v", wildHit, rWild.Hits[0])
	}
	if dir := os.Getenv("BERTH_STRIP_SAMPLES"); dir != "" {
		bg := image.NewRGBA(rWild.Image.Bounds())
		draw.Draw(bg, bg.Bounds(), image.NewUniform(color.NRGBA{0x1f, 0x19, 0x22, 255}), image.Point{}, draw.Src)
		draw.Draw(bg, bg.Bounds(), rWild.Image, image.Point{}, draw.Over)
		if f, err := os.Create(filepath.Join(dir, "taskbar-grid-dark-150.png")); err == nil {
			_ = png.Encode(f, bg)
			_ = f.Close()
		}
	}
}

// BERTH_STRIP_SAMPLES=<dir> writes the review sheet.
func TestWriteSamples(t *testing.T) {
	dir := os.Getenv("BERTH_STRIP_SAMPLES")
	if dir == "" {
		t.Skip("set BERTH_STRIP_SAMPLES to write samples")
	}
	normal, level := sample(7)
	hot := monitor.Snapshot{CPUPercent: 97, MemPercent: 91, NetRxBps: 3 << 20, NetTxBps: 512 << 10, DevKnown: true, RunningServices: 2, FailedServices: 1,
		Sensors: monitor.Sensors{GPUPercent: ptr(88), GPUTempC: ptr(84)}}
	monitor.Evaluate(&hot, monitor.DefaultThresholds())
	layout := monitor.Layout{Rows: monitor.DefaultRows, Enabled: []string{"cpu", "gpu", "memory", "sensors", "network", "services"}}
	hotLines := layout.Lines(hot)
	for _, scale := range []float64{1, 1.5, 2} {
		for name, theme := range map[string]Theme{"dark": Dark, "light": Light} {
			bg := color.NRGBA{0x20, 0x20, 0x20, 255}
			if name == "light" {
				bg = color.NRGBA{0xee, 0xf1, 0xf6, 255}
			}
			h := int(48 * scale)
			parts := []*image.RGBA{
				Taskbar(normal, level, Options{Theme: theme, Scale: scale, Height: h, Bars: true}),
				Taskbar(hotLines, hot.Overall, Options{Theme: theme, Scale: scale, Height: h, Bars: true}),
				Taskbar(normal, level, Options{Theme: theme, Scale: scale, Height: h}),
				Taskbar(normal, level, Options{Theme: theme, Scale: scale, Height: h, Mono: true}),
				Capsule(normal, level, Options{Theme: theme, Scale: scale, Bars: true}),
				Capsule(hotLines, hot.Overall, Options{Theme: theme, Scale: scale, Bars: true}),
			}
			gap := int(20 * scale)
			width, height := gap, 0
			for _, part := range parts {
				width += part.Bounds().Dx() + gap
				height = max(height, part.Bounds().Dy())
			}
			sheet := image.NewRGBA(image.Rect(0, 0, width, height+gap))
			draw.Draw(sheet, sheet.Bounds(), image.NewUniform(bg), image.Point{}, draw.Src)
			x := gap
			for _, part := range parts {
				y := (sheet.Bounds().Dy() - part.Bounds().Dy()) / 2
				draw.Draw(sheet, part.Bounds().Add(image.Pt(x, y)), part, image.Point{}, draw.Over)
				x += part.Bounds().Dx() + gap
			}
			file, err := os.Create(filepath.Join(dir, fmt.Sprintf("strip-%s-%.0f.png", name, scale*100)))
			if err != nil {
				t.Fatal(err)
			}
			if err := png.Encode(file, sheet); err != nil {
				t.Fatal(err)
			}
			file.Close()
		}
	}
}

func TestMenuHitRectsAndSingleRow(t *testing.T) {
	on := true
	model := MenuModel{Title: "设备正常", Summary: "↓24K ↑03K", Level: monitor.LevelOK,
		Gauges:  []Gauge{{"CPU", "07%", 0.07, monitor.LevelOK}, {"内存", "91%", 0.91, monitor.LevelWarn}, {"显卡", "20%", 0.2, monitor.LevelOK}, {"温度", "41°C", -1, monitor.LevelOK}},
		Entries: []MenuEntry{{Label: "显示在", Options: []string{"任务栏", "桌面悬浮", "不显示"}, Selected: 0}, {Label: "排版", Options: []string{"两行", "单行"}}, {Label: "迷你占用条", Checked: &on}, {Separator: true}, {Label: "打开 Berth"}}}
	img, rects, targets := Menu(model, 1, Options{Theme: Dark, Scale: 1.5})
	want := []Target{{0, 0}, {0, 1}, {0, 2}, {1, 0}, {1, 1}, {2, -1}, {4, -1}}
	if len(rects) != len(want) {
		t.Fatalf("targets %v", targets)
	}
	for index, target := range targets {
		if target != want[index] || rects[index].Empty() || !rects[index].In(img.Bounds()) {
			t.Fatalf("hit %d: %v %v", index, target, rects[index])
		}
		for other := index + 1; other < len(rects); other++ {
			if rects[index].Overlaps(rects[other]) {
				t.Fatalf("hits %d and %d overlap", index, other)
			}
		}
	}
	lines, level := sample(7)
	two := Taskbar(lines, level, Options{Theme: Dark, Scale: 1, Height: 48})
	one := Taskbar(lines, level, Options{Theme: Dark, Scale: 1, Height: 48, SingleRow: true})
	if one.Bounds().Dx() <= two.Bounds().Dx() || one.Bounds().Dy() != 48 {
		t.Fatalf("single row %v, two rows %v", one.Bounds(), two.Bounds())
	}
	if dir := os.Getenv("BERTH_STRIP_SAMPLES"); dir != "" {
		for name, theme := range map[string]Theme{"dark": Dark, "light": Light} {
			menu, _, _ := Menu(model, 6, Options{Theme: theme, Scale: 1.5})
			file, _ := os.Create(filepath.Join(dir, "menu-"+name+".png"))
			_ = png.Encode(file, menu)
			file.Close()
		}
	}
}
