package projects

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func makeTestPNG(t *testing.T, w, h int, c color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func TestResolveProjectLogoDetectsAppIconAndCachesBackup(t *testing.T) {
	dataDir := t.TempDir()
	projDir := t.TempDir()

	iconPath := filepath.Join(projDir, "cmd", "berth-gui", "assets", "appicon.png")
	if err := os.MkdirAll(filepath.Dir(iconPath), 0o755); err != nil {
		t.Fatal(err)
	}
	// 256x256 大图应被压缩备份成 <= 96x96 的轻量化 PNG
	if err := os.WriteFile(iconPath, makeTestPNG(t, 256, 256, color.RGBA{R: 47, G: 111, B: 222, A: 255}), 0o644); err != nil {
		t.Fatal(err)
	}

	info := ResolveProjectLogo(dataDir, "berth", projDir, "", false)
	if info.Status != LogoStatusDetected {
		t.Fatalf("status = %q, want %q", info.Status, LogoStatusDetected)
	}
	if info.Source != "cmd/berth-gui/assets/appicon.png" {
		t.Fatalf("source = %q", info.Source)
	}
	if !strings.HasPrefix(info.DataURL, "data:image/png;base64,") {
		t.Fatalf("unexpected data url prefix: %q", info.DataURL[:min(32, len(info.DataURL))])
	}
	if info.CachePath == "" {
		t.Fatalf("expected CachePath to be populated")
	}

	// 验证备份图已缩放至 96x96
	cachedBytes, err := os.ReadFile(info.CachePath)
	if err != nil {
		t.Fatalf("read cached logo: %v", err)
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(cachedBytes))
	if err != nil {
		t.Fatalf("decode cached png: %v", err)
	}
	if cfg.Width != logoThumbMaxDim || cfg.Height != logoThumbMaxDim {
		t.Fatalf("cached dimensions = %dx%d, want %dx%d", cfg.Width, cfg.Height, logoThumbMaxDim, logoThumbMaxDim)
	}

	// 模拟原目录离线/删除：应自动复用本机备份防裂图
	if err := os.Remove(iconPath); err != nil {
		t.Fatal(err)
	}
	offline := ResolveProjectLogo(dataDir, "berth", projDir, "", false)
	if offline.DataURL != info.DataURL {
		t.Fatalf("expected offline fallback to reuse cached data URL")
	}
}

func TestResolveProjectLogoDetectsHTMLFaviconAndMissingOrDeclined(t *testing.T) {
	dataDir := t.TempDir()
	projDir := t.TempDir()

	// 空项目应返回 missing
	missing := ResolveProjectLogo(dataDir, "empty-proj", projDir, "", false)
	if missing.Status != LogoStatusMissing || missing.DataURL != "" {
		t.Fatalf("empty project = %+v, want missing", missing)
	}

	// 标记 declined 后应返回 declined
	declined := ResolveProjectLogo(dataDir, "empty-proj", projDir, "", true)
	if declined.Status != LogoStatusDeclined {
		t.Fatalf("declined project = %+v, want declined", declined)
	}

	// 在 frontend/index.html + frontend/public/brand.svg 下应自动命中
	if err := os.MkdirAll(filepath.Join(projDir, "frontend", "public"), 0o755); err != nil {
		t.Fatal(err)
	}
	html := `<!doctype html><html><head><link rel="icon" type="image/svg+xml" href="/brand.svg"></head></html>`
	svg := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#2f6fde"/></svg>`
	if err := os.WriteFile(filepath.Join(projDir, "frontend", "index.html"), []byte(html), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "frontend", "public", "brand.svg"), []byte(svg), 0o644); err != nil {
		t.Fatal(err)
	}

	found := ResolveProjectLogo(dataDir, "web-proj", projDir, "", false)
	if found.Status != LogoStatusDetected {
		t.Fatalf("status = %q, want detected", found.Status)
	}
	if found.Source != "frontend/public/brand.svg" {
		t.Fatalf("source = %q", found.Source)
	}
	if !strings.HasPrefix(found.DataURL, "data:image/svg+xml;base64,") {
		t.Fatalf("expected svg data url, got %q", found.DataURL)
	}
}
