//go:build berth_sandbox

package sandbox

import (
	"context"

	"berth/internal/placement"
)

type mediaDetector struct {
	paths Paths
}

func NewMediaDetector(p Paths) placement.MediaDetector {
	return &mediaDetector{paths: p}
}

func (m *mediaDetector) MediaOf(path string) string {
	if withinPath(m.paths.HDDRoot, path) {
		return "hdd"
	}
	if withinPath(m.paths.DataDir, path) {
		return "ssd"
	}
	return "unknown"
}

func (m *mediaDetector) DiskGauges(_ context.Context, minFreeGB float64) []placement.DiskGauge {
	return []placement.DiskGauge{
		{
			Mount:      m.paths.HomeDir,
			Media:      "ssd",
			TotalGB:    512,
			FreeGB:     256,
			UsedGB:     256,
			UsedPct:    50,
			TotalBytes: 512 << 30,
			FreeBytes:  256 << 30,
			MinFreeGB:  minFreeGB,
			LowSpace:   256 < minFreeGB,
		},
		{
			Mount:      m.paths.HDDRoot,
			Media:      "hdd",
			TotalGB:    2048,
			FreeGB:     1024,
			UsedGB:     1024,
			UsedPct:    50,
			TotalBytes: 2048 << 30,
			FreeBytes:  1024 << 30,
			MinFreeGB:  minFreeGB,
			LowSpace:   1024 < minFreeGB,
		},
	}
}
