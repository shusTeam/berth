package desktop

import (
	"context"

	"berth/internal/core"
	"berth/internal/lockprobe"
	"berth/internal/safety"
)

func (s *Service) InspectFileLocks(targetPath string, includeOSProbe bool, timeoutMs int) (lockprobe.LockInspectResult, error) {
	return s.engine.InspectFileLocks(context.Background(), targetPath, includeOSProbe, timeoutMs)
}

func (s *Service) UnlockFileHolders(targetPath string, holders []safety.ProcessIdentity, confirmed bool) (core.UnlockFileHoldersResult, error) {
	return s.engine.UnlockFileHolders(context.Background(), targetPath, holders, safety.ConfirmToken{Confirmed: confirmed})
}
