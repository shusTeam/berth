// Package strip draws the monitor strip as a small premultiplied bitmap, so
// the taskbar item and the floating capsule need no web view.
package strip

import (
	"image"
	"image/color"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"unicode/utf8"

	"berth/internal/monitor"

	"golang.org/x/image/font"
	"golang.org/x/image/font/basicfont"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"
	"golang.org/x/image/vector"
)

// Theme mirrors the palette layer of frontend/src/styles/tokens.css; a test
// keeps the two in step.
type Theme struct {
	Text, Muted         color.NRGBA
	OK, Warn, Danger    color.NRGBA
	Accent, AccentInk   color.NRGBA
	WarnInk, DangerInk  color.NRGBA
	Track, Fill, Stroke color.NRGBA
}

func hex(v uint32, alpha uint8) color.NRGBA {
	return color.NRGBA{uint8(v >> 16), uint8(v >> 8), uint8(v), alpha}
}

var (
	Light = Theme{
		Text: hex(0x181a1f, 255), Muted: hex(0x666b75, 255),
		OK: hex(0x1d8348, 255), Warn: hex(0xd97706, 255), Danger: hex(0xdc2626, 255),
		Accent: hex(0x2563eb, 255), AccentInk: hex(0x1d4ed8, 255),
		WarnInk: hex(0xb45309, 255), DangerInk: hex(0xb91c1c, 255),
		Track: hex(0x12161f, 30), Fill: hex(0xfcfcfd, 228), Stroke: hex(0x12161f, 30),
	}
	Dark = Theme{
		Text: hex(0xeceef2, 255), Muted: hex(0x8b909c, 255),
		OK: hex(0x34c77b, 255), Warn: hex(0xf59e0b, 255), Danger: hex(0xf2645a, 255),
		Accent: hex(0x5b8def, 255), AccentInk: hex(0x8ab8ff, 255),
		WarnInk: hex(0xfbbf24, 255), DangerInk: hex(0xff9c96, 255),
		Track: hex(0xffffff, 38), Fill: hex(0x1b1e24, 232), Stroke: hex(0xffffff, 38),
	}
)

type Options struct {
	Theme          Theme
	Scale          float64
	Height         int
	Bars           bool
	SingleRow      bool
	Mono           bool
	FixedSlots     bool
	MinWidth       int
	AvailableWidth int
	Compression    string // "auto" | "standard" | "compact"
	TextLabels     bool
}

type CellHit struct {
	Metric string
	Rect   image.Rectangle
}

type GridResult struct {
	Image    *image.RGBA
	Hits     []CellHit
	Tier     int
	Overflow bool
}

var (
	fontOnce     sync.Once
	fontData     *opentype.Font
	monoFontOnce sync.Once
	monoFontData *opentype.Font
	// Cached OpenType faces reuse mutable glyph masks and rasterizers.
	renderMu  sync.Mutex
	faces     = map[int]font.Face{}
	monoFaces = map[int]font.Face{}
)

func fontFiles() []string {
	switch runtime.GOOS {
	case "windows":
		root := filepath.Join(os.Getenv("WINDIR"), "Fonts")
		return []string{filepath.Join(root, "seguisb.ttf"), filepath.Join(root, "segoeui.ttf")}
	case "darwin":
		return []string{"/System/Library/Fonts/SFNS.ttf", "/System/Library/Fonts/Helvetica.ttc"}
	}
	return nil
}

func monoFontFiles() []string {
	switch runtime.GOOS {
	case "windows":
		root := filepath.Join(os.Getenv("WINDIR"), "Fonts")
		return []string{
			filepath.Join(root, "consolab.ttf"),
			filepath.Join(root, "CascadiaMono.ttf"),
			filepath.Join(root, "consola.ttf"),
			filepath.Join(root, "seguisb.ttf"),
		}
	case "darwin":
		return []string{
			"/System/Library/Fonts/SFNSMono.ttf",
			"/System/Library/Fonts/Menlo.ttc",
			"/System/Library/Fonts/SFNS.ttf",
		}
	}
	return nil
}

func face(px int) font.Face {
	fontOnce.Do(func() {
		fontData = loadOpenTypeFont(fontFiles())
	})
	if fontData == nil {
		return basicfont.Face7x13
	}
	if cached, ok := faces[px]; ok {
		return cached
	}
	made, err := opentype.NewFace(fontData, &opentype.FaceOptions{Size: float64(px), DPI: 72, Hinting: font.HintingFull})
	if err != nil {
		return basicfont.Face7x13
	}
	faces[px] = made
	return made
}

func monoFace(px int) font.Face {
	monoFontOnce.Do(func() {
		monoFontData = loadOpenTypeFont(monoFontFiles())
	})
	if monoFontData == nil {
		return face(px)
	}
	if cached, ok := monoFaces[px]; ok {
		return cached
	}
	made, err := opentype.NewFace(monoFontData, &opentype.FaceOptions{Size: float64(px), DPI: 72, Hinting: font.HintingFull})
	if err != nil {
		return face(px)
	}
	monoFaces[px] = made
	return made
}

type canvas struct {
	img *image.RGBA
}

func (c canvas) fill(path func(*vector.Rasterizer), col color.NRGBA) {
	bounds := c.img.Bounds()
	r := vector.NewRasterizer(bounds.Dx(), bounds.Dy())
	path(r)
	r.Draw(c.img, bounds, image.NewUniform(col), image.Point{})
}

func circle(r *vector.Rasterizer, cx, cy, radius float32) {
	const k = 0.5522848
	r.MoveTo(cx+radius, cy)
	r.CubeTo(cx+radius, cy+k*radius, cx+k*radius, cy+radius, cx, cy+radius)
	r.CubeTo(cx-k*radius, cy+radius, cx-radius, cy+k*radius, cx-radius, cy)
	r.CubeTo(cx-radius, cy-k*radius, cx-k*radius, cy-radius, cx, cy-radius)
	r.CubeTo(cx+k*radius, cy-radius, cx+radius, cy-k*radius, cx+radius, cy)
	r.ClosePath()
}

func roundRect(r *vector.Rasterizer, x, y, w, h, radius float32) {
	const k = 0.5522848
	radius = float32(math.Min(float64(radius), math.Min(float64(w), float64(h))/2))
	c := radius * (1 - k)
	r.MoveTo(x+radius, y)
	r.LineTo(x+w-radius, y)
	r.CubeTo(x+w-c, y, x+w, y+c, x+w, y+radius)
	r.LineTo(x+w, y+h-radius)
	r.CubeTo(x+w, y+h-c, x+w-c, y+h, x+w-radius, y+h)
	r.LineTo(x+radius, y+h)
	r.CubeTo(x+c, y+h, x, y+h-c, x, y+h-radius)
	r.LineTo(x, y+radius)
	r.CubeTo(x, y+c, x+c, y, x+radius, y)
	r.ClosePath()
}

func (c canvas) text(f font.Face, x, baseline int, s string, col color.NRGBA) {
	d := font.Drawer{Dst: c.img, Src: image.NewUniform(col), Face: f, Dot: fixed.P(x, baseline)}
	d.DrawString(s)
}

func textWidth(f font.Face, s string) int {
	return font.MeasureString(f, s).Ceil()
}

func levelColor(theme Theme, level monitor.Level, mono bool) color.NRGBA {
	switch level {
	case monitor.LevelDim:
		return withAlpha(theme.Muted, 0.72)
	case monitor.LevelUnknown:
		return theme.Muted
	case monitor.LevelInfo:
		if !mono {
			return theme.AccentInk
		}
	case monitor.LevelWarn:
		if !mono {
			return theme.WarnInk
		}
	case monitor.LevelDanger:
		if !mono {
			return theme.DangerInk
		}
	}
	return theme.Text
}

func dotColor(theme Theme, level monitor.Level) color.NRGBA {
	switch level {
	case monitor.LevelDanger:
		return theme.Danger
	case monitor.LevelWarn:
		return theme.Warn
	case monitor.LevelUnknown:
		return theme.Muted
	}
	return theme.OK
}

func px(scale, v float64) int { return int(math.Round(scale * v)) }

type metrics struct {
	font                       font.Face
	gap, bar, barGap, dot, pad int
}

func measure(opt Options, fontPx float64) metrics {
	return metrics{
		font: face(px(opt.Scale, fontPx)), gap: px(opt.Scale, 11), bar: px(opt.Scale, 3),
		barGap: px(opt.Scale, 3), dot: px(opt.Scale, 7), pad: px(opt.Scale, 7),
	}
}

// segmentWidth is measured on the digit-normalized text (or upper-bound slot
// template when FixedSlots is set), so the strip keeps its width steady.
func (m metrics) segmentWidth(s monitor.Segment, opt Options) int {
	key := monitor.MeasurementKey(s.Text)
	if opt.FixedSlots && s.Metric != "" {
		tpl := monitor.MetricSlotTemplate(s.Metric)
		wTpl := textWidth(m.font, tpl)
		wActual := textWidth(m.font, key)
		w := max(wTpl, wActual)
		if opt.Bars && s.Ratio >= 0 {
			w += m.bar + m.barGap
		}
		return w
	}
	w := textWidth(m.font, key)
	if opt.Bars && s.Ratio >= 0 {
		w += m.bar + m.barGap
	}
	return w
}

func (m metrics) rowWidth(row []monitor.Segment, opt Options) int {
	total := 0
	for index, segment := range row {
		if index > 0 {
			total += m.gap
		}
		total += m.segmentWidth(segment, opt)
	}
	return total
}

func (c canvas) drawFixedText(f font.Face, x, slotW, baseline int, metric, raw string, col color.NRGBA) {
	if metric == "network" {
		parts := strings.SplitN(raw, " ", 2)
		if len(parts) == 2 {
			subGap := textWidth(f, " ")
			halfW := max(1, (slotW-subGap)/2)
			for idx, part := range parts {
				subX := x + idx*(halfW+subGap)
				if len(part) > 3 {
					arrow := string([]rune(part)[:1])
					val := string([]rune(part)[1:])
					c.text(f, subX, baseline, arrow, col)
					vw := textWidth(f, val)
					c.text(f, max(subX+textWidth(f, arrow), subX+halfW-vw), baseline, val, col)
				} else {
					c.text(f, subX, baseline, part, col)
				}
			}
			return
		}
	}
	if prefix, suffix, ok := strings.Cut(raw, " "); ok && prefix != "" && suffix != "" {
		c.text(f, x, baseline, prefix, col)
		pw := textWidth(f, prefix+" ")
		sw := textWidth(f, suffix)
		c.text(f, max(x+pw, x+slotW-sw), baseline, suffix, col)
		return
	}
	tw := textWidth(f, raw)
	c.text(f, max(x, x+slotW-tw), baseline, raw, col)
}

func (c canvas) row(m metrics, opt Options, row []monitor.Segment, x, baseline, capHeight int) {
	for index, segment := range row {
		if index > 0 {
			x += m.gap
		}
		col := levelColor(opt.Theme, segment.Level, opt.Mono)
		width := m.segmentWidth(segment, opt)
		textX, textSlotW := x, width
		if opt.Bars && segment.Ratio >= 0 {
			top, height := float32(baseline-capHeight), float32(capHeight)
			c.fill(func(r *vector.Rasterizer) { roundRect(r, float32(x), top, float32(m.bar), height, float32(m.bar)/2) }, opt.Theme.Track)
			filled := height * float32(segment.Ratio)
			if filled > 0 {
				barCol := col
				if segment.Level == monitor.LevelOK {
					barCol = opt.Theme.OK
				}
				c.fill(func(r *vector.Rasterizer) {
					roundRect(r, float32(x), top+height-filled, float32(m.bar), filled, float32(m.bar)/2)
				}, barCol)
			}
			textX = x + m.bar + m.barGap
			textSlotW = width - m.bar - m.barGap
		}
		if opt.FixedSlots && segment.Metric != "" {
			c.drawFixedText(m.font, textX, textSlotW, baseline, segment.Metric, segment.Text, col)
		} else {
			c.text(m.font, textX, baseline, segment.Text, col)
		}
		x += width
	}
}

func nonEmpty(lines [2][]monitor.Segment) [][]monitor.Segment {
	var rows [][]monitor.Segment
	for _, row := range lines {
		if len(row) > 0 {
			rows = append(rows, row)
		}
	}
	return rows
}

// Taskbar draws the status dot and up to two rows on a transparent bitmap of
// the taskbar's height. The bitmap is premultiplied RGBA.
func Taskbar(lines [2][]monitor.Segment, overall monitor.Level, opt Options) *image.RGBA {
	renderMu.Lock()
	defer renderMu.Unlock()
	if opt.Scale <= 0 {
		opt.Scale = 1
	}
	if opt.Height <= 0 {
		opt.Height = px(opt.Scale, 48)
	}
	rows := nonEmpty(lines)
	if opt.SingleRow && len(rows) == 2 {
		rows = [][]monitor.Segment{append(append([]monitor.Segment(nil), rows[0]...), rows[1]...)}
	}
	fontPx := 11.5
	if len(rows) < 2 {
		fontPx = 13
	}
	m := measure(opt, fontPx)
	fm := m.font.Metrics()
	capHeight := fm.CapHeight.Ceil()
	if capHeight <= 0 {
		capHeight = fm.Ascent.Ceil() * 7 / 10
	}
	width := 0
	for _, row := range rows {
		width = max(width, m.rowWidth(row, opt))
	}
	left := m.pad + m.dot + m.pad
	totalW := max(opt.MinWidth, left+width+m.pad)
	img := image.NewRGBA(image.Rect(0, 0, totalW, opt.Height))
	c := canvas{img}
	c.fill(func(r *vector.Rasterizer) {
		circle(r, float32(m.pad)+float32(m.dot)/2, float32(opt.Height)/2, float32(m.dot)/2)
	}, dotColor(opt.Theme, overall))
	rowGap := px(opt.Scale, 7)
	block := len(rows)*capHeight + max(0, len(rows)-1)*rowGap
	top := (opt.Height - block) / 2
	for index, row := range rows {
		c.row(m, opt, row, left, top+index*(capHeight+rowGap)+capHeight, capHeight)
	}
	return img
}

// Capsule draws the collapsed floating form: a rounded pill with the status
// dot and the first readings of the first row.
func Capsule(lines [2][]monitor.Segment, overall monitor.Level, opt Options) *image.RGBA {
	var row []monitor.Segment
	for _, candidate := range nonEmpty(lines) {
		row = candidate
		break
	}
	if len(row) > 2 {
		row = row[:2]
	}
	return CapsuleRows([][]monitor.Segment{row}, overall, opt)
}

// CapsuleRows draws a single-row collapsed pill or a multi-row hover-expanded
// floating capsule from explicit metric segment rows.
func CapsuleRows(rows [][]monitor.Segment, overall monitor.Level, opt Options) *image.RGBA {
	renderMu.Lock()
	defer renderMu.Unlock()
	if opt.Scale <= 0 {
		opt.Scale = 1
	}
	var cleanRows [][]monitor.Segment
	for _, r := range rows {
		if len(r) > 0 {
			cleanRows = append(cleanRows, r)
		}
	}
	m := measure(opt, 12.5)
	fm := m.font.Metrics()
	capHeight := fm.CapHeight.Ceil()
	if capHeight <= 0 {
		capHeight = fm.Ascent.Ceil() * 7 / 10
	}
	side := px(opt.Scale, 11)
	rowGap := px(opt.Scale, 9)
	dividerGap := px(opt.Scale, 11)

	contentW := 0
	for _, r := range cleanRows {
		contentW = max(contentW, m.rowWidth(r, opt))
	}
	left := side + m.dot + m.pad
	width := max(opt.MinWidth, left+contentW+side)

	var height int
	var radius float32
	if len(cleanRows) <= 1 {
		height = px(opt.Scale, 31)
		radius = float32(height) / 2
	} else {
		padY := px(opt.Scale, 9)
		height = padY*2 + len(cleanRows)*capHeight + dividerGap + max(0, len(cleanRows)-2)*rowGap
		radius = float32(px(opt.Scale, 15))
	}

	img := image.NewRGBA(image.Rect(0, 0, width, height))
	c := canvas{img}
	stroke := float32(math.Max(1, math.Round(opt.Scale)))
	c.fill(func(r *vector.Rasterizer) { roundRect(r, 0, 0, float32(width), float32(height), radius) }, opt.Theme.Stroke)
	c.fill(func(r *vector.Rasterizer) {
		roundRect(r, stroke, stroke, float32(width)-2*stroke, float32(height)-2*stroke, max(2, radius-stroke))
	}, opt.Theme.Fill)

	if len(cleanRows) <= 1 {
		c.fill(func(r *vector.Rasterizer) {
			circle(r, float32(side)+float32(m.dot)/2, float32(height)/2, float32(m.dot)/2)
		}, dotColor(opt.Theme, overall))
		if len(cleanRows) == 1 {
			c.row(m, opt, cleanRows[0], left, (height+capHeight)/2, capHeight)
		}
		return img
	}

	padY := px(opt.Scale, 9)
	firstMidY := float32(padY) + float32(capHeight)/2
	c.fill(func(r *vector.Rasterizer) {
		circle(r, float32(side)+float32(m.dot)/2, firstMidY, float32(m.dot)/2)
	}, dotColor(opt.Theme, overall))
	c.row(m, opt, cleanRows[0], left, padY+capHeight, capHeight)

	divY := float32(padY + capHeight + dividerGap/2)
	c.fill(func(r *vector.Rasterizer) {
		roundRect(r, float32(side), divY, float32(width-2*side), stroke, stroke/2)
	}, opt.Theme.Stroke)

	y := padY + capHeight + dividerGap
	for i := 1; i < len(cleanRows); i++ {
		c.row(m, opt, cleanRows[i], left, y+capHeight, capHeight)
		y += capHeight + rowGap
	}
	return img
}

type gridTierSpec struct {
	shortUnit bool
	fontPx    float64
	iconPx    float64
	innerGap  float64
	colGap    float64
	padX      float64
}

func tierSpec(tier int, capsule bool) gridTierSpec {
	switch tier {
	case 1:
		return gridTierSpec{shortUnit: true, fontPx: 11, iconPx: 11, innerGap: 3, colGap: 5, padX: 5}
	case 2:
		return gridTierSpec{shortUnit: true, fontPx: 10, iconPx: 10, innerGap: 2, colGap: 4, padX: 4}
	default:
		if capsule {
			return gridTierSpec{shortUnit: false, fontPx: 11.5, iconPx: 12, innerGap: 4, colGap: 10, padX: 11}
		}
		return gridTierSpec{shortUnit: false, fontPx: 11.5, iconPx: 12, innerGap: 4, colGap: 8, padX: 7}
	}
}

func cellSupportsBar(seg *monitor.Segment) bool {
	if seg == nil || seg.Ratio < 0 {
		return false
	}
	return seg.Metric == "cpu" || seg.Metric == "memory" || seg.Metric == "gpu" || seg.Metric == "sensors"
}

func columnBarExtra(col monitor.GridColumn, barExtra int) int {
	if barExtra <= 0 {
		return 0
	}
	if cellSupportsBar(col.Top) || cellSupportsBar(col.Bottom) {
		return barExtra
	}
	return 0
}

func gridBarExtra(opt Options) int {
	if !opt.Bars {
		return 0
	}
	return max(2, px(opt.Scale, 2.5)) + max(2, px(opt.Scale, 2.5))
}

func flattenGridColumns(cols []monitor.GridColumn) []monitor.GridColumn {
	out := make([]monitor.GridColumn, 0, len(cols)*2)
	for _, col := range cols {
		div := col.DividerBefore
		if col.Top != nil {
			out = append(out, monitor.GridColumn{Top: col.Top, Dev: col.Dev, DividerBefore: div})
			div = false
		}
		if col.Bottom != nil {
			out = append(out, monitor.GridColumn{Top: col.Bottom, Dev: col.Dev, DividerBefore: div})
		}
	}
	return out
}

type tabularMetrics struct {
	chW int
}

func measureTabular(f font.Face) tabularMetrics {
	cw := 1
	for _, s := range []string{"0", "8", "M", "G", "%", "°"} {
		cw = max(cw, textWidth(f, s))
	}
	return tabularMetrics{chW: cw}
}

func cellTabularSpec(tm tabularMetrics, seg *monitor.Segment, shortUnit bool) (charSlots int, fixedW int) {
	if seg == nil {
		return 0, 0
	}
	runeCount := utf8.RuneCountInString(seg.Value)
	var baseSlots int
	switch seg.Metric {
	case "services":
		if shortUnit {
			baseSlots = 3
		} else {
			baseSlots = 5
		}
	case "wild", "agent":
		baseSlots = 2
	case "fan", "rx", "tx", "disk", "ssd":
		if shortUnit {
			baseSlots = 3
		} else {
			baseSlots = 4
		}
	default: // cpu, memory, gpu, sensors, task keep % / ° up to 4 chars ("100%")
		baseSlots = 4
	}
	slots := max(baseSlots, runeCount)
	return slots, slots * tm.chW
}

func columnTabularSpec(tm tabularMetrics, col monitor.GridColumn, shortUnit bool) (charSlots int, valW int) {
	s1, w1 := cellTabularSpec(tm, col.Top, shortUnit)
	s2, w2 := cellTabularSpec(tm, col.Bottom, shortUnit)
	return max(s1, s2), max(w1, w2)
}

func measureGridColumns(f font.Face, cols []monitor.GridColumn, iconPx, innerGap, colGap, sepW, barExtra int, shortUnit bool) ([]int, int) {
	tm := measureTabular(f)
	widths := make([]int, len(cols))
	total := 0
	for i, col := range cols {
		if i > 0 {
			total += colGap
		}
		if col.DividerBefore {
			total += sepW + colGap
		}
		_, valW := columnTabularSpec(tm, col, shortUnit)
		widths[i] = columnBarExtra(col, barExtra) + iconPx + innerGap + valW
		total += widths[i]
	}
	return widths, total
}

func (c canvas) drawDigitCell(f font.Face, cellX, cellW, baseline int, ch rune, col color.NRGBA) {
	s := string(ch)
	rw := textWidth(f, s)
	c.text(f, cellX+(cellW-rw)/2, baseline, s, col)
}

func (c canvas) drawTabularValue(f font.Face, tm tabularMetrics, val string, x int, baseline int, col color.NRGBA) {
	curX := x
	for _, r := range val {
		c.drawDigitCell(f, curX, tm.chW, baseline, r, col)
		curX += tm.chW
	}
}

func (c canvas) drawIconCell(f font.Face, tm tabularMetrics, seg *monitor.Segment, x, colBarW, rowCenterY, capHeight, iconPx, innerGap int, opt Options) {
	if seg == nil {
		return
	}
	txtCol := levelColor(opt.Theme, seg.Level, opt.Mono)
	iconCol := withAlpha(txtCol, 0.58)
	switch seg.Level {
	case monitor.LevelWarn, monitor.LevelDanger, monitor.LevelInfo:
		if !opt.Mono {
			iconCol = withAlpha(txtCol, 0.92)
		}
	case monitor.LevelDim:
		iconCol = withAlpha(opt.Theme.Muted, 0.42)
		txtCol = withAlpha(opt.Theme.Muted, 0.48)
	}
	if colBarW > 0 && cellSupportsBar(seg) {
		barW := max(2, px(opt.Scale, 2.5))
		barH := max(capHeight, iconPx-1)
		barTop := float32(math.Round(float64(rowCenterY) - float64(barH)/2.0))
		c.fill(func(r *vector.Rasterizer) {
			roundRect(r, float32(x), barTop, float32(barW), float32(barH), float32(barW)/2)
		}, opt.Theme.Track)
		if seg.Ratio > 0 {
			filled := float32(barH) * float32(seg.Ratio)
			barCol := txtCol
			if seg.Level == monitor.LevelOK {
				barCol = opt.Theme.OK
			}
			c.fill(func(r *vector.Rasterizer) {
				roundRect(r, float32(x), barTop+float32(barH)-filled, float32(barW), filled, float32(barW)/2)
			}, barCol)
		}
	}
	iconX := x + colBarW
	iconY := int(math.Round(float64(rowCenterY) - float64(iconPx)/2.0))
	prog := -1.0
	if seg.Metric == "task" && seg.Ratio >= 0 {
		prog = seg.Ratio
	}
	c.drawMetricIcon(seg.Icon, iconX, iconY, iconPx, iconCol, prog)
	baseline := int(math.Round(float64(rowCenterY) + float64(capHeight)/2.0))
	valStartX := iconX + iconPx + innerGap
	c.drawTabularValue(f, tm, seg.Value, valStartX, baseline, txtCol)
}

// TaskbarGrid draws the 12-item pure icon + left-aligned tabular value two-row (or single-row) grid
// with 3-tier automatic compression and per-cell hit rectangles.
func TaskbarGrid(layout monitor.Layout, snap monitor.Snapshot, opt Options) GridResult {
	renderMu.Lock()
	defer renderMu.Unlock()
	if opt.Scale <= 0 {
		opt.Scale = 1
	}
	if opt.Height <= 0 {
		opt.Height = px(opt.Scale, 47)
	}
	tiers := []int{0, 1, 2}
	switch opt.Compression {
	case "standard":
		tiers = []int{0}
	case "compact":
		tiers = []int{2}
	}

	chosenTier := tiers[len(tiers)-1]
	overflow := false
	var cols []monitor.GridColumn
	var colWidths []int
	var f font.Face
	var spec gridTierSpec
	var contentW int
	sepW := max(1, px(opt.Scale, 1))
	barExtra := gridBarExtra(opt)

	for _, t := range tiers {
		sp := tierSpec(t, false)
		fc := monoFace(px(opt.Scale, sp.fontPx))
		cs := layout.BuildGrid(snap, sp.shortUnit)
		if opt.SingleRow {
			cs = flattenGridColumns(cs)
		}
		ws, cw := measureGridColumns(fc, cs, px(opt.Scale, sp.iconPx), px(opt.Scale, sp.innerGap), px(opt.Scale, sp.colGap), sepW, barExtra, sp.shortUnit)
		totalNeed := cw + 2*px(opt.Scale, sp.padX)
		cols, colWidths, f, spec, contentW, chosenTier = cs, ws, fc, sp, cw, t
		if opt.AvailableWidth <= 0 || totalNeed <= opt.AvailableWidth {
			break
		}
		if t == tiers[len(tiers)-1] && opt.AvailableWidth > 0 && totalNeed > opt.AvailableWidth {
			overflow = true
		}
	}

	padX := px(opt.Scale, spec.padX)
	iconPx := px(opt.Scale, spec.iconPx)
	innerGap := px(opt.Scale, spec.innerGap)
	colGap := px(opt.Scale, spec.colGap)
	totalW := max(opt.MinWidth, contentW+2*padX)
	if len(cols) == 0 {
		dotD := px(opt.Scale, 7)
		totalW = max(opt.MinWidth, 2*padX+dotD)
		img := image.NewRGBA(image.Rect(0, 0, totalW, opt.Height))
		c := canvas{img}
		c.fill(func(r *vector.Rasterizer) {
			circle(r, float32(totalW)/2, float32(opt.Height)/2, float32(dotD)/2)
		}, dotColor(opt.Theme, snap.Overall))
		return GridResult{Image: img, Tier: chosenTier}
	}

	img := image.NewRGBA(image.Rect(0, 0, totalW, opt.Height))
	c := canvas{img}
	fm := f.Metrics()
	capH := fm.CapHeight.Ceil()
	if capH <= 0 {
		capH = fm.Ascent.Ceil() * 7 / 10
	}
	rowH := max(iconPx, capH) + px(opt.Scale, 3)
	rowGap := px(opt.Scale, 3)
	blockH := 2*rowH + rowGap
	if opt.SingleRow {
		blockH = rowH
	}
	topY := int(math.Round(float64(opt.Height-blockH) / 2.0))
	r1Center := int(math.Round(float64(topY) + float64(rowH)/2.0))
	r2Center := int(math.Round(float64(topY+rowH+rowGap) + float64(rowH)/2.0))
	midCenter := int(math.Round(float64(topY) + float64(blockH)/2.0))

	var hits []CellHit
	tm := measureTabular(f)
	x := max(padX, (totalW-contentW)/2)
	for i, col := range cols {
		if i > 0 {
			x += colGap
		}
		if col.DividerBefore {
			c.fill(func(r *vector.Rasterizer) {
				roundRect(r, float32(x), float32(topY+2), float32(sepW), float32(max(4, blockH-4)), float32(sepW)/2)
			}, withAlpha(opt.Theme.Text, 0.22))
			x += sepW + colGap
		}
		w := colWidths[i]
		colBarW := columnBarExtra(col, barExtra)
		if !opt.SingleRow && (col.Top != nil) != (col.Bottom != nil) {
			sole := col.Top
			if sole == nil {
				sole = col.Bottom
			}
			c.drawIconCell(f, tm, sole, x, colBarW, midCenter, capH, iconPx, innerGap, opt)
			hits = append(hits, CellHit{Metric: sole.Metric, Rect: image.Rect(x, topY, x+w, topY+blockH)})
		} else {
			if col.Top != nil {
				c.drawIconCell(f, tm, col.Top, x, colBarW, r1Center, capH, iconPx, innerGap, opt)
				hits = append(hits, CellHit{Metric: col.Top.Metric, Rect: image.Rect(x, topY, x+w, topY+rowH)})
			}
			if col.Bottom != nil {
				c.drawIconCell(f, tm, col.Bottom, x, colBarW, r2Center, capH, iconPx, innerGap, opt)
				hits = append(hits, CellHit{Metric: col.Bottom.Metric, Rect: image.Rect(x, topY+rowH+rowGap, x+w, topY+blockH)})
			}
		}
		x += w
	}
	return GridResult{Image: img, Hits: hits, Tier: chosenTier, Overflow: overflow}
}

// CapsuleGrid draws the collapsed floating pill using the same 12-item two-row grid plus status dot.
func CapsuleGrid(layout monitor.Layout, snap monitor.Snapshot, opt Options) GridResult {
	renderMu.Lock()
	defer renderMu.Unlock()
	if opt.Scale <= 0 {
		opt.Scale = 1
	}
	sp := tierSpec(0, true)
	if opt.Compression == "compact" {
		sp = tierSpec(1, true)
	}
	f := monoFace(px(opt.Scale, sp.fontPx))
	cols := layout.BuildGrid(snap, sp.shortUnit)
	sepW := max(1, px(opt.Scale, 1))
	iconPx := px(opt.Scale, sp.iconPx)
	innerGap := px(opt.Scale, sp.innerGap)
	colGap := px(opt.Scale, sp.colGap)
	side := px(opt.Scale, 13)
	dotD := px(opt.Scale, 9)
	dotGap := px(opt.Scale, 9)
	barExtra := gridBarExtra(opt)
	colWidths, contentW := measureGridColumns(f, cols, iconPx, innerGap, colGap, sepW, barExtra, sp.shortUnit)

	fm := f.Metrics()
	capH := fm.CapHeight.Ceil()
	if capH <= 0 {
		capH = fm.Ascent.Ceil() * 7 / 10
	}
	rowH := max(iconPx, capH) + px(opt.Scale, 3)
	rowGap := px(opt.Scale, 3)
	padY := px(opt.Scale, 7)
	blockH := 2*rowH + rowGap
	height := padY*2 + blockH
	left := side + dotD + dotGap
	width := max(opt.MinWidth, left+contentW+side)
	radius := float32(px(opt.Scale, 17))

	img := image.NewRGBA(image.Rect(0, 0, width, height))
	c := canvas{img}
	stroke := float32(math.Max(1, math.Round(opt.Scale)))
	c.fill(func(r *vector.Rasterizer) { roundRect(r, 0, 0, float32(width), float32(height), radius) }, opt.Theme.Stroke)
	c.fill(func(r *vector.Rasterizer) {
		roundRect(r, stroke, stroke, float32(width)-2*stroke, float32(height)-2*stroke, max(2, radius-stroke))
	}, opt.Theme.Fill)
	c.fill(func(r *vector.Rasterizer) {
		circle(r, float32(side)+float32(dotD)/2, float32(height)/2, float32(dotD)/2)
	}, dotColor(opt.Theme, snap.Overall))

	topY := padY
	r1Center := int(math.Round(float64(topY) + float64(rowH)/2.0))
	r2Center := int(math.Round(float64(topY+rowH+rowGap) + float64(rowH)/2.0))
	midCenter := int(math.Round(float64(topY) + float64(blockH)/2.0))
	var hits []CellHit
	tm := measureTabular(f)
	x := left
	for i, col := range cols {
		if i > 0 {
			x += colGap
		}
		if col.DividerBefore {
			c.fill(func(r *vector.Rasterizer) {
				roundRect(r, float32(x), float32(topY+2), float32(sepW), float32(blockH-4), float32(sepW)/2)
			}, withAlpha(opt.Theme.Text, 0.22))
			x += sepW + colGap
		}
		w := colWidths[i]
		colBarW := columnBarExtra(col, barExtra)
		if (col.Top != nil) != (col.Bottom != nil) {
			sole := col.Top
			if sole == nil {
				sole = col.Bottom
			}
			c.drawIconCell(f, tm, sole, x, colBarW, midCenter, capH, iconPx, innerGap, opt)
			hits = append(hits, CellHit{Metric: sole.Metric, Rect: image.Rect(x, topY, x+w, topY+blockH)})
		} else {
			if col.Top != nil {
				c.drawIconCell(f, tm, col.Top, x, colBarW, r1Center, capH, iconPx, innerGap, opt)
				hits = append(hits, CellHit{Metric: col.Top.Metric, Rect: image.Rect(x, topY, x+w, topY+rowH)})
			}
			if col.Bottom != nil {
				c.drawIconCell(f, tm, col.Bottom, x, colBarW, r2Center, capH, iconPx, innerGap, opt)
				hits = append(hits, CellHit{Metric: col.Bottom.Metric, Rect: image.Rect(x, topY+rowH+rowGap, x+w, topY+blockH)})
			}
		}
		x += w
	}
	return GridResult{Image: img, Hits: hits}
}
