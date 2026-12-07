package safety

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// ReadInstanceLockPID reads the owning process PID from <DataDir>/state/instance.lock, returning 0 if missing or invalid.
func ReadInstanceLockPID(dataDir string) int {
	raw, err := os.ReadFile(filepath.Join(dataDir, "state", "instance.lock"))
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 {
		return 0
	}
	return pid
}
