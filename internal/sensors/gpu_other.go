//go:build !darwin

package sensors

import (
	"context"
	"time"

	"berth/internal/monitor"
)

type DarwinGPU struct{}

func StartDarwinGPU(context.Context, time.Duration) *DarwinGPU { return &DarwinGPU{} }
func (*DarwinGPU) Read() monitor.Sensors                      { return monitor.Sensors{} }
