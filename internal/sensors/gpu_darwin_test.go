//go:build darwin

package sensors

import "testing"

func TestDarwinGPUSample(t *testing.T) {
	got := sampleDarwinGPU()
	if got.GPUName == "" && got.GPUPercent == nil {
		t.Skip("no IOAccelerator exposed in current environment")
	}
	if got.GPUPercent == nil {
		t.Fatalf("expected GPUPercent populated when GPU %q is detected", got.GPUName)
	}
	if *got.GPUPercent < 0 || *got.GPUPercent > 100 {
		t.Fatalf("unexpected GPU utilization %.2f", *got.GPUPercent)
	}
}
