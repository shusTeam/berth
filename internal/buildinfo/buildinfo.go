package buildinfo

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
)

var (
	Version       = "0.1.0"
	Commit        = "dev"
	RepositoryURL = "https://github.com/shusfun/berth"
)

func DataDir() (string, error) {
	if override := os.Getenv("BERTH_DATA_DIR"); override != "" {
		abs, err := filepath.Abs(override)
		if err != nil {
			return "", err
		}
		return abs, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	switch runtime.GOOS {
	case "windows":
		localAppData := os.Getenv("LOCALAPPDATA")
		if localAppData == "" {
			localAppData = filepath.Join(home, "AppData", "Local")
		}
		return filepath.Join(localAppData, "Berth"), nil
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "Berth"), nil
	default:
		return "", errors.New("Berth 仅支持 Windows 与 macOS")
	}
}

func HostID() string {
	host, _ := os.Hostname()
	home, _ := os.UserHomeDir()
	sum := sha256.Sum256([]byte(host + "|" + runtime.GOOS + "|" + home))
	return hex.EncodeToString(sum[:])
}
