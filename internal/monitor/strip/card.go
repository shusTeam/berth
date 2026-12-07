package strip

import (
	"image"
	"image/color"
	"math"

	"berth/internal/monitor"

	"golang.org/x/image/font"
	"golang.org/x/image/vector"
)

type CardActionKind string

const (
	CardActionOpenSettings CardActionKind = "open_settings"
	CardActionOpenMain     CardActionKind = "open_main"
	CardActionJumpMetric   CardActionKind = "jump_metric"
	CardActionJumpTarget   CardActionKind = "jump_target"
	CardActionStopService  CardActionKind = "stop_service"
	CardActionOpenPort     CardActionKind = "open_port"
	CardActionCopyPort     CardActionKind = "copy_port"
)

type CardTarget struct {
	Kind      CardActionKind
	Target    string
	ProjectID string
	Service   string
	Port      int
}

type CardTile struct {
	Key         string
	Label       string
	Value       string
	Level       monitor.Level
	Ratio       float64
	SparkKind   string // "" | "net" | "disk"
	Highlighted bool
}

type CardTaskRow struct {
	Tone         monitor.Level
	Text         string
	Meta         string
	ActionLabel  string
	ActionTarget string
	Primary      bool
}

type CardDevRow struct {
	Kind         string // "managed" | "unregistered" | "load"
	Tone         monitor.Level
	Title        string
	Port         int
	WebPort      bool
	ProjectID    string
	ServiceName  string
	Meta         string
	ActionTarget string
}

type CardModel struct {
	Title                 string
	Summary               string
	Level                 monitor.Level
	Tiles                 []CardTile
	NetSpark              []float64
	DiskSpark             []float64
	TaskRows              []CardTaskRow
	DevSectionTitle       string
	DevHeaderActionLabel  string
	DevHeaderActionTarget string
	DevRows               []CardDevRow
	EmptyText             string
}

func truncateText(f font.Face, text string, maxWidth int) string {
	if text == "" || maxWidth <= 0 {
		return ""
	}
	if textWidth(f, text) <= maxWidth {
		return text
	}
	ellipsis := "…"
	ew := textWidth(f, ellipsis)
	if maxWidth <= ew {
		return ellipsis
	}
	runes := []rune(text)
	lo, hi := 0, len(runes)
	for lo < hi {
		mid := (lo + hi + 1) / 2
		if textWidth(f, string(runes[:mid]))+ew <= maxWidth {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	if lo <= 0 {
		return ellipsis
	}
	return string(runes[:lo]) + ellipsis
}

func (c canvas) drawCardActionButton(f font.Face, x, y, w, h, rad int, text string, hovered, primary, outlined bool, pal menuPalette, th Theme) {
	bg := color.NRGBA{}
	ink := th.Muted
	if primary {
		bg = pal.accent
		ink = hex(0xffffff, 255)
		if hovered {
			bg = withAlpha(pal.accent, 0.88)
		}
	} else if outlined {
		if hovered {
			bg = pal.hover
		} else {
			bg = pal.tileBg
		}
		ink = th.Text
		c.fill(func(r *vector.Rasterizer) { roundRect(r, float32(x), float32(y), float32(w), float32(h), float32(rad)) }, pal.border)
		c.fill(func(r *vector.Rasterizer) {
			roundRect(r, float32(x+1), float32(y+1), float32(max(1, w-2)), float32(max(1, h-2)), float32(max(1, rad-1)))
		}, bg)
	} else {
		if hovered {
			bg = pal.hover
			ink = th.Text
		}
	}
	if (primary || (!outlined && hovered)) && bg.A > 0 {
		c.fill(func(r *vector.Rasterizer) { roundRect(r, float32(x), float32(y), float32(w), float32(h), float32(rad)) }, bg)
	}
	tw := textWidth(f, text)
	tx := x + max(0, (w-tw)/2)
	ty := y + h/2 + max(3, h/6)
	c.text(f, tx, ty, text, ink)
}

func (c canvas) drawCardSparkline(points []float64, ox, oy, w, h int, col color.NRGBA) {
	if len(points) < 2 {
		c.fill(func(r *vector.Rasterizer) {
			roundRect(r, float32(ox), float32(oy+h/2), float32(w), float32(max(1, h/3)), 1)
		}, withAlpha(col, 0.25))
		return
	}
	recent := points
	if len(recent) > 14 {
		recent = recent[len(recent)-14:]
	}
	peak := 1024.0
	for _, v := range recent {
		if v > peak {
			peak = v
		}
	}
	strokeW := max(float32(0.7), float32(h)/10.0)
	c.fill(func(r *vector.Rasterizer) {
		n := len(recent)
		var prevX, prevY float32
		for i, v := range recent {
			ratio := min(1.0, max(0.0, v/peak))
			px := float32(ox) + float32(w)*float32(i)/float32(n-1)
			py := float32(oy+h) - float32(max(1, h-2))*float32(ratio) - 1
			if i > 0 {
				strokeSeg(r, prevX, prevY, px, py, strokeW)
			}
			prevX, prevY = px, py
		}
	}, withAlpha(col, 0.85))
}

func (c canvas) drawStopGlyph(ox, oy, size int, col color.NRGBA) {
	pad := float32(size) * 0.26
	c.fill(func(r *vector.Rasterizer) {
		roundRect(r, float32(ox)+pad, float32(oy)+pad, float32(size)-2*pad, float32(size)-2*pad, 1.5)
	}, col)
}

func (c canvas) drawTerminalGlyph(ox, oy, size int, col color.NRGBA) {
	s := float32(size)
	hw := max(float32(0.65), s*0.065)
	c.fill(func(r *vector.Rasterizer) {
		strokeRectOutline(r, float32(ox)+s*0.16, float32(oy)+s*0.2, s*0.68, s*0.6, hw)
		strokeSeg(r, float32(ox)+s*0.32, float32(oy)+s*0.40, float32(ox)+s*0.46, float32(oy)+s*0.50, hw)
		strokeSeg(r, float32(ox)+s*0.46, float32(oy)+s*0.50, float32(ox)+s*0.32, float32(oy)+s*0.60, hw)
		strokeSeg(r, float32(ox)+s*0.52, float32(oy)+s*0.60, float32(ox)+s*0.68, float32(oy)+s*0.60, hw)
	}, col)
}

func (c canvas) drawExternalGlyph(ox, oy, size int, col color.NRGBA) {
	s := float32(size)
	hw := max(float32(0.55), s*0.06)
	c.fill(func(r *vector.Rasterizer) {
		// Corner box + diagonal arrow
		strokeSeg(r, float32(ox)+s*0.22, float32(oy)+s*0.30, float32(ox)+s*0.50, float32(oy)+s*0.30, hw)
		strokeSeg(r, float32(ox)+s*0.22, float32(oy)+s*0.30, float32(ox)+s*0.22, float32(oy)+s*0.78, hw)
		strokeSeg(r, float32(ox)+s*0.22, float32(oy)+s*0.78, float32(ox)+s*0.70, float32(oy)+s*0.78, hw)
		strokeSeg(r, float32(ox)+s*0.70, float32(oy)+s*0.78, float32(ox)+s*0.70, float32(oy)+s*0.50, hw)
		strokeSeg(r, float32(ox)+s*0.44, float32(oy)+s*0.56, float32(ox)+s*0.80, float32(oy)+s*0.20, hw)
		strokeSeg(r, float32(ox)+s*0.56, float32(oy)+s*0.20, float32(ox)+s*0.80, float32(oy)+s*0.20, hw)
		strokeSeg(r, float32(ox)+s*0.80, float32(oy)+s*0.20, float32(ox)+s*0.80, float32(oy)+s*0.44, hw)
	}, col)
}

func cardGaugeFill(th Theme, level monitor.Level) color.NRGBA {
	if level == monitor.LevelOK {
		return th.OK
	}
	return levelColor(th, level, false)
}

// Card draws the left-click monitor overview card as a native layered bitmap.
// It returns the rendered RGBA image, hit rectangles, and matching CardTarget actions.
func Card(model CardModel, hover int, opt Options) (*image.RGBA, []image.Rectangle, []CardTarget) {
	renderMu.Lock()
	defer renderMu.Unlock()
	if opt.Scale <= 0 {
		opt.Scale = 1
	}
	p := func(v float64) int { return px(opt.Scale, v) }
	pal := opt.Theme.panelPalette()

	width := p(405)
	pad := p(9)
	headH := p(31)
	tileGap := p(5)
	tileH := p(57)
	cols := 4
	tileRows := (len(model.Tiles) + cols - 1) / cols
	if tileRows == 0 {
		tileRows = 3
	}
	secHeadH := p(23)
	rowH := p(27)
	sepGap := p(9)

	// Pre-compute total height so we allocate one canvas.
	height := pad + headH + p(5) + tileRows*tileH + max(0, tileRows-1)*tileGap
	if len(model.TaskRows) > 0 {
		height += sepGap + secHeadH + len(model.TaskRows)*rowH
	}
	height += sepGap + secHeadH
	if len(model.DevRows) > 0 {
		height += len(model.DevRows) * rowH
	} else {
		height += rowH
	}
	height += pad

	img := image.NewRGBA(image.Rect(0, 0, width, height))
	c := canvas{img}
	radius := float32(p(11))
	c.fill(func(r *vector.Rasterizer) { roundRect(r, 0, 0, float32(width), float32(height), radius) }, pal.border)
	c.fill(func(r *vector.Rasterizer) { roundRect(r, 1, 1, float32(width-2), float32(height-2), radius-1) }, pal.bg)

	fTitle := labelTitleFace(p(12.5))
	fSmall := labelFace(p(11))
	fLabel := labelFace(p(12))
	fVal := labelTitleFace(p(14))
	fValSmall := labelTitleFace(p(12))
	fMono := monoFace(p(11))

	var rects []image.Rectangle
	var targets []CardTarget
	addHit := func(r image.Rectangle, target CardTarget) bool {
		rects = append(rects, r)
		targets = append(targets, target)
		return len(rects)-1 == hover
	}

	left := pad + p(2)
	right := width - pad - p(2)

	// Header: status dot + title + summary on left, settings + open main buttons on right.
	btnH := p(23)
	btnY := pad + (headH-btnH)/2
	openLabel := "打开 Berth"
	setLabel := "监视设置"
	openW := textWidth(fSmall, openLabel) + p(24)
	setW := textWidth(fSmall, setLabel) + p(14)
	btnGap := p(5)
	openX := right - openW
	setX := openX - btnGap - setW

	openRect := image.Rect(openX, btnY, openX+openW, btnY+btnH)
	openHovered := addHit(openRect, CardTarget{Kind: CardActionOpenMain, Target: "overview"})
	{
		bg := pal.tileBg
		if openHovered {
			bg = pal.hover
		}
		c.fill(func(r *vector.Rasterizer) { roundRect(r, float32(openX), float32(btnY), float32(openW), float32(btnH), float32(p(6))) }, pal.border)
		c.fill(func(r *vector.Rasterizer) {
			roundRect(r, float32(openX+1), float32(btnY+1), float32(max(1, openW-2)), float32(max(1, btnH-2)), float32(p(5)))
		}, bg)
		iconSz := p(11)
		c.drawExternalGlyph(openX+p(6), btnY+(btnH-iconSz)/2, iconSz, opt.Theme.Text)
		c.text(fSmall, openX+p(6)+iconSz+p(3), btnY+btnH/2+p(4), openLabel, opt.Theme.Text)
	}

	setRect := image.Rect(setX, btnY, setX+setW, btnY+btnH)
	setHovered := addHit(setRect, CardTarget{Kind: CardActionOpenSettings, Target: "settings:statusbar"})
	c.drawCardActionButton(fSmall, setX, btnY, setW, btnH, p(6), setLabel, setHovered, false, false, pal, opt.Theme)

	dotSz := float32(p(7))
	headCenterY := pad + headH/2
	c.fill(func(r *vector.Rasterizer) { circle(r, float32(left)+dotSz/2, float32(headCenterY), dotSz/2) }, dotColor(opt.Theme, model.Level))
	titleX := left + int(dotSz) + p(6)
	titleStr := model.Title
	if titleStr == "" {
		titleStr = "采样同步"
	}
	titleCol := opt.Theme.OK
	switch model.Level {
	case monitor.LevelWarn:
		titleCol = opt.Theme.WarnInk
	case monitor.LevelDanger:
		titleCol = opt.Theme.DangerInk
	case monitor.LevelUnknown:
		titleCol = opt.Theme.AccentInk
	}
	c.text(fTitle, titleX, headCenterY+p(4), titleStr, titleCol)
	titleW := textWidth(fTitle, titleStr)
	sumX := titleX + titleW + p(7)
	sumMaxW := setX - sumX - p(7)
	if sumMaxW > p(24) && model.Summary != "" {
		sumStr := truncateText(fSmall, model.Summary, sumMaxW)
		c.text(fSmall, sumX, headCenterY+p(4), sumStr, opt.Theme.Muted)
	}

	// 12-tile readout grid (4x3)
	y := pad + headH + p(5)
	gridW := right - left
	tileW := (gridW - (cols-1)*tileGap) / cols
	for idx, tile := range model.Tiles {
		colIdx := idx % cols
		rowIdx := idx / cols
		tx := left + colIdx*(tileW+tileGap)
		ty := y + rowIdx*(tileH+tileGap)
		r := image.Rect(tx, ty, tx+tileW, ty+tileH)
		hovered := addHit(r, CardTarget{Kind: CardActionJumpMetric, Target: tile.Key})
		bg := pal.tileBg
		if hovered {
			bg = pal.hover
		}
		if tile.Highlighted {
			c.fill(func(r *vector.Rasterizer) { roundRect(r, float32(tx), float32(ty), float32(tileW), float32(tileH), float32(p(7))) }, pal.accent)
			c.fill(func(r *vector.Rasterizer) {
				roundRect(r, float32(tx+1), float32(ty+1), float32(max(1, tileW-2)), float32(max(1, tileH-2)), float32(p(6)))
			}, bg)
		} else {
			c.fill(func(r *vector.Rasterizer) { roundRect(r, float32(tx), float32(ty), float32(tileW), float32(tileH), float32(p(7))) }, bg)
		}

		// Head: icon + label
		iconSz := p(11)
		c.drawMetricIcon(tile.Key, tx+p(7), ty+p(7), iconSz, opt.Theme.Muted, -1)
		lblMaxW := tileW - p(14) - iconSz - p(4)
		c.text(fSmall, tx+p(7)+iconSz+p(4), ty+p(16), truncateText(fSmall, tile.Label, lblMaxW), opt.Theme.Muted)

		// Value
		valFace := fVal
		valMaxW := tileW - p(14)
		if textWidth(valFace, tile.Value) > valMaxW {
			valFace = fValSmall
		}
		valStr := truncateText(valFace, tile.Value, valMaxW)
		c.text(valFace, tx+p(7), ty+p(37), valStr, levelColor(opt.Theme, tile.Level, false))

		// Bottom bar / sparkline / muted track
		bx, by, bw, bh := float32(tx+p(7)), float32(ty+tileH-p(8)), float32(tileW-p(14)), float32(p(3))
		if tile.Ratio >= 0 {
			c.fill(func(r *vector.Rasterizer) { roundRect(r, bx, by, bw, bh, bh/2) }, opt.Theme.Track)
			fillCol := cardGaugeFill(opt.Theme, tile.Level)
			if filled := bw * float32(min(1.0, max(0.0, tile.Ratio))); filled >= bh {
				c.fill(func(r *vector.Rasterizer) { roundRect(r, bx, by, filled, bh, bh/2) }, fillCol)
			}
		} else if tile.SparkKind == "net" {
			c.drawCardSparkline(model.NetSpark, tx+p(7), ty+tileH-p(13), tileW-p(14), p(8), opt.Theme.AccentInk)
		} else if tile.SparkKind == "disk" {
			c.drawCardSparkline(model.DiskSpark, tx+p(7), ty+tileH-p(13), tileW-p(14), p(8), opt.Theme.AccentInk)
		} else {
			c.fill(func(r *vector.Rasterizer) { roundRect(r, bx, by, bw, bh, bh/2) }, withAlpha(opt.Theme.Track, 0.35))
		}
	}
	y += tileRows*tileH + max(0, tileRows-1)*tileGap

	// Optional "任务与待处理" section
	if len(model.TaskRows) > 0 {
		y += p(5)
		c.fill(func(r *vector.Rasterizer) { roundRect(r, float32(left), float32(y), float32(gridW), 1, 0) }, pal.sep)
		y += p(4)
		c.text(fSmall, left, y+p(15), "任务与待处理", opt.Theme.Muted)
		y += secHeadH
		for _, row := range model.TaskRows {
			dotY := y + rowH/2
			c.fill(func(r *vector.Rasterizer) { circle(r, float32(left)+dotSz/2, float32(dotY), dotSz/2) }, dotColor(opt.Theme, row.Tone))
			actW := 0
			actBtnH := p(21)
			if row.ActionLabel != "" {
				actW = textWidth(fSmall, row.ActionLabel) + p(14)
				ax := right - actW
				ay := y + (rowH-actBtnH)/2
				aRect := image.Rect(ax, ay, ax+actW, ay+actBtnH)
				aHovered := addHit(aRect, CardTarget{Kind: CardActionJumpTarget, Target: row.ActionTarget})
				c.drawCardActionButton(fSmall, ax, ay, actW, actBtnH, p(5), row.ActionLabel, aHovered, row.Primary, false, pal, opt.Theme)
			}
			metaW := 0
			if row.Meta != "" {
				metaW = textWidth(fMono, row.Meta) + p(8)
				mx := right - actW - metaW
				c.text(fMono, mx, dotY+p(4), row.Meta, opt.Theme.Muted)
			}
			tx := left + int(dotSz) + p(7)
			maxTextW := right - tx - actW - metaW - p(8)
			c.text(fLabel, tx, dotY+p(4), truncateText(fLabel, row.Text, maxTextW), opt.Theme.Text)
			y += rowH
		}
	}

	// Dev services & ports OR top loads OR quiet state
	y += p(5)
	c.fill(func(r *vector.Rasterizer) { roundRect(r, float32(left), float32(y), float32(gridW), 1, 0) }, pal.sep)
	y += p(4)
	secTitle := model.DevSectionTitle
	if secTitle == "" {
		secTitle = "活跃服务与开发端口"
	}
	c.text(fSmall, left, y+p(15), secTitle, opt.Theme.Muted)
	if model.DevHeaderActionLabel != "" {
		hw := textWidth(fSmall, model.DevHeaderActionLabel) + p(12)
		hh := p(19)
		hx := right - hw
		hy := y + (secHeadH-hh)/2
		hHovered := addHit(image.Rect(hx, hy, hx+hw, hy+hh), CardTarget{Kind: CardActionJumpTarget, Target: model.DevHeaderActionTarget})
		c.drawCardActionButton(fSmall, hx, hy, hw, hh, p(5), model.DevHeaderActionLabel, hHovered, false, false, pal, opt.Theme)
	}
	y += secHeadH

	if len(model.DevRows) > 0 {
		for _, row := range model.DevRows {
			centerY := y + rowH/2
			if row.Kind == "load" {
				r := image.Rect(left-p(2), y+p(1), right+p(2), y+rowH-p(1))
				hovered := addHit(r, CardTarget{Kind: CardActionJumpTarget, Target: row.ActionTarget})
				if hovered {
					c.fill(func(r2 *vector.Rasterizer) {
						roundRect(r2, float32(r.Min.X), float32(r.Min.Y), float32(r.Dx()), float32(r.Dy()), float32(p(5)))
					}, pal.hover)
				}
				metaW := textWidth(fMono, row.Meta)
				c.text(fMono, right-metaW-p(4), centerY+p(4), row.Meta, opt.Theme.Muted)
				maxTitleW := right - metaW - p(12) - left
				c.text(fLabel, left+p(2), centerY+p(4), truncateText(fLabel, row.Title, maxTitleW), opt.Theme.Text)
				y += rowH
				continue
			}

			// Managed or unregistered row
			c.fill(func(r *vector.Rasterizer) { circle(r, float32(left)+dotSz/2, float32(centerY), dotSz/2) }, dotColor(opt.Theme, row.Tone))
			iconBtnSz := p(21)
			iconBtnX := right - iconBtnSz
			iconBtnY := y + (rowH-iconBtnSz)/2
			iconTarget := CardTarget{Kind: CardActionJumpTarget, Target: row.ActionTarget}
			if row.Kind == "managed" {
				iconTarget = CardTarget{Kind: CardActionStopService, ProjectID: row.ProjectID, Service: row.ServiceName}
			}
			iconHovered := addHit(image.Rect(iconBtnX, iconBtnY, iconBtnX+iconBtnSz, iconBtnY+iconBtnSz), iconTarget)
			c.fill(func(r *vector.Rasterizer) {
				roundRect(r, float32(iconBtnX), float32(iconBtnY), float32(iconBtnSz), float32(iconBtnSz), float32(p(5)))
			}, pal.border)
			innerBg := pal.tileBg
			if iconHovered {
				innerBg = pal.hover
			}
			c.fill(func(r *vector.Rasterizer) {
				roundRect(r, float32(iconBtnX+1), float32(iconBtnY+1), float32(max(1, iconBtnSz-2)), float32(max(1, iconBtnSz-2)), float32(p(4)))
			}, innerBg)
			if row.Kind == "managed" {
				c.drawStopGlyph(iconBtnX+p(3), iconBtnY+p(3), iconBtnSz-p(6), opt.Theme.Text)
			} else {
				c.drawTerminalGlyph(iconBtnX+p(2), iconBtnY+p(2), iconBtnSz-p(4), opt.Theme.Text)
			}

			pillSpace := 0
			if row.Port > 0 {
				portLabel := ":" + itoa(row.Port)
				pillIcon := 0
				if row.WebPort {
					pillIcon = p(11) + p(3)
				}
				pillW := textWidth(fMono, portLabel) + p(12) + pillIcon
				pillH := p(21)
				pillX := iconBtnX - p(5) - pillW
				pillY := y + (rowH-pillH)/2
				pillKind := CardActionCopyPort
				if row.WebPort {
					pillKind = CardActionOpenPort
				}
				pillHovered := addHit(image.Rect(pillX, pillY, pillX+pillW, pillY+pillH), CardTarget{Kind: pillKind, Port: row.Port})
				pillBorder := pal.border
				if row.WebPort && row.Kind == "managed" {
					pillBorder = withAlpha(pal.accent, 0.55)
				}
				pillBg := pal.segTrack
				if pillHovered {
					pillBg = pal.hover
				}
				c.fill(func(r *vector.Rasterizer) { roundRect(r, float32(pillX), float32(pillY), float32(pillW), float32(pillH), float32(p(5))) }, pillBorder)
				c.fill(func(r *vector.Rasterizer) {
					roundRect(r, float32(pillX+1), float32(pillY+1), float32(max(1, pillW-2)), float32(max(1, pillH-2)), float32(p(4)))
				}, pillBg)
				ink := opt.Theme.Text
				if row.WebPort && row.Kind == "managed" {
					ink = opt.Theme.AccentInk
				}
				c.text(fMono, pillX+p(6), pillY+pillH/2+p(4), portLabel, ink)
				if row.WebPort {
					c.drawExternalGlyph(pillX+pillW-p(5)-p(11), pillY+(pillH-p(11))/2, p(11), ink)
				}
				pillSpace = pillW + p(10)
			}

			tx := left + int(dotSz) + p(7)
			maxTitleW := iconBtnX - pillSpace - tx - p(6)
			c.text(fLabel, tx, centerY+p(4), truncateText(fLabel, row.Title, maxTitleW), opt.Theme.Text)
			y += rowH
		}
	} else {
		empty := model.EmptyText
		if empty == "" {
			empty = "当前安静 · 无活跃开发服务"
		}
		projLabel := "项目"
		pw := textWidth(fSmall, projLabel) + p(14)
		ph := p(21)
		pxBtn := right - pw
		pyBtn := y + (rowH-ph)/2
		pHovered := addHit(image.Rect(pxBtn, pyBtn, pxBtn+pw, pyBtn+ph), CardTarget{Kind: CardActionJumpTarget, Target: "projects"})
		c.drawCardActionButton(fSmall, pxBtn, pyBtn, pw, ph, p(5), projLabel, pHovered, false, false, pal, opt.Theme)
		c.text(fLabel, left, y+rowH/2+p(4), truncateText(fLabel, empty, pxBtn-left-p(8)), opt.Theme.Muted)
	}

	return img, rects, targets
}

func itoa(v int) string {
	if v == 0 {
		return "0"
	}
	var buf [16]byte
	i := len(buf)
	neg := v < 0
	if neg {
		v = -v
	}
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

// Keep unused math import guard cleanly resolved if needed.
var _ = math.Round
