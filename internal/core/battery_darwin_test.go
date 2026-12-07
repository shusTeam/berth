//go:build darwin

package core

import "testing"

func TestDarwinBatteryReadDoesNotPanic(t *testing.T) {
	pct, _ := readBattery()
	if pct != nil && (*pct < 0 || *pct > 100) {
		t.Fatalf("unexpected battery percent: %v", *pct)
	}
}
