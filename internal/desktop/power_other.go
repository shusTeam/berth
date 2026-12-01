//go:build !windows && !darwin

package desktop

import "berth/internal/core"

func powerState() core.PowerState { return core.PowerState{} }
