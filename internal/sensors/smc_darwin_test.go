//go:build darwin

package sensors

import "testing"

func TestDarwinSMCStructSizeAndSample(t *testing.T) {
	if got := smcStructSize(); got != 80 {
		t.Fatalf("AppleSMC smc_key_data size = %d, want 80", got)
	}
	s := &SMC{}
	s.sample()
	got := s.Read()
	if got.CPUTempC != nil && (*got.CPUTempC < 10 || *got.CPUTempC > 105) {
		t.Fatalf("unexpected CPUTempC: %v", *got.CPUTempC)
	}
	if got.GPUTempC != nil && (*got.GPUTempC < 10 || *got.GPUTempC > 105) {
		t.Fatalf("unexpected GPUTempC: %v", *got.GPUTempC)
	}
	if got.FanRPM != nil && *got.FanRPM < 0 {
		t.Fatalf("unexpected negative FanRPM: %v", *got.FanRPM)
	}
}
