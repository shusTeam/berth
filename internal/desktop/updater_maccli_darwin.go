//go:build darwin

package desktop

import (
	"context"
	"os"
	"path/filepath"

	"berth/internal/safety"
)

func darwinCLIPaths() (string, []string) {
	exe, err := os.Executable()
	if err != nil {
		return "", nil
	}
	var candidates []string
	candidates = append(candidates, "/usr/local/bin/berth")
	if home, hErr := os.UserHomeDir(); hErr == nil && home != "" {
		candidates = append(candidates, filepath.Join(home, ".local", "bin", "berth"))
	}
	return exe, candidates
}

func inspectMacCLISymlink() MacCLISymlinkStatus {
	exe, candidates := darwinCLIPaths()
	return inspectCLISymlinkAt(osMacCLIFS{}, exe, candidates)
}

func (s *Service) InstallMacCLISymlink(confirmed bool) (MacCLISymlinkStatus, error) {
	tok := safety.ConfirmToken{Confirmed: confirmed}
	exe, candidates := darwinCLIPaths()
	dataDir := ""
	if s != nil && s.engine != nil {
		dataDir = s.engine.DataDir
	}
	return installCLISymlinkAt(context.Background(), osMacCLIFS{}, dataDir, exe, candidates, tok)
}
