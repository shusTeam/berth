//go:build berth_sandbox

package sandbox

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"berth/internal/docker"
	"berth/internal/placement"
	"berth/internal/safety"

	toml "github.com/pelletier/go-toml/v2"
)

type Paths struct {
	DataDir      string
	HomeDir      string
	BinDir       string
	StateDir     string
	ProjectsRoot string
	TrashDir     string
	HDDRoot      string
	RuntimeRoot  string
	DevCacheRoot string
	FixtureLog   string
}

func RequireDataDir() (string, error) {
	raw := strings.TrimSpace(os.Getenv("BERTH_DATA_DIR"))
	if raw == "" {
		return "", fmt.Errorf("berth_sandbox 构建必须显式设置 BERTH_DATA_DIR，已拒绝启动以避免触碰正式数据目录")
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", err
	}
	dataDir := filepath.Clean(abs)
	if local := os.Getenv("LOCALAPPDATA"); local != "" {
		real := filepath.Clean(filepath.Join(local, "Berth"))
		if rel, relErr := filepath.Rel(real, dataDir); relErr == nil && !strings.HasPrefix(rel, "..") {
			return "", fmt.Errorf("BERTH_DATA_DIR (%s) 指向正式数据目录 %s，berth_sandbox 已拒绝启动", dataDir, real)
		}
	}
	return dataDir, nil
}

func PrepareEnvironment() (Paths, error) {
	dataDir, err := RequireDataDir()
	if err != nil {
		return Paths{}, err
	}
	home := filepath.Join(dataDir, "sandbox-home")
	p := Paths{
		DataDir:      dataDir,
		HomeDir:      home,
		BinDir:       filepath.Join(home, "bin"),
		StateDir:     filepath.Join(dataDir, "sandbox-state"),
		ProjectsRoot: filepath.Join(dataDir, "sandbox-projects"),
		TrashDir:     filepath.Join(dataDir, "sandbox-trash"),
		HDDRoot:      filepath.Join(dataDir, "sandbox-hdd"),
		RuntimeRoot:  filepath.Join(dataDir, "sandbox-runtime"),
		DevCacheRoot: filepath.Join(home, "AppData", "Local", "dev-cache"),
		FixtureLog:   filepath.Join(dataDir, "logs", "sandbox.log"),
	}
	if override := strings.TrimSpace(os.Getenv("BERTH_SANDBOX_HDD_ROOT")); override != "" {
		if abs, err := filepath.Abs(override); err == nil {
			candidate := filepath.Clean(abs)
			if withinPath(dataDir, candidate) {
				p.HDDRoot = candidate
			}
		}
	}
	dirs := []string{
		home,
		p.BinDir,
		p.StateDir,
		p.ProjectsRoot,
		p.TrashDir,
		p.HDDRoot,
		p.RuntimeRoot,
		filepath.Join(home, "AppData", "Local"),
		filepath.Join(home, "AppData", "Roaming"),
		filepath.Join(home, "Temp"),
		filepath.Join(home, ".ssh"),
		filepath.Dir(p.FixtureLog),
	}
	for _, dir := range dirs {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return Paths{}, err
		}
	}
	sets := map[string]string{
		"USERPROFILE":  home,
		"HOME":         home,
		"LOCALAPPDATA": filepath.Join(home, "AppData", "Local"),
		"APPDATA":      filepath.Join(home, "AppData", "Roaming"),
		"TEMP":         filepath.Join(home, "Temp"),
		"TMP":          filepath.Join(home, "Temp"),
	}
	if runtime.GOOS != "windows" {
		sets["XDG_CACHE_HOME"] = filepath.Join(home, ".cache")
		sets["XDG_CONFIG_HOME"] = filepath.Join(home, ".config")
		sets["XDG_DATA_HOME"] = filepath.Join(home, ".local", "share")
		for _, dir := range []string{sets["XDG_CACHE_HOME"], sets["XDG_CONFIG_HOME"], sets["XDG_DATA_HOME"]} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				return Paths{}, err
			}
		}
	}
	for k, v := range sets {
		if err := os.Setenv(k, v); err != nil {
			return Paths{}, err
		}
	}
	if err := os.Setenv("BERTH_DATA_DIR", dataDir); err != nil {
		return Paths{}, err
	}
	return p, nil
}

func SetupCLI() error {
	_, err := PrepareEnvironment()
	return err
}

func SetupDaemon() error {
	p, err := PrepareEnvironment()
	if err != nil {
		return err
	}
	if err := WriteWorkspaceConfig(p); err != nil {
		return err
	}
	envStore, err := NewEnvStore(p.StateDir, p.BinDir)
	if err != nil {
		return err
	}
	placement.SetReplayEnvStore(envStore)
	dockerRunner := NewDockerRunner(p)
	docker.SetReplayRunner(dockerRunner)
	safety.SetTestTrashSink(p.TrashDir)
	installProcessGuard()
	if failKind := strings.TrimSpace(os.Getenv("BERTH_SANDBOX_FAIL_STEP")); failKind != "" {
		safety.SetTxStepFailHook(func(kind, target string) error {
			if kind == failKind {
				return fmt.Errorf("沙箱故障注入: 步骤 %s (%s) 按 BERTH_SANDBOX_FAIL_STEP 强制失败", kind, target)
			}
			return nil
		})
		logLine(p, "已启用事务步骤故障注入: BERTH_SANDBOX_FAIL_STEP=%s", failKind)
	}
	return ensureFixtures(p, envStore)
}

// Engine wiring that needs the concrete core engine type lives in
// internal/sandboxcore, keeping this low-level fixture package independent of core.
func WriteWorkspaceConfig(p Paths) error {
	minFree := 1.0
	maxTarget := 1.0
	grace := 1
	ws := struct {
		Schema    int `toml:"schema"`
		Workspace struct {
			ScanRootsWindows           []string `toml:"scan_roots_windows"`
			ScanRootsDarwin            []string `toml:"scan_roots_darwin"`
			HotRootWindows             string   `toml:"hot_root_windows"`
			HotRootDarwin              string   `toml:"hot_root_darwin"`
			RuntimeRelocateRootWindows string   `toml:"runtime_relocate_root_windows"`
			MinFreeGB                  *float64 `toml:"min_free_gb"`
			MaxTargetGB                *float64 `toml:"max_target_gb"`
			GraceSeconds               *int     `toml:"grace_seconds"`
		} `toml:"workspace"`
	}{Schema: 1}
	ws.Workspace.ScanRootsWindows = []string{p.ProjectsRoot}
	ws.Workspace.ScanRootsDarwin = []string{p.ProjectsRoot}
	ws.Workspace.HotRootWindows = p.DevCacheRoot
	ws.Workspace.HotRootDarwin = p.DevCacheRoot
	ws.Workspace.RuntimeRelocateRootWindows = p.RuntimeRoot
	ws.Workspace.MinFreeGB = &minFree
	ws.Workspace.MaxTargetGB = &maxTarget
	ws.Workspace.GraceSeconds = &grace
	raw, err := toml.Marshal(ws)
	if err != nil {
		return err
	}
	return safety.WriteFileAtomic(filepath.Join(p.DataDir, "managed", "workspace.toml"), raw, 0o600)
}

func samePath(a, b string) bool {
	return normalizePath(a) == normalizePath(b)
}

func withinPath(root, target string) bool {
	rootN := normalizePath(root)
	targetN := normalizePath(target)
	if rootN == targetN {
		return true
	}
	if !strings.HasSuffix(rootN, string(os.PathSeparator)) {
		rootN += string(os.PathSeparator)
	}
	return strings.HasPrefix(targetN, rootN)
}

func normalizePath(p string) string {
	clean := filepath.Clean(strings.TrimSpace(os.ExpandEnv(p)))
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	return clean
}

func logLine(p Paths, format string, args ...any) {
	line := fmt.Sprintf(format, args...)
	_ = os.MkdirAll(filepath.Dir(p.FixtureLog), 0o700)
	f, err := os.OpenFile(p.FixtureLog, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err == nil {
		_, _ = fmt.Fprintf(f, "%s %s\n", time.Now().Format(time.RFC3339), line)
		_ = f.Close()
	}
	_, _ = fmt.Fprintln(os.Stderr, line)
}
