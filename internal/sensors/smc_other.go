//go:build !darwin

package sensors

import (
	"context"
	"time"

	"berth/internal/monitor"
)

type SMC struct{}

func StartSMC(context.Context, time.Duration) *SMC { return &SMC{} }
func (*SMC) Read() monitor.Sensors                 { return monitor.Sensors{} }
