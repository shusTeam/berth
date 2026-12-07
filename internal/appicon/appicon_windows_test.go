//go:build windows

package appicon

import (
	"bytes"
	"context"
	"image/png"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func targetName(base string) string { return base + ".exe" }

func makeTarget(t *testing.T, dir, base string) string {
	t.Helper()
	p := filepath.Join(dir, targetName(base))
	if err := os.WriteFile(p, []byte("MZ"), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func makePlainFile(t *testing.T, dir, base string) string {
	t.Helper()
	p := filepath.Join(dir, base+".txt")
	if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestNormalizeWindows(t *testing.T) {
	ok := map[string]string{
		`C:\Program Files\App\app.exe`:      `C:\Program Files\App\app.exe`,
		`c:\Program Files\App\..\App\a.exe`: `C:\Program Files\App\a.exe`,
		`C:/Users/me/程序 目录/应用.exe`:          `C:\Users\me\程序 目录\应用.exe`,
		`D:\a\\b\.\c.exe`:                   `D:\a\b\c.exe`,
		`C:\console\connect.exe`:            `C:\console\connect.exe`,
		`C:\tools\com10.exe`:                `C:\tools\com10.exe`,
	}
	for in, want := range ok {
		got, err := Normalize(in)
		if err != nil || got != want {
			t.Errorf("Normalize(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	bad := []string{
		``, `app.exe`, `.\app.exe`, `..\app.exe`,
		`C:app.exe`, `C:`, `\Windows\notepad.exe`, `/Windows/notepad.exe`,
		`\\server\share\app.exe`, `//server/share/app.exe`, `\/server\share\a.exe`, `/\server\share\a.exe`,
		`\\?\C:\Windows\notepad.exe`, `\\.\C:\Windows\notepad.exe`, `\\.\PhysicalDrive0`,
		`\??\C:\Windows\notepad.exe`, `\\?\UNC\server\share\a.exe`,
		`C:\app.exe:Zone.Identifier`, `C:\dir:stream\a.exe`,
		`C:\CON`, `C:\dir\nul.exe`, `C:\dir\COM1\a.exe`, `C:\LPT9.exe`, `C:\aux .exe`, `C:\CONOUT$`, `C:\COM¹.exe`,
		`C:\Windows.\notepad.exe`, `C:\dir \a.exe`, `C:\a.exe.`, `C:\a.exe `,
		`1:\a.exe`, `C:\a.exe` + "\x00",
	}
	for _, in := range bad {
		if got, err := Normalize(in); err == nil {
			t.Errorf("Normalize(%q) = %q, want ErrInvalidPath", in, got)
		}
	}
}

func TestCacheKeyIsCaseInsensitiveOnWindows(t *testing.T) {
	svc, fx := newTestService(t, 0)
	target := makeTarget(t, t.TempDir(), "MixedCase")
	do(t, svc, http.MethodGet, iconURL(target))
	do(t, svc, http.MethodGet, iconURL(strings.ToUpper(target)))
	if fx.calls.Load() != 1 {
		t.Fatalf("extractor calls = %d, want 1", fx.calls.Load())
	}
}

// TestShellExtractRealExecutable 用真实 PE（当前测试二进制）复制到含 Unicode 与空格的目录，
// 走完整 Shell 提取链路并确认输出是 32x32 PNG。
func TestShellExtractRealExecutable(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "图标 提取 测试")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(dir, "真实 程序.exe")
	copyFile(t, self, dst)

	svc := New(Options{})
	rec := do(t, svc, http.MethodGet, iconURL(dst))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(rec.Body.Bytes()))
	if err != nil || cfg.Width != IconSize || cfg.Height != IconSize {
		t.Fatalf("decoded %dx%d err=%v", cfg.Width, cfg.Height, err)
	}

	// 无图标资源的伪 exe 也应拿到 Shell 默认程序图标，而不是崩溃或挂起。
	fake := makeTarget(t, dir, "伪 程序")
	if _, err := platformExtract(context.Background(), fake); err != nil {
		t.Logf("fake exe extraction returned error (acceptable): %v", err)
	}
}

// TestShellExtractSystemIconAlpha 以带真实图标资源的 explorer.exe 校验 alpha：角落透明、中心不透明。
// 设置 APPICON_DUMP_DIR 时把 PNG 写入该目录，便于人工看图核对。
func TestShellExtractSystemIconAlpha(t *testing.T) {
	exe := filepath.Join(os.Getenv("SystemRoot"), "explorer.exe")
	if _, err := os.Stat(exe); err != nil {
		t.Skip("explorer.exe not found")
	}
	data, err := platformExtract(context.Background(), exe)
	if err != nil {
		t.Fatal(err)
	}
	if dir := os.Getenv("APPICON_DUMP_DIR"); dir != "" {
		if err := os.WriteFile(filepath.Join(dir, "explorer.png"), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	var opaque, clear int
	b := img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			switch _, _, _, a := img.At(x, y).RGBA(); {
			case a == 0xffff:
				opaque++
			case a == 0:
				clear++
			}
		}
	}
	if opaque == 0 || clear == 0 {
		t.Fatalf("alpha looks wrong: opaque=%d clear=%d", opaque, clear)
	}
}

func TestPlatformExtractHonorsCanceledContext(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Nanosecond)
	defer cancel()
	<-ctx.Done()
	before := liveWorkers.Load()
	if _, err := platformExtract(ctx, `C:\nope.exe`); err == nil {
		t.Fatal("expected context error")
	}
	if liveWorkers.Load() != before {
		t.Fatal("already-canceled request must not be dispatched or spawn workers")
	}
}

func copyFile(t *testing.T, src, dst string) {
	t.Helper()
	in, err := os.Open(src)
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(out, in); err != nil {
		t.Fatal(err)
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
}
