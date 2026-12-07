package desktop

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
)

func RenderTrayIconPNG(dark bool) []byte {
	const sz = 32
	img := image.NewNRGBA(image.Rect(0, 0, sz, sz))
	fg := color.NRGBA{R: 0, G: 122, B: 255, A: 255}
	accent := color.NRGBA{R: 52, G: 199, B: 89, A: 255}
	if dark {
		fg = color.NRGBA{R: 10, G: 132, B: 255, A: 255}
		accent = color.NRGBA{R: 48, G: 209, B: 88, A: 255}
	}
	for y := 5; y < 27; y++ {
		for x := 5; x < 27; x++ {
			if (y >= 6 && y <= 10 && x <= 21) || (y >= 14 && y <= 18 && x <= 18) || (y >= 22 && y <= 25 && x <= 15) {
				img.SetNRGBA(x, y, fg)
			}
			if (x-23)*(x-23)+(y-22)*(y-22) <= 9 {
				img.SetNRGBA(x, y, accent)
			}
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

// RenderTemplateTrayIconPNG 为 macOS 状态栏生成单色 Alpha 模板图标，由 AppKit 自动适配亮/暗菜单栏
func RenderTemplateTrayIconPNG() []byte {
	const sz = 32
	img := image.NewNRGBA(image.Rect(0, 0, sz, sz))
	ink := color.NRGBA{R: 0, G: 0, B: 0, A: 255}
	for y := 6; y < 26; y++ {
		for x := 5; x < 27; x++ {
			if (y >= 7 && y <= 10 && x <= 22) || (y >= 14 && y <= 17 && x <= 19) || (y >= 21 && y <= 24 && x <= 16) {
				img.SetNRGBA(x, y, ink)
			}
			if (x-23)*(x-23)+(y-22)*(y-22) <= 8 {
				img.SetNRGBA(x, y, ink)
			}
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}
