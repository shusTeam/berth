package appicon

import (
	"bytes"
	"image"
	"image/png"

	"golang.org/x/image/draw"
)

// rgbaFromPremulBGRA 把自上而下、预乘 alpha 的 32 位 BGRA 像素转成 image.RGBA（Go 同样按预乘存储）。
// 全部 alpha 为 0 时视为无 alpha 通道的不透明位图；颜色分量超过 alpha 的脏像素截断到 alpha。
func rgbaFromPremulBGRA(bits []byte, w, h int) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	n := w * h * 4
	if len(bits) < n {
		return img
	}
	opaque := true
	for i := 3; i < n; i += 4 {
		if bits[i] != 0 {
			opaque = false
			break
		}
	}
	for i := 0; i < n; i += 4 {
		b, g, r, a := bits[i], bits[i+1], bits[i+2], bits[i+3]
		if opaque {
			a = 255
		}
		img.Pix[i+0] = min(r, a)
		img.Pix[i+1] = min(g, a)
		img.Pix[i+2] = min(b, a)
		img.Pix[i+3] = a
	}
	return img
}

// encodeIconPNG 把任意尺寸位图等比缩放居中到 IconSize 见方后编码为 PNG。
func encodeIconPNG(src image.Image) ([]byte, error) {
	b := src.Bounds()
	if b.Dx() <= 0 || b.Dy() <= 0 {
		return nil, ErrUnsupported
	}
	out := image.Image(src)
	if b.Dx() != IconSize || b.Dy() != IconSize {
		dst := image.NewRGBA(image.Rect(0, 0, IconSize, IconSize))
		w, h := IconSize, IconSize
		if b.Dx() > b.Dy() {
			h = max(1, b.Dy()*IconSize/b.Dx())
		} else if b.Dy() > b.Dx() {
			w = max(1, b.Dx()*IconSize/b.Dy())
		}
		x0, y0 := (IconSize-w)/2, (IconSize-h)/2
		draw.CatmullRom.Scale(dst, image.Rect(x0, y0, x0+w, y0+h), src, b, draw.Src, nil)
		out = dst
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, out); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
