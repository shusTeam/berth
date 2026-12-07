package strip

import (
	"image/color"
	"math"

	"golang.org/x/image/vector"
)

func strokeSeg(r *vector.Rasterizer, x1, y1, x2, y2, halfW float32) {
	dx, dy := x2-x1, y2-y1
	length := float32(math.Hypot(float64(dx), float64(dy)))
	if length < 0.01 {
		circle(r, x1, y1, halfW)
		return
	}
	nx, ny := -dy/length*halfW, dx/length*halfW
	r.MoveTo(x1+nx, y1+ny)
	r.LineTo(x2+nx, y2+ny)
	r.LineTo(x2-nx, y2-ny)
	r.LineTo(x1-nx, y1-ny)
	r.ClosePath()
}

func strokeRectOutline(r *vector.Rasterizer, x, y, w, h, halfW float32) {
	strokeSeg(r, x, y, x+w, y, halfW)
	strokeSeg(r, x+w, y, x+w, y+h, halfW)
	strokeSeg(r, x+w, y+h, x, y+h, halfW)
	strokeSeg(r, x, y+h, x, y, halfW)
}

func strokeRing(r *vector.Rasterizer, cx, cy, rad, halfW float32, segments int) {
	prevX, prevY := cx+rad, cy
	for i := 1; i <= segments; i++ {
		ang := float64(i) * 2 * math.Pi / float64(segments)
		nx := cx + rad*float32(math.Cos(ang))
		ny := cy + rad*float32(math.Sin(ang))
		strokeSeg(r, prevX, prevY, nx, ny, halfW)
		prevX, prevY = nx, ny
	}
}

func strokeArc(r *vector.Rasterizer, cx, cy, rad, halfW float32, ratio float64) {
	if ratio <= 0 {
		return
	}
	steps := max(2, int(math.Ceil(ratio*18)))
	start := -math.Pi / 2
	prevX := cx + rad*float32(math.Cos(start))
	prevY := cy + rad*float32(math.Sin(start))
	for i := 1; i <= steps; i++ {
		ang := start + ratio*2*math.Pi*float64(i)/float64(steps)
		nx := cx + rad*float32(math.Cos(ang))
		ny := cy + rad*float32(math.Sin(ang))
		strokeSeg(r, prevX, prevY, nx, ny, halfW)
		prevX, prevY = nx, ny
	}
}

func withAlpha(col color.NRGBA, factor float64) color.NRGBA {
	a := int(math.Round(float64(col.A) * factor))
	if a < 0 {
		a = 0
	}
	if a > 255 {
		a = 255
	}
	return color.NRGBA{R: col.R, G: col.G, B: col.B, A: uint8(a)}
}

// drawMetricIcon renders one crisp 12x12 monochrome glyph scaled to sizePx at (ox, oy).
// Every glyph is normalized to a uniform ~8x8 optical bounding box centered at (6, 6)
// so all icons share identical visual weight and edge alignment across rows and columns.
func (c canvas) drawMetricIcon(kind string, ox, oy, sizePx int, col color.NRGBA, progressRatio float64) {
	s := float32(sizePx) / 12.0
	hw := max(float32(0.58), 0.62*s)
	pt := func(vx, vy float32) (float32, float32) {
		return float32(ox) + vx*s, float32(oy) + vy*s
	}

	if kind == "task" && progressRatio >= 0 {
		c.fill(func(r *vector.Rasterizer) {
			cx, cy := pt(6, 6)
			strokeRing(r, cx, cy, 4.0*s, hw, 18)
		}, withAlpha(col, 0.30))
		c.fill(func(r *vector.Rasterizer) {
			cx, cy := pt(6, 6)
			strokeArc(r, cx, cy, 4.0*s, hw*1.15, progressRatio)
		}, col)
		return
	}

	c.fill(func(r *vector.Rasterizer) {
		switch kind {
		case "cpu":
			x, y := pt(2.1, 2.5)
			strokeRectOutline(r, x, y, 7.8*s, 7.0*s, hw)
			for _, vx := range []float32{4.4, 7.6} {
				x1, y1 := pt(vx, 1.4)
				x2, y2 := pt(vx, 2.5)
				strokeSeg(r, x1, y1, x2, y2, hw*0.95)
				x1, y1 = pt(vx, 9.5)
				x2, y2 = pt(vx, 10.6)
				strokeSeg(r, x1, y1, x2, y2, hw*0.95)
			}
			for _, vy := range []float32{4.5, 7.5} {
				x1, y1 := pt(1.2, vy)
				x2, y2 := pt(2.1, vy)
				strokeSeg(r, x1, y1, x2, y2, hw*0.95)
				x1, y1 = pt(9.9, vy)
				x2, y2 = pt(10.8, vy)
				strokeSeg(r, x1, y1, x2, y2, hw*0.95)
			}
		case "gpu":
			x, y := pt(2.0, 2.5)
			strokeRectOutline(r, x, y, 8.0*s, 7.0*s, hw)
			cx, cy := pt(4.9, 6.0)
			strokeRing(r, cx, cy, 1.65*s, hw, 12)
			a1, b1 := pt(7.7, 4.7)
			a2, b2 := pt(8.9, 4.7)
			strokeSeg(r, a1, b1, a2, b2, hw)
			a1, b1 = pt(7.7, 7.3)
			a2, b2 = pt(8.9, 7.3)
			strokeSeg(r, a1, b1, a2, b2, hw)
		case "memory":
			x, y := pt(2.0, 2.8)
			strokeRectOutline(r, x, y, 8.0*s, 6.4*s, hw)
			for _, vx := range []float32{4.67, 7.33} {
				a1, b1 := pt(vx, 2.8)
				a2, b2 := pt(vx, 9.2)
				strokeSeg(r, a1, b1, a2, b2, hw)
			}
		case "sensors":
			tx, ty := pt(3.15, 1.9)
			roundRect(r, tx, ty, 1.9*s, 6.2*s, 0.95*s)
			cx, cy := pt(4.1, 8.4)
			circle(r, cx, cy, 2.05*s)
			for _, tick := range [][2]float32{{2.7, 9.8}, {4.6, 8.9}, {6.5, 9.8}} {
				t1x, t1y := pt(6.5, tick[0])
				t2x, t2y := pt(tick[1], tick[0])
				strokeSeg(r, t1x, t1y, t2x, t2y, hw*0.95)
			}
		case "fan":
			cx, cy := pt(6, 6)
			strokeRing(r, cx, cy, 4.0*s, hw*0.9, 16)
			circle(r, cx, cy, 1.05*s)
			for _, blade := range [][4]float32{
				{6, 4.8, 7.3, 2.4},
				{7.2, 6, 9.6, 7.3},
				{6, 7.2, 4.7, 9.6},
				{4.8, 6, 2.4, 4.7},
			} {
				a1, b1 := pt(blade[0], blade[1])
				a2, b2 := pt(blade[2], blade[3])
				strokeSeg(r, a1, b1, a2, b2, hw)
			}
		case "rx":
			a1, b1 := pt(6, 2.2)
			a2, b2 := pt(6, 9.8)
			strokeSeg(r, a1, b1, a2, b2, hw*1.05)
			l1, m1 := pt(2.4, 6.3)
			strokeSeg(r, l1, m1, a2, b2, hw*1.05)
			r1, n1 := pt(9.6, 6.3)
			strokeSeg(r, r1, n1, a2, b2, hw*1.05)
		case "tx":
			a1, b1 := pt(6, 9.8)
			a2, b2 := pt(6, 2.2)
			strokeSeg(r, a1, b1, a2, b2, hw*1.05)
			l1, m1 := pt(2.4, 5.7)
			strokeSeg(r, l1, m1, a2, b2, hw*1.05)
			r1, n1 := pt(9.6, 5.7)
			strokeSeg(r, r1, n1, a2, b2, hw*1.05)
		case "disk":
			x, y := pt(2.0, 2.4)
			strokeRectOutline(r, x, y, 8.0*s, 7.2*s, hw)
			a1, b1 := pt(2.0, 6.3)
			a2, b2 := pt(10.0, 6.3)
			strokeSeg(r, a1, b1, a2, b2, hw)
			cx, cy := pt(8.0, 8.0)
			circle(r, cx, cy, 0.75*s)
		case "ssd":
			x, y := pt(2.0, 2.4)
			strokeRectOutline(r, x, y, 8.0*s, 7.2*s, hw)
			a1, b1 := pt(3.4, 6.0)
			a2, b2 := pt(6.1, 6.0)
			strokeSeg(r, a1, b1, a2, b2, hw)
			cx, cy := pt(8.0, 6.0)
			circle(r, cx, cy, 0.85*s)
		case "battery":
			x, y := pt(1.8, 3.3)
			strokeRectOutline(r, x, y, 7.6*s, 5.4*s, hw)
			a1, b1 := pt(9.9, 4.9)
			a2, b2 := pt(9.9, 7.1)
			strokeSeg(r, a1, b1, a2, b2, hw*1.05)
			f1, g1 := pt(3.3, 4.8)
			f2, g2 := pt(3.3, 7.2)
			strokeSeg(r, f1, g1, f2, g2, hw*1.1)
		case "services":
			p1x, p1y := pt(2.0, 4.4)
			p2x, p2y := pt(6.0, 2.2)
			p3x, p3y := pt(10.0, 4.4)
			p4x, p4y := pt(6.0, 6.6)
			strokeSeg(r, p1x, p1y, p2x, p2y, hw)
			strokeSeg(r, p2x, p2y, p3x, p3y, hw)
			strokeSeg(r, p3x, p3y, p4x, p4y, hw)
			strokeSeg(r, p4x, p4y, p1x, p1y, hw)
			q1x, q1y := pt(2.0, 7.6)
			q2x, q2y := pt(6.0, 9.8)
			q3x, q3y := pt(10.0, 7.6)
			strokeSeg(r, q1x, q1y, q2x, q2y, hw)
			strokeSeg(r, q2x, q2y, q3x, q3y, hw)
		case "wild":
			cx, cy := pt(6, 6)
			strokeRing(r, cx, cy, 4.0*s, hw, 16)
			a1, b1 := pt(6, 3.6)
			a2, b2 := pt(6, 6.5)
			strokeSeg(r, a1, b1, a2, b2, hw*1.05)
			dx, dy := pt(6, 8.4)
			circle(r, dx, dy, 0.7*s)
		case "task":
			cx, cy := pt(6, 6)
			strokeRing(r, cx, cy, 4.0*s, hw, 16)
			a1, b1 := pt(6, 3.7)
			a2, b2 := pt(6, 6)
			a3, b3 := pt(7.7, 7.2)
			strokeSeg(r, a1, b1, a2, b2, hw)
			strokeSeg(r, a2, b2, a3, b3, hw)
		default: // agent
			x, y := pt(2.0, 2.3)
			strokeRectOutline(r, x, y, 8.0*s, 5.5*s, hw)
			a1, b1 := pt(4.2, 7.8)
			a2, b2 := pt(3.5, 9.8)
			a3, b3 := pt(6.2, 7.8)
			strokeSeg(r, a1, b1, a2, b2, hw)
			strokeSeg(r, a2, b2, a3, b3, hw)
		}
	}, col)
}
