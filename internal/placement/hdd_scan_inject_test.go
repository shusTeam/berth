package placement

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"berth/internal/config"
	"berth/internal/telemetry"
)

// scanHDDRuntimeDirs 必须通过注入的 EnvStore 变量表展开 %VAR% 引用，
// 而不是读进程真实环境；否则沙箱/测试会扫到宿主机目录。
func TestScanHDDRuntimeDirsUsesInjectedEnvExpansion(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("PATH 变量展开语义按 Windows 验证")
	}
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(t.Context())
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer cfg.Close()

	hddRoot := t.TempDir()
	uvDir := filepath.Join(hddRoot, "uv-tools")
	if err := os.MkdirAll(uvDir, 0o700); err != nil {
		t.Fatal(err)
	}

	env := newMemEnvStore()
	// 用户级 UV_TOOL_DIR 用 %SANDBOX_HDD% 间接引用，变量表内必须能自洽展开。
	_ = env.SetUser("SANDBOX_HDD", hddRoot)
	_ = env.SetUser("UV_TOOL_DIR", `%SANDBOX_HDD%\uv-tools`)

	media := stubMedia{freeGB: 400, hddPrefix: hddRoot}
	mgr := NewManager(dataDir, cfg, tel, env, media)

	userEnv, _ := env.ListUser()
	machEnv, _ := env.ListMachine()
	items := mgr.scanHDDRuntimeDirs(userEnv, machEnv, filepath.Join(t.TempDir(), "hot"))
	found := false
	for _, it := range items {
		if strings.EqualFold(filepath.Clean(it.CurrentPath), filepath.Clean(uvDir)) {
			found = true
		}
	}
	if !found {
		t.Fatalf("注入环境表中的 HDD 运行时目录未被扫出: %+v", items)
	}

	// 反向验证：把变量删掉后不应再扫出（证明确实读注入表而不是进程环境）。
	_ = env.DeleteUser("UV_TOOL_DIR")
	userEnv, _ = env.ListUser()
	items = mgr.scanHDDRuntimeDirs(userEnv, machEnv, filepath.Join(t.TempDir(), "hot"))
	for _, it := range items {
		if strings.EqualFold(filepath.Clean(it.CurrentPath), filepath.Clean(uvDir)) {
			t.Fatalf("删除注入变量后仍扫出该目录: %+v", it)
		}
	}
}

// 迁移预检目标路径由后端给出：机械盘运行时目录的 target_path 必须是
// 热盘根目录拼目录 basename（如 <hot>\uv-tools），前端不得再自行拼 item.id。
func TestAuditRuntimeItemCarriesSuggestedTarget(t *testing.T) {
	ctx := t.Context()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer cfg.Close()

	hddRoot := t.TempDir()
	uvDir := filepath.Join(hddRoot, "uv-tools")
	if err := os.MkdirAll(uvDir, 0o700); err != nil {
		t.Fatal(err)
	}

	env := newMemEnvStore()
	_ = env.SetUser("UV_TOOL_DIR", uvDir)
	media := stubMedia{freeGB: 400, hddPrefix: hddRoot}
	mgr := NewManager(dataDir, cfg, tel, env, media)

	aud, err := mgr.Audit(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	var runtimeItem *PlacementItem
	for i := range aud.Items {
		if aud.Items[i].Kind == "runtime" && strings.EqualFold(resolveRealPath(aud.Items[i].CurrentPath), resolveRealPath(uvDir)) {
			runtimeItem = &aud.Items[i]
		}
	}
	if runtimeItem == nil {
		t.Fatalf("审计未扫出 uv-tools 运行时目录: %+v", aud.Items)
	}
	want := filepath.Join(aud.HotRoot, "uv-tools")
	if !strings.EqualFold(filepath.Clean(runtimeItem.TargetPath), filepath.Clean(want)) {
		t.Fatalf("runtime 项 target_path 应为 %s，实际 %q", want, runtimeItem.TargetPath)
	}
}
