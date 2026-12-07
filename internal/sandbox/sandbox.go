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
		p.DevCacheRoot,
		filepath.Join(home, "AppData", "Local"),
		filepath.Join(home, "AppData", "Roaming"),
		filepath.Join(home, "Temp"),
		filepath.Join(home, ".ssh"),
		filepath.Join(home, ".cache"),
		filepath.Join(home, ".config"),
		filepath.Join(home, ".local", "share"),
		filepath.Dir(p.FixtureLog),
	}
	for _, dir := range dirs {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return Paths{}, err
		}
	}
	gitConfigPath := filepath.Join(home, ".gitconfig")
	if _, statErr := os.Stat(gitConfigPath); os.IsNotExist(statErr) {
		_ = safety.WriteFileAtomic(gitConfigPath, []byte("[user]\n\tname = Berth Sandbox\n\temail = sandbox@berth.local\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n"), 0o600)
	}
	npmrcPath := filepath.Join(home, ".npmrc")
	if _, statErr := os.Stat(npmrcPath); os.IsNotExist(statErr) {
		_ = safety.WriteFileAtomic(npmrcPath, []byte{}, 0o600)
	}
	condarcPath := filepath.Join(home, ".condarc")
	if _, statErr := os.Stat(condarcPath); os.IsNotExist(statErr) {
		_ = safety.WriteFileAtomic(condarcPath, []byte{}, 0o600)
	}
	for _, kv := range os.Environ() {
		key, _, _ := strings.Cut(kv, "=")
		upper := strings.ToUpper(key)
		if strings.HasPrefix(upper, "GIT_CONFIG_KEY_") || strings.HasPrefix(upper, "GIT_CONFIG_VALUE_") {
			_ = os.Unsetenv(key)
		}
	}
	for _, k := range []string{
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_COMMON_DIR",
		"GIT_NAMESPACE",
		"GIT_SUPER_PREFIX",
		"GIT_PREFIX",
		"GIT_CEILING_DIRECTORIES",
		"GIT_DISCOVERY_ACROSS_FILESYSTEM",
		"GIT_ASKPASS",
		"SSH_ASKPASS",
		"GIT_SSH",
		"GIT_SSH_COMMAND",
		"GCM_INTERACTIVE",
		"GIT_CONFIG_COUNT",
		"GIT_CONFIG_PARAMETERS",
	} {
		if err := os.Unsetenv(k); err != nil {
			return Paths{}, err
		}
	}

	npmCacheDir := filepath.Join(p.DevCacheRoot, "npm")
	sets := map[string]string{
		"USERPROFILE":             home,
		"HOME":                    home,
		"LOCALAPPDATA":            filepath.Join(home, "AppData", "Local"),
		"APPDATA":                 filepath.Join(home, "AppData", "Roaming"),
		"TEMP":                    filepath.Join(home, "Temp"),
		"TMP":                     filepath.Join(home, "Temp"),
		"XDG_CACHE_HOME":          filepath.Join(home, ".cache"),
		"XDG_CONFIG_HOME":         filepath.Join(home, ".config"),
		"XDG_DATA_HOME":           filepath.Join(home, ".local", "share"),
		"GIT_CEILING_DIRECTORIES": p.DataDir,
		"GIT_CONFIG_NOSYSTEM":     "1",
		"GIT_CONFIG_GLOBAL":       gitConfigPath,
		"GIT_AUTHOR_NAME":         "Berth Sandbox",
		"GIT_AUTHOR_EMAIL":        "sandbox@berth.local",
		"GIT_COMMITTER_NAME":      "Berth Sandbox",
		"GIT_COMMITTER_EMAIL":     "sandbox@berth.local",
		"GOCACHE":                 filepath.Join(p.DevCacheRoot, "go-build"),
		"GOMODCACHE":              filepath.Join(p.DevCacheRoot, "go-mod"),
		"GOPATH":                  filepath.Join(home, "go"),
		"GOTMPDIR":                filepath.Join(home, "Temp"),
		"GOENV":                   filepath.Join(home, "AppData", "Roaming", "go", "env"),
		"GOTOOLCHAIN":             "local",
		"UV_CACHE_DIR":            filepath.Join(p.DevCacheRoot, "uv"),
		"UV_TOOL_DIR":             filepath.Join(home, "AppData", "Local", "uv", "tools"),
		"UV_TOOL_BIN_DIR":         p.BinDir,
		"UV_PYTHON_INSTALL_DIR":   filepath.Join(home, "AppData", "Local", "uv", "python"),
		"UV_PYTHON_BIN_DIR":       p.BinDir,
		"PIP_CACHE_DIR":           filepath.Join(p.DevCacheRoot, "pip"),
		"npm_config_cache":        npmCacheDir,
		"NPM_CONFIG_CACHE":        npmCacheDir,
		"npm_config_prefix":       filepath.Join(home, "AppData", "Roaming", "npm"),
		"NPM_CONFIG_USERCONFIG":   npmrcPath,
		"pnpm_config_store_dir":   filepath.Join(p.DevCacheRoot, "pnpm-store"),
		"PNPM_HOME":               filepath.Join(home, "AppData", "Local", "pnpm"),
		"YARN_CACHE_FOLDER":       filepath.Join(p.DevCacheRoot, "yarn"),
		"BUN_INSTALL":             filepath.Join(home, ".bun"),
		"BUN_INSTALL_CACHE_DIR":   filepath.Join(p.DevCacheRoot, "bun"),
		"CARGO_HOME":              filepath.Join(p.DevCacheRoot, "cargo"),
		"RUSTUP_HOME":             filepath.Join(home, ".rustup"),
		"GRADLE_USER_HOME":        filepath.Join(p.DevCacheRoot, "gradle"),
		"NUGET_PACKAGES":          filepath.Join(p.DevCacheRoot, "nuget", "packages"),
		"NUGET_HTTP_CACHE_PATH":   filepath.Join(p.DevCacheRoot, "nuget", "v3-cache"),
		"CONDA_PKGS_DIRS":         filepath.Join(p.DevCacheRoot, "conda-pkgs"),
		"CONDA_ENVS_PATH":         filepath.Join(home, ".conda", "envs"),
		"CONDARC":                 condarcPath,
		"SCOOP_CACHE":             filepath.Join(p.DevCacheRoot, "scoop"),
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
	failKind := strings.TrimSpace(os.Getenv("BERTH_SANDBOX_FAIL_STEP"))
	hook, err := safety.ReplayerFailHook(failKind)
	if err != nil {
		return err
	}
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
	safety.SetTxStepFailHook(hook)
	if hook != nil {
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
