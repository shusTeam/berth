//go:build !darwin

package desktop

import "berth/internal/safety"
import "berth/internal/i18n"

func inspectMacCLISymlink() MacCLISymlinkStatus {
	return MacCLISymlinkStatus{Supported: false}
}

func (s *Service) InstallMacCLISymlink(bool) (MacCLISymlinkStatus, error) {
	return MacCLISymlinkStatus{Supported: false}, safety.NewInvalidError(i18n.T("updater.err.mac_only_cli"))
}
