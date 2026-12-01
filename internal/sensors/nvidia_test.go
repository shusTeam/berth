package sensors

import "testing"

func TestParseNVIDIALine(t *testing.T) {
	got, ok := parseNVIDIA("NVIDIA GeForce RTX 3070, 20, 3903, 8192, 39")
	if !ok || got.GPUName != "NVIDIA GeForce RTX 3070" || *got.GPUPercent != 20 || *got.GPUMemUsedMB != 3903 || *got.GPUTempC != 39 {
		t.Fatalf("%+v %v", got, ok)
	}
	got, ok = parseNVIDIA("Some GPU, [N/A], [N/A], 8192, 41")
	if !ok || got.GPUPercent != nil || *got.GPUTempC != 41 {
		t.Fatalf("unsupported fields must stay unknown: %+v", got)
	}
	if _, ok := parseNVIDIA("garbage"); ok {
		t.Fatal("garbage accepted")
	}
}
