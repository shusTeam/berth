//go:build berth_sandbox

package sandboxcore

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"berth/internal/config"
	"berth/internal/core"
	"berth/internal/sandbox"
	"berth/internal/sync"
)

func EngineOptions() (core.EngineOptions, error) {
	p, err := sandbox.PrepareEnvironment()
	if err != nil {
		return core.EngineOptions{}, err
	}
	envStore, err := sandbox.NewEnvStore(p.StateDir, p.BinDir)
	if err != nil {
		return core.EngineOptions{}, err
	}
	return core.EngineOptions{
		DataDir:     p.DataDir,
		HomeDir:     p.HomeDir,
		BinDir:      p.BinDir,
		EnvStore:    envStore,
		Media:       sandbox.NewMediaDetector(p),
		DockerRun:   sandbox.NewDockerRunner(p),
		PortScan:    sandbox.FilteredTCPConnScanner,
		ProcScan:    sandbox.FilteredProcessLister,
		SecretStore: sync.NewMemorySecretStore(),

		LockFixtureAllowed: sandbox.IsLockFixture,
		LockFixtureSignal:  sandbox.SignalLockFixture,
	}, nil
}

func ValidateEngine(eng *core.Engine) error {
	if eng == nil {
		return fmt.Errorf("沙箱自检失败: 引擎为空")
	}
	p, err := sandbox.PrepareEnvironment()
	if err != nil {
		return err
	}
	snap, _ := eng.Config.Snapshot()
	if snap == nil {
		return fmt.Errorf("沙箱自检失败: 配置快照为空")
	}
	roots := config.EffectiveScanRoots(snap)
	if len(roots) != 1 || !samePath(roots[0], p.ProjectsRoot) {
		return fmt.Errorf("沙箱自检失败: 生效扫描根为 %v，唯一允许值是 %s", roots, p.ProjectsRoot)
	}
	type projectPathRef struct {
		id   string
		path string
	}
	var projectPaths []projectPathRef
	for id, rp := range snap.Projects {
		if strings.TrimSpace(rp.Project.LocalPath) != "" {
			projectPaths = append(projectPaths, projectPathRef{id: id, path: rp.Project.LocalPath})
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	indexed := eng.Projects.RefreshIndex(ctx)
	cancel()
	for _, item := range indexed {
		projectPaths = append(projectPaths, projectPathRef{id: item.ID, path: item.RootDir})
	}
	for _, item := range projectPaths {
		if item.path == "" || !withinPath(p.DataDir, item.path) {
			return fmt.Errorf("沙箱自检失败: 项目路径越出 BERTH_DATA_DIR: %s -> %s", item.id, item.path)
		}
	}
	return nil
}

func samePath(a, b string) bool {
	return normalizePath(a) == normalizePath(b)
}

func withinPath(root, target string) bool {
	r := normalizePath(root)
	t := normalizePath(target)
	return t == r || strings.HasPrefix(t, r+"/")
}

func normalizePath(path string) string {
	path = strings.TrimSpace(os.ExpandEnv(path))
	if path == "" {
		return ""
	}
	abs, err := filepath.Abs(path)
	if err == nil {
		path = abs
	}
	path = filepath.Clean(path)
	if runtime.GOOS == "windows" {
		path = strings.TrimSuffix(path, `\`)
		return strings.ToLower(strings.ReplaceAll(path, `\`, `/`))
	}
	return path
}
