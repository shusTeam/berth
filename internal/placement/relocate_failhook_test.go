package placement

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

// TestRelocateRollbackWhenCreateJunctionFails 故障注入：relocate 在第 3 步（relocate_create_junction）
// 失败时，前两步（发布副本、改名备份）必须被逆序回滚，源目录原样恢复，journal 状态为 rolled_back。
func TestRelocateRollbackWhenCreateJunctionFails(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, _ := telemetry.NewManager(dataDir)
	defer tel.Shutdown(ctx)
	cfg, _ := config.NewStore(dataDir, tel)
	defer cfg.Close()

	env := newMemEnvStore()
	mgr := NewManager(dataDir, cfg, tel, env, stubMedia{freeGB: 400})

	srcDir := filepath.Join(t.TempDir(), "relocate-src")
	dstDir := filepath.Join(t.TempDir(), "relocate-dst")
	if err := os.MkdirAll(filepath.Join(srcDir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "sub", "keep.txt"), []byte("original-content"), 0o644); err != nil {
		t.Fatal(err)
	}

	injected := errors.New("注入故障: relocate_create_junction")
	safety.SetTxStepFailHook(func(kind, target string) error {
		if kind == "relocate_create_junction" {
			return injected
		}
		return nil
	})
	t.Cleanup(func() { safety.SetTxStepFailHook(nil) })

	entry, err := mgr.RelocateDirectory(ctx, srcDir, dstDir, safety.ConfirmToken{Confirmed: true})
	if err == nil || !strings.Contains(err.Error(), injected.Error()) {
		t.Fatalf("应返回注入错误, got %v", err)
	}
	if entry == nil || entry.Status != "rolled_back" {
		t.Fatalf("journal 状态应为 rolled_back, got %+v", entry)
	}
	if len(entry.Steps) < 3 || entry.Steps[2].Kind != "relocate_create_junction" {
		t.Fatalf("第三步应为 relocate_create_junction: %+v", entry.Steps)
	}
	if entry.Steps[0].RollbackStatus != "rolled_back" || entry.Steps[1].RollbackStatus != "rolled_back" {
		t.Fatalf("前两步应逆序回滚完成: %+v", entry.Steps)
	}

	// 源目录原样恢复：普通目录、内容一致、不是联接
	info, err := os.Lstat(srcDir)
	if err != nil || !info.IsDir() {
		t.Fatalf("源目录应恢复为真实目录: %v", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		t.Fatal("源目录不应残留符号链接")
	}
	if _, err := os.Readlink(srcDir); err == nil {
		t.Fatal("源目录不应残留目录联接")
	}
	content, err := os.ReadFile(filepath.Join(srcDir, "sub", "keep.txt"))
	if err != nil || string(content) != "original-content" {
		t.Fatalf("源目录内容应原样恢复: %q err=%v", content, err)
	}
	// 目标与备份目录都不应残留
	if _, err := os.Lstat(dstDir); !os.IsNotExist(err) {
		t.Fatal("目标目录应被回滚清除")
	}
	if _, err := os.Lstat(srcDir + ".berth-old"); !os.IsNotExist(err) {
		t.Fatal("迁移备份目录应被回滚清除")
	}

	persisted, lerr := safety.ListJournals(dataDir, 10)
	if lerr != nil || len(persisted) != 1 || persisted[0].Status != "rolled_back" {
		t.Fatalf("磁盘 journal 应记录 rolled_back: %+v err=%v", persisted, lerr)
	}
}
