package supervisor

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"berth/internal/config"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/telemetry"

	toml "github.com/pelletier/go-toml/v2"
	"github.com/shirou/gopsutil/v4/process"
)

// TestScanPortlessWorkloadsUsesInjectedProcessLister 验证无端口活跃开发进程的枚举
// 走注入点（沙箱借此过滤宿主机进程），而不是直接枚举全系统进程。
func TestScanPortlessWorkloadsUsesInjectedProcessLister(t *testing.T) {
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tel.Shutdown(context.Background()) })
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cfg.Close() })

	projDir := filepath.Join(dataDir, "proj-demo")
	if err := os.MkdirAll(projDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "package.json"), []byte(`{"name":"proj-demo"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	pf := config.ProjectFile{Schema: 1, ID: "proj-demo", Name: "proj-demo", LocalPath: projDir, Kind: "node"}
	raw, err := toml.Marshal(pf)
	if err != nil {
		t.Fatal(err)
	}
	if err := safety.WriteFileAtomic(filepath.Join(dataDir, "managed", "projects", "proj-demo.toml"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := cfg.Reload(t.Context()); err != nil {
		t.Fatal(err)
	}

	called := false
	lister := func(ctx context.Context) ([]*process.Process, error) {
		called = true
		return []*process.Process{}, nil
	}
	mgr, err := NewManager(dataDir, cfg, tel, nil, nil, nil, lister)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	mgr.SetProjectsManager(projects.NewManager(dataDir, cfg, tel))

	ctx := context.Background()
	snap, _ := cfg.Snapshot()
	out := mgr.scanPortlessProjectWorkloads(ctx, snap, nil, nil, map[string]bool{"node": true}, nil, nil)
	if !called {
		t.Fatal("scanPortlessProjectWorkloads 未使用注入的进程枚举器")
	}
	if len(out) != 0 {
		t.Fatalf("注入空进程列表时不应出现无端口工作负载: %+v", out)
	}
}

// TestDefaultProcessListerFallback 验证正式构建不注入时回退到系统枚举且行为不变。
func TestDefaultProcessListerFallback(t *testing.T) {
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tel.Shutdown(context.Background()) })
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cfg.Close() })
	mgr, err := NewManager(dataDir, cfg, tel, nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	procs, err := mgr.listProcs(context.Background())
	if err != nil {
		t.Fatalf("默认进程枚举失败: %v", err)
	}
	found := false
	self := int32(os.Getpid())
	for _, p := range procs {
		if p.Pid == self {
			found = true
			break
		}
	}
	if !found {
		t.Fatal("默认进程枚举应包含当前测试进程")
	}
}
