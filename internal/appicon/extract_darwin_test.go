//go:build darwin && cgo

package appicon

import (
	"bytes"
	"image/png"
	"net/http"
	"os"
	"testing"
)

// TestNSWorkspaceExtractRealApp 走真实 NSWorkspace 链路，确认系统 .app 输出 32x32 PNG。
func TestNSWorkspaceExtractRealApp(t *testing.T) {
	var app string
	for _, p := range []string{"/System/Applications/Calculator.app", "/System/Applications/Utilities/Terminal.app", "/Applications/Safari.app"} {
		if _, err := os.Stat(p); err == nil {
			app = p
			break
		}
	}
	if app == "" {
		t.Skip("no system .app bundle found")
	}
	rec := do(t, New(Options{}), http.MethodGet, iconURL(app))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(rec.Body.Bytes()))
	if err != nil || cfg.Width != IconSize || cfg.Height != IconSize {
		t.Fatalf("decoded %dx%d err=%v", cfg.Width, cfg.Height, err)
	}
}
