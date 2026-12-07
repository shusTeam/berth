package placement

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

type memEnvStore struct {
	user    map[string]string
	machine map[string]string
}

func newMemEnvStore() *memEnvStore {
	return &memEnvStore{user: map[string]string{}, machine: map[string]string{}}
}

func (m *memEnvStore) GetUser(k string) (string, bool, error) { v, ok := m.user[k]; return v, ok, nil }
func (m *memEnvStore) SetUser(k, v string) error              { m.user[k] = v; return nil }
func (m *memEnvStore) DeleteUser(k string) error              { delete(m.user, k); return nil }
func (m *memEnvStore) ListUser() (map[string]string, error) {
	cp := map[string]string{}
	for k, v := range m.user {
		cp[k] = v
	}
	return cp, nil
}
func (m *memEnvStore) ListMachine() (map[string]string, error) {
	cp := map[string]string{}
	for k, v := range m.machine {
		cp[k] = v
	}
	return cp, nil
}
func (m *memEnvStore) Broadcast() {}

type stubMedia struct {
	hddPrefix string
	freeGB    float64
}

func (s stubMedia) MediaOf(p string) string {
	if s.hddPrefix != "" {
		rp := strings.ToLower(resolveRealPath(p))
		rh := strings.ToLower(resolveRealPath(s.hddPrefix))
		if strings.HasPrefix(rp, rh) || strings.HasPrefix(strings.ToLower(p), strings.ToLower(s.hddPrefix)) {
			return "hdd"
		}
	}
	return "ssd"
}

func (s stubMedia) DiskGauges(_ context.Context, minFree float64) []DiskGauge {
	return []DiskGauge{
		{Mount: volumeRootOf(os.TempDir()), Media: "ssd", TotalGB: 1000, FreeGB: s.freeGB, UsedGB: 1000 - s.freeGB, UsedPct: 40, MinFreeGB: minFree, LowSpace: s.freeGB < minFree},
	}
}

func TestPathHygienePreservesUnexpandedAndMissingDirs(t *testing.T) {
	existingDir := t.TempDir()
	machDir := t.TempDir()
	missingDir := filepath.Join(t.TempDir(), "does-not-exist-yet")
	unexpanded := `%CUSTOM_SDK_UNSET%\bin`

	userPath := strings.Join([]string{
		existingDir,
		existingDir, // 重复项：应移除
		machDir,     // 与机器 PATH 重复：应移除
		unexpanded,  // ADR 0006：未展开变量必须保留
		missingDir,  // ADR 0006：不存在目录只提示，绝不自动删除
	}, string(os.PathListSeparator))

	cleaned, removed, missingAdv := analyzePathHygiene(userPath, machDir)
	if len(removed) != 2 {
		t.Fatalf("expected 2 duplicate entries removed, got %v", removed)
	}
	if !strings.Contains(cleaned, unexpanded) {
		t.Fatalf("expected unexpanded variable %s to be preserved in %s", unexpanded, cleaned)
	}
	if !strings.Contains(cleaned, missingDir) {
		t.Fatalf("expected non-existent directory %s NOT to be auto-deleted from %s", missingDir, cleaned)
	}
	if len(missingAdv) != 1 || missingAdv[0] != missingDir {
		t.Fatalf("expected missing directory reported as advisory, got %v", missingAdv)
	}
}

func TestAuditAskApplyRemindAndPreflightDefaults(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	hddDir := filepath.Join(t.TempDir(), "hdd-disk")
	ssdHot := filepath.Join(t.TempDir(), "ssd-hot")
	_ = os.MkdirAll(hddDir, 0o755)
	_ = os.MkdirAll(ssdHot, 0o755)

	tel, _ := telemetry.NewManager(dataDir)
	defer tel.Shutdown(ctx)
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer cfg.Close()

	env := newMemEnvStore()
	env.user["UV_CACHE_DIR"] = filepath.Join(hddDir, "uv")
	env.user["YARN_CACHE_FOLDER"] = filepath.Join(hddDir, "yarn")

	mgr := NewManager(dataDir, cfg, tel, env, stubMedia{hddPrefix: hddDir, freeGB: 350})
	aud1, err := mgr.Audit(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if aud1.Status != "ask" || len(aud1.Ask) < 2 {
		t.Fatalf("expected first audit status=ask, got %s (%v)", aud1.Status, aud1.Ask)
	}

	aud2, err := mgr.Apply(ctx, []string{"uv"}, []string{"yarn"}, ssdHot, 200, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatal(err)
	}
	if aud2.Status != "ok" {
		t.Fatalf("expected status=ok after accepting uv and declining yarn, got %s (remind=%v)", aud2.Status, aud2.Remind)
	}

	// 新出现机械盘缓存触发 remind，已拒绝的 yarn 不再提醒
	env.user["BUN_INSTALL_CACHE_DIR"] = filepath.Join(hddDir, "bun")
	aud3, err := mgr.Audit(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if aud3.Status != "remind" || len(aud3.Remind) != 1 || aud3.Remind[0] != "bun" {
		t.Fatalf("expected remind=[bun], got status=%s remind=%v", aud3.Status, aud3.Remind)
	}

	// ADR 0006：停机软件默认全部不勾选
	pre, err := mgr.PreflightDowntimeMigration(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, sw := range pre.SoftwareList {
		if sw.Checked {
			t.Fatalf("expected software %s default unchecked, got checked=true", sw.Label)
		}
	}
}

func TestRelocateAndLegacyImportAndTaskLocks(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, _ := telemetry.NewManager(dataDir)
	defer tel.Shutdown(ctx)
	cfg, _ := config.NewStore(dataDir, tel)
	defer cfg.Close()

	env := newMemEnvStore()
	mgr := NewManager(dataDir, cfg, tel, env, stubMedia{freeGB: 400})

	// 1. 迁移目录并修补 pyvenv.cfg，再验证完好
	srcRuntime := filepath.Join(t.TempDir(), "old-py")
	dstRuntime := filepath.Join(t.TempDir(), "ssd-py")
	_ = os.MkdirAll(srcRuntime, 0o755)
	_ = os.WriteFile(filepath.Join(srcRuntime, "pyvenv.cfg"), []byte("home = "+srcRuntime+"\n"), 0o644)
	env.user["VIRTUAL_ENV"] = srcRuntime

	_, err := mgr.RelocateDirectory(ctx, srcRuntime, dstRuntime, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("RelocateDirectory failed: %v", err)
	}
	repaired, _ := os.ReadFile(filepath.Join(dstRuntime, "pyvenv.cfg"))
	if !strings.Contains(string(repaired), dstRuntime) {
		t.Fatalf("expected pyvenv.cfg rewritten to %s, got %s", dstRuntime, string(repaired))
	}
	if env.user["VIRTUAL_ENV"] != dstRuntime {
		t.Fatalf("expected VIRTUAL_ENV updated to %s, got %s", dstRuntime, env.user["VIRTUAL_ENV"])
	}

	// 2. 多 Agent 任务登记重叠保护（含过期仍保护）
	projDir := t.TempDir()
	cacheRoot := filepath.Join(t.TempDir(), "shared-cache")
	subCache := filepath.Join(cacheRoot, "uv")
	_, err = mgr.RegisterTask(ctx, TaskRegistration{
		TaskID:  "agent-task-01",
		Project: projDir,
		Paths:   []string{cacheRoot},
		Resources: []TaskResource{
			{Kind: "volume", ID: "pgdata", DaemonID: "daemon-1"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := mgr.AssertPathUnclaimed(subCache); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected child cache path to be protected by parent registration, got %v", err)
	}
	if err := mgr.AssertDockerUnclaimed("daemon-1", "build-cache", []string{"engine"}); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected registered Docker user to block build-cache prune, got %v", err)
	}

	// 3. 旧版 dev-environment policy.json 导入
	legacyDir := t.TempDir()
	legacyJSON, _ := json.Marshal(map[string]any{
		"policy": map[string]any{
			"environment": map[string]string{"GOCACHE": cacheRoot},
			"placement": map[string]any{
				"hot_root":    cacheRoot,
				"min_free_gb": 200.0,
				"items": map[string]any{
					"go-mod": "accepted",
					"gradle": "declined",
				},
			},
		},
	})
	_ = os.WriteFile(filepath.Join(legacyDir, "policy.json"), legacyJSON, 0o600)
	res, err := mgr.ImportLegacyDevEnvironment(ctx, legacyDir, safety.ConfirmToken{Confirmed: true})
	if err != nil || res["imported_items"] != 2 {
		t.Fatalf("expected 2 imported legacy decisions, got res=%v err=%v", res, err)
	}

	// 4. task layout 输出已确认环境且不自动创建目录
	layout, err := mgr.TaskLayout("agent-task-01")
	if err != nil || layout["created"] != false {
		t.Fatalf("expected TaskLayout created=false, got %v err=%v", layout, err)
	}
}

func TestWSLConfigRewriteAndRuntimeTailStrip(t *testing.T) {
	src := "[wsl2]\nmemory=8GB\n# keep this comment\nautoMemoryReclaim=gradual\nsparseVhd=true\n\n[experimental]\nnetworkingMode=mirrored\n"
	rewritten, moved := rewriteWSLConfigToExperimental(src)
	if len(moved) != 2 {
		t.Fatalf("expected 2 moved experimental keys, got %v", moved)
	}
	if !strings.Contains(rewritten, "[experimental]\nnetworkingMode=mirrored\n# keep this comment\nautoMemoryReclaim=dropCache\nsparseVhd=true") {
		t.Fatalf("unexpected rewritten .wslconfig:\n%s", rewritten)
	}

	stripped := stripRuntimeTail(filepath.Join("E:", "authw", "Apps", "VSCode", "resources", "app", "bin"))
	want := filepath.Join("E:", "authw", "Apps", "VSCode")
	if stripped != want {
		t.Fatalf("expected stripped runtime root %s, got %s", want, stripped)
	}
}
