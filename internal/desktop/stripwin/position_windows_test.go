//go:build windows

package stripwin

import (
	"image"
	"testing"
	"time"
)

func TestTaskbarPosition(t *testing.T) {
	taskbar, notify := Rect{-1280, 752, 1280, 48}, Rect{-215, 752, 215, 48}
	occupied := []Rect{{-900, 752, 50, 48}, {-850, 752, 450, 48}}
	for _, tc := range []struct {
		name  string
		left  bool
		width int
		want  image.Point
		fits  bool
	}{
		{"beside tray", false, 170, image.Pt(-390, 752), true},
		{"left of apps past widgets", true, 180, image.Pt(-1115, 752), true},
		{"wide strip overlaps app buttons", false, 210, image.Point{}, false},
		{"wide strip overlaps start button", true, 220, image.Point{}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			point, fits := taskbarPosition(taskbar, notify, occupied, -1120, tc.width, 5, tc.left)
			if fits != tc.fits || (fits && point != tc.want) {
				t.Fatalf("got %v, %t; want %v, %t", point, fits, tc.want, tc.fits)
			}
		})
	}
	if _, fits := taskbarPosition(taskbar, Rect{}, occupied, -1280, 170, 5, false); fits {
		t.Fatal("expected the floating fallback without notification area bounds")
	}
}

func TestStripRecreatesDestroyedWindow(t *testing.T) {
	strip := New(Float, Events{})
	t.Cleanup(strip.Close)
	strip.mu.Lock()
	original := strip.hwnd
	strip.mu.Unlock()
	if original == 0 {
		t.Fatal("the test strip window was not created")
	}
	strip.post(wmAppClose)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		strip.mu.Lock()
		replacement := strip.hwnd
		strip.mu.Unlock()
		if replacement != 0 && replacement != original {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("the strip did not recreate its native window")
}
