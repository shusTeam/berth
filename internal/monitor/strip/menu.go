package strip

import (
	"image"
	"image/color"
	"os"
	"path/filepath"
	"runtime"
	"sync"

	"berth/internal/monitor"

	"golang.org/x/image/font"
	"golang.org/x/image/font/basicfont"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/vector"
)

// MenuEntry is one row of the strip's panel: a command, a switch (Checked)
// or a choice between Options, of which exactly one is Selected.
type MenuEntry struct {
	Label     string
	Checked   *bool
	Options   []string
	Selected  int
	Separator bool
}

// Gauge is one tile of the panel's reading grid; Ratio below 0 draws no bar.
type Gauge struct {
	Label, Value string
	Ratio        float64
	Level        monitor.Level
}

type MenuModel struct {
	Title   string
	Summary string
	Level   monitor.Level
	Gauges  []Gauge
	Entries []MenuEntry
}

// Target says what a hit rectangle stands for: an entry, and for a choice
// the option inside it (-1 otherwise).
type Target struct{ Entry, Option int }

var (
	cjkOnce     sync.Once
	cjkFont     *opentype.Font
	cjkBoldFont *opentype.Font
	cjkFace     = map[int]font.Face{}
	cjkBoldFace = map[int]font.Face{}
)

func cjkFiles() []string {
	switch runtime.GOOS {
	case "windows":
		root := filepath.Join(os.Getenv("WINDIR"), "Fonts")
		return []string{
			filepath.Join(root, "msyh.ttc"),
			filepath.Join(root, "msyhbd.ttc"),
			filepath.Join(root, "segoeui.ttf"),
			filepath.Join(root, "simsun.ttc"),
		}
	case "darwin":
		return []string{"/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/STHeiti Medium.ttc"}
	}
	return nil
}

func cjkBoldFiles() []string {
	switch runtime.GOOS {
	case "windows":
		root := filepath.Join(os.Getenv("WINDIR"), "Fonts")
		return []string{
			filepath.Join(root, "msyhbd.ttc"),
			filepath.Join(root, "seguisb.ttf"),
			filepath.Join(root, "msyh.ttc"),
			filepath.Join(root, "segoeui.ttf"),
		}
	case "darwin":
		return []string{"/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/STHeiti Medium.ttc"}
	}
	return nil
}

func loadOpenTypeFont(paths []string) *opentype.Font {
	for _, name := range paths {
		raw, err := os.ReadFile(name)
		if err != nil {
			continue
		}
		if collection, err := opentype.ParseCollection(raw); err == nil && collection.NumFonts() > 0 {
			if parsed, err := collection.Font(0); err == nil {
				return parsed
			}
		}
		if parsed, err := opentype.Parse(raw); err == nil {
			return parsed
		}
	}
	return nil
}

func ensureLabelFonts() {
	cjkOnce.Do(func() {
		cjkFont = loadOpenTypeFont(cjkFiles())
		cjkBoldFont = loadOpenTypeFont(cjkBoldFiles())
		if cjkBoldFont == nil {
			cjkBoldFont = cjkFont
		}
	})
}

// labelFace covers Chinese labels, which the digit face has no glyphs for.
func labelFace(px int) font.Face {
	ensureLabelFonts()
	if cjkFont == nil {
		return basicfont.Face7x13
	}
	if cached, ok := cjkFace[px]; ok {
		return cached
	}
	made, err := opentype.NewFace(cjkFont, &opentype.FaceOptions{Size: float64(px), DPI: 72, Hinting: font.HintingFull})
	if err != nil {
		return basicfont.Face7x13
	}
	cjkFace[px] = made
	return made
}

func labelTitleFace(px int) font.Face {
	ensureLabelFonts()
	if cjkBoldFont == nil {
		return labelFace(px)
	}
	if cached, ok := cjkBoldFace[px]; ok {
		return cached
	}
	made, err := opentype.NewFace(cjkBoldFont, &opentype.FaceOptions{Size: float64(px), DPI: 72, Hinting: font.HintingFull})
	if err != nil {
		return labelFace(px)
	}
	cjkBoldFace[px] = made
	return made
}

type menuPalette struct {
	bg       color.NRGBA
	tileBg   color.NRGBA
	hover    color.NRGBA
	border   color.NRGBA
	sep      color.NRGBA
	segTrack color.NRGBA
	accent   color.NRGBA
}

func (t Theme) panelPalette() menuPalette {
	if t == Dark {
		accent := t.Accent
		if accent.A == 0 {
			accent = hex(0x3b82f6, 255)
		}
		return menuPalette{
			bg:       hex(0x1c1c22, 255),
			tileBg:   hex(0x24252d, 255),
			hover:    hex(0x2b2d37, 255),
			border:   hex(0x323440, 255),
			sep:      hex(0x2e303c, 255),
			segTrack: hex(0x14151a, 255),
			accent:   accent,
		}
	}
	accent := t.Accent
	if accent.A == 0 {
		accent = hex(0x2563eb, 255)
	}
	return menuPalette{
		bg:       hex(0xffffff, 255),
		tileBg:   hex(0xf4f5f8, 255),
		hover:    hex(0xebedf3, 255),
		border:   hex(0xdcdde5, 255),
		sep:      hex(0xe5e6ee, 255),
		segTrack: hex(0xecedf2, 255),
		accent:   accent,
	}
}

// Menu draws the strip's panel. It returns the hit rectangles with what each
// stands for; hover indexes into them, -1 for none.
func Menu(model MenuModel, hover int, opt Options) (*image.RGBA, []image.Rectangle, []Target) {
	renderMu.Lock()
	defer renderMu.Unlock()
	if opt.Scale <= 0 {
		opt.Scale = 1
	}
	p := func(v float64) int { return px(opt.Scale, v) }
	pal := opt.Theme.panelPalette()
	width, pad, rowH, sepH, headH := p(261), p(7), p(35), p(9), p(57)
	tileH, tileGap := p(51), p(7)
	gaugeRows := (len(model.Gauges) + 1) / 2
	height := pad + headH + gaugeRows*(tileH+tileGap)
	for _, entry := range model.Entries {
		if entry.Separator {
			height += sepH
		} else {
			height += rowH
		}
	}
	height += pad
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	c := canvas{img}
	radius := float32(p(11))
	c.fill(func(r *vector.Rasterizer) { roundRect(r, 0, 0, float32(width), float32(height), radius) }, pal.border)
	c.fill(func(r *vector.Rasterizer) { roundRect(r, 1, 1, float32(width-2), float32(height-2), radius-1) }, pal.bg)

	title, small, label, value := labelTitleFace(p(14)), labelFace(p(11.5)), labelFace(p(13)), face(p(17))
	dot := float32(p(9))
	left := pad + p(9)
	c.fill(func(r *vector.Rasterizer) { circle(r, float32(left)+dot/2, float32(pad+p(19)), dot/2) }, dotColor(opt.Theme, model.Level))
	textX := left + int(dot) + p(9)
	c.text(title, textX, pad+p(24), model.Title, opt.Theme.Text)
	c.text(small, textX, pad+p(43), model.Summary, opt.Theme.Muted)

	y := pad + headH
	tileW := (width - 2*left - tileGap) / 2
	for index, gauge := range model.Gauges {
		tx, ty := left+(index%2)*(tileW+tileGap), y+(index/2)*(tileH+tileGap)
		c.fill(func(r *vector.Rasterizer) {
			roundRect(r, float32(tx), float32(ty), float32(tileW), float32(tileH), float32(p(9)))
		}, pal.tileBg)
		c.text(small, tx+p(9), ty+p(17), gauge.Label, opt.Theme.Muted)
		c.text(value, tx+p(9), ty+p(37), gauge.Value, levelColor(opt.Theme, gauge.Level, false))
		if gauge.Ratio >= 0 {
			bx, by, bw, bh := float32(tx+p(9)), float32(ty+tileH-p(9)), float32(tileW-p(18)), float32(p(3))
			c.fill(func(r *vector.Rasterizer) { roundRect(r, bx, by, bw, bh, bh/2) }, opt.Theme.Track)
			fill := levelColor(opt.Theme, gauge.Level, false)
			if gauge.Level == monitor.LevelOK {
				fill = opt.Theme.OK
			}
			if filled := bw * float32(min(1, gauge.Ratio)); filled >= bh {
				c.fill(func(r *vector.Rasterizer) { roundRect(r, bx, by, filled, bh, bh/2) }, fill)
			}
		}
	}
	y += gaugeRows * (tileH + tileGap)

	var rects []image.Rectangle
	var targets []Target
	hit := func(r image.Rectangle, entry, option int) bool {
		rects, targets = append(rects, r), append(targets, Target{entry, option})
		return len(rects)-1 == hover
	}
	for index, entry := range model.Entries {
		if entry.Separator {
			line := float32(y + sepH/2)
			c.fill(func(r *vector.Rasterizer) { roundRect(r, float32(left), line, float32(width-2*left), 1, 0) }, pal.sep)
			y += sepH
			continue
		}
		baseline := y + rowH/2 + p(5)
		if len(entry.Options) > 0 {
			segH, segPad := p(25), p(11)
			total := 0
			widths := make([]int, len(entry.Options))
			for i, option := range entry.Options {
				widths[i] = textWidth(small, option) + 2*segPad
				total += widths[i]
			}
			sx, sy := width-left-total, y+(rowH-segH)/2
			c.fill(func(r *vector.Rasterizer) {
				roundRect(r, float32(sx), float32(sy), float32(total), float32(segH), float32(p(7)))
			}, pal.segTrack)
			c.text(label, left, baseline, entry.Label, opt.Theme.Text)
			for i, option := range entry.Options {
				area := image.Rect(sx, sy, sx+widths[i], sy+segH)
				hovered := hit(area, index, i)
				ink := opt.Theme.Muted
				if i == entry.Selected {
					ox, ow := float32(sx+p(2)), float32(widths[i]-p(4))
					c.fill(func(r *vector.Rasterizer) { roundRect(r, ox, float32(sy+p(2)), ow, float32(segH-p(4)), float32(p(5))) }, pal.accent)
					ink = hex(0xffffff, 255)
				} else if hovered {
					ox, ow := float32(sx+p(2)), float32(widths[i]-p(4))
					c.fill(func(r *vector.Rasterizer) { roundRect(r, ox, float32(sy+p(2)), ow, float32(segH-p(4)), float32(p(5))) }, pal.hover)
					ink = opt.Theme.Text
				}
				c.text(small, sx+segPad, sy+segH/2+p(4), option, ink)
				sx += widths[i]
			}
			y += rowH
			continue
		}
		if hit(image.Rect(pad, y, width-pad, y+rowH), index, -1) {
			top := float32(y)
			c.fill(func(r *vector.Rasterizer) {
				roundRect(r, float32(pad), top, float32(width-2*pad), float32(rowH), float32(p(7)))
			}, pal.hover)
		}
		c.text(label, left, baseline, entry.Label, opt.Theme.Text)
		if entry.Checked != nil {
			tw, th := float32(p(29)), float32(p(17))
			tx, ty := float32(width-left)-tw, float32(y)+(float32(rowH)-th)/2
			track, knobX := opt.Theme.Track, tx+th/2
			if *entry.Checked {
				track, knobX = pal.accent, tx+tw-th/2
			}
			c.fill(func(r *vector.Rasterizer) { roundRect(r, tx, ty, tw, th, th/2) }, track)
			c.fill(func(r *vector.Rasterizer) { circle(r, knobX, ty+th/2, th/2-float32(p(2))) }, hex(0xffffff, 255))
		}
		y += rowH
	}
	return img, rects, targets
}
