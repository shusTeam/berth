package desktop

import (
	"berth/internal/i18n"
	"berth/internal/safety"
)

type MacPermissionItem struct {
	Key          string `json:"key"`
	Status       string `json:"status"` // granted | missing | on_demand | enabled | disabled | blocked
	SettingsPane string `json:"settings_pane"`
	Detail       string `json:"detail,omitempty"`
}

type MacPermissionsSnapshot struct {
	Supported        bool                `json:"supported"`
	Platform         string              `json:"platform"`
	FullDiskAccess   bool                `json:"full_disk_access"`
	LoginItemEnabled bool                `json:"login_item_enabled"`
	InstallReady     bool                `json:"install_ready"`
	AppBundlePath    string              `json:"app_bundle_path,omitempty"`
	Items            []MacPermissionItem `json:"items,omitempty"`
}

var macSettingsPaneURLs = map[string]string{
	"all_files":         "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
	"files_and_folders": "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
	"local_network":     "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork",
	"login_items":       "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
	"security":          "x-apple.systempreferences:com.apple.preference.security",
}

func macSystemSettingsURL(pane string) (string, bool) {
	url, ok := macSettingsPaneURLs[pane]
	return url, ok
}

func (s *Service) GetMacPermissions() MacPermissionsSnapshot {
	return s.inspectMacPermissions()
}

func (s *Service) OpenMacSystemSettings(pane string) error {
	targetURL, ok := macSystemSettingsURL(pane)
	if !ok {
		return safety.NewInvalidError(i18n.T("perms.err.invalid_pane", pane))
	}
	return openMacSettingsURL(targetURL)
}
