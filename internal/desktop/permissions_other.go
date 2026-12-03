//go:build !darwin

package desktop

import (
	"runtime"

	"berth/internal/i18n"
	"berth/internal/safety"
)

func (s *Service) inspectMacPermissions() MacPermissionsSnapshot {
	return MacPermissionsSnapshot{
		Supported: false,
		Platform:  runtime.GOOS,
	}
}

func openMacSettingsURL(string) error {
	return safety.NewInvalidError(i18n.T("perms.err.mac_only"))
}
