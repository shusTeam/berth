package desktop

import (
	"context"
	"time"

	"berth/internal/clipboard"
	"berth/internal/safety"
	bsync "berth/internal/sync"
)

func (s *Service) StartGitHubDeviceFlow(purpose string) (bsync.DeviceFlowSession, error) {
	return s.engine.Sync.StartGitHubDeviceFlow(context.Background(), purpose, safety.ConfirmToken{Confirmed: true})
}

// RevokeGitHubDeleteScope 收回 gh 令牌的 delete_repo 权限。
func (s *Service) RevokeGitHubDeleteScope() error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return s.engine.Sync.RevokeDeleteScope(ctx, safety.ConfirmToken{Confirmed: true})
}

// CopyToClipboard 写入系统剪贴板，供前端在拿到设备码时优先调用。
func (s *Service) CopyToClipboard(text string) error {
	return clipboard.Copy(text)
}

func (s *Service) CancelGitHubDeviceFlow() {
	s.engine.Sync.CancelGitHubDeviceFlow()
}
