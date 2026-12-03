package buildinfo

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

var (
	Version          = "0.1.0-dev"
	Commit           = "dev"
	BuildTime        = ""
	ReleaseRepo      = "shusTeam/berth"
	RepositoryURL    = "https://github.com/shusTeam/berth"
	UpdaterPublicKey = ""
)

// IsPrereleaseVersion reports whether v carries a SemVer prerelease suffix (e.g. -rc.1).
func IsPrereleaseVersion(v string) bool {
	trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(v, "v"), "V"))
	return strings.Contains(trimmed, "-")
}

// DecodeUpdaterPublicKey parses UpdaterPublicKey from PEM or base64 raw/DER bytes.
func DecodeUpdaterPublicKey() []byte {
	raw := strings.TrimSpace(UpdaterPublicKey)
	if raw == "" {
		return nil
	}
	if strings.Contains(raw, "-----BEGIN") {
		return []byte(raw)
	}
	if decoded, err := base64.StdEncoding.DecodeString(raw); err == nil && len(decoded) > 0 {
		return decoded
	}
	if decoded, err := base64.RawStdEncoding.DecodeString(raw); err == nil && len(decoded) > 0 {
		return decoded
	}
	return nil
}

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
