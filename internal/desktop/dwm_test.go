//go:build windows

package desktop

import "testing"

func TestDWMBackdropConstants(t *testing.T) {
	got := [...]uint32{dwmwaSystemBackdropType, dwmsbtAuto, dwmsbtNone, dwmsbtMainWindow, dwmsbtTransientWindow, dwmsbtTabbedWindow}
	want := [...]uint32{38, 0, 1, 2, 3, 4}
	if got != want {
		t.Fatalf("DWM constants = %v, want %v", got, want)
	}
}

func TestDWMBackdropPlan(t *testing.T) {
	tests := []struct {
		renderTier string
		want       uint32
	}{
		{"low", dwmsbtNone},
		{"standard", dwmsbtMainWindow},
		{"", dwmsbtMainWindow},
		{"unknown", dwmsbtMainWindow},
	}
	for _, tt := range tests {
		if got := planWindowsBackdrop(tt.renderTier); got != tt.want {
			t.Errorf("render tier %q: backdrop = %d, want %d", tt.renderTier, got, tt.want)
		}
	}
	if ApplyWindowAppearance(nil, false, "low") {
		t.Fatal("expected an absent native window to return false")
	}
}
