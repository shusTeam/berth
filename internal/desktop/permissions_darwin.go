//go:build darwin

package desktop

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"

	"berth/internal/updaterext"
)

func probeDarwinFullDiskAccess(home string) bool {
	if home == "" {
		return false
	}
	tccDB := filepath.Join(home, "Library", "Application Support", "com.apple.TCC", "TCC.db")
	if f, err := os.Open(tccDB); err == nil {
		_ = f.Close()
		return true
	}
	// If TCC.db is absent in non-standard environments, check user's protected .Trash directory readability.
	trashDir := filepath.Join(home, ".Trash")
	if _, err := os.ReadDir(trashDir); err == nil {
		if _, statErr := os.Stat(tccDB); os.IsNotExist(statErr) {
			return true
		}
	}
	return false
}

func (s *Service) inspectMacPermissions() MacPermissionsSnapshot {
	home, _ := os.UserHomeDir()
	fda := probeDarwinFullDiskAccess(home)
	loginEnabled, _ := s.GetAutostart()
	pf := updaterext.Preflight(s.sandbox)

	fdaStatus := "missing"
	if fda {
		fdaStatus = "granted"
	}
	loginStatus := "disabled"
	if loginEnabled {
		loginStatus = "enabled"
	}
	installStatus := "granted"
	if !pf.CanUpdate {
		installStatus = "blocked"
	}

	return MacPermissionsSnapshot{
		Supported:        true,
		Platform:         runtime.GOOS,
		FullDiskAccess:   fda,
		LoginItemEnabled: loginEnabled,
		InstallReady:     pf.CanUpdate,
		AppBundlePath:    pf.TargetPath,
		Items: []MacPermissionItem{
			{
				Key:          "full_disk_access",
				Status:       fdaStatus,
				SettingsPane: "all_files",
			},
			{
				Key:          "files_and_folders",
				Status:       "on_demand",
				SettingsPane: "files_and_folders",
			},
			{
				Key:          "local_network",
				Status:       "on_demand",
				SettingsPane: "local_network",
			},
			{
				Key:          "login_items",
				Status:       loginStatus,
				SettingsPane: "login_items",
			},
			{
				Key:          "app_location",
				Status:       installStatus,
				SettingsPane: "security",
				Detail:       pf.Message,
			},
		},
	}
}

func openMacSettingsURL(targetURL string) error {
	return exec.Command("open", targetURL).Start()
}
