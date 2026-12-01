//go:build berth_sandbox

package sandbox

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"berth/internal/safety"
)

func TestEnvStorePersistsWithoutSystemRegistry(t *testing.T) {
	stateDir := t.TempDir()
	binDir := filepath.Join(t.TempDir(), "bin")
	store, err := NewEnvStore(stateDir, binDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SetUser("BERTH_SANDBOX_TEST", "ok"); err != nil {
		t.Fatal(err)
	}
	reloaded, err := NewEnvStore(stateDir, binDir)
	if err != nil {
		t.Fatal(err)
	}
	v, ok, err := reloaded.GetUser("BERTH_SANDBOX_TEST")
	if err != nil || !ok || v != "ok" {
		t.Fatalf("expected persisted user env, got %q ok=%v err=%v", v, ok, err)
	}
	machine, err := reloaded.ListMachine()
	if err != nil || len(machine) == 0 {
		t.Fatalf("expected fixed machine env, got %+v err=%v", machine, err)
	}
	if err := reloaded.DeleteUser("BERTH_SANDBOX_TEST"); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := reloaded.GetUser("BERTH_SANDBOX_TEST"); ok {
		t.Fatal("expected deleted env value to disappear")
	}
}

// 迁移A→回滚A→迁移B 场景：Manager 与 journal replay 各持一个 envStore 实例时，
// 后写者不得用过期的内存快照覆盖另一实例已写入的键。
func TestEnvStoreParallelInstancesDoNotClobberRollback(t *testing.T) {
	stateDir := t.TempDir()
	binDir := filepath.Join(t.TempDir(), "bin")
	managerStore, err := NewEnvStore(stateDir, binDir)
	if err != nil {
		t.Fatal(err)
	}
	replayStore, err := NewEnvStore(stateDir, binDir)
	if err != nil {
		t.Fatal(err)
	}

	prevUV := `C:\sandbox-hdd\uv-tools`
	migratedUV := `C:\dev-cache\uv-tools`
	if err := managerStore.SetUser("UV_TOOL_DIR", prevUV); err != nil {
		t.Fatal(err)
	}

	// 迁移A：Manager 实例把 UV_TOOL_DIR 改到迁移目标。
	if err := managerStore.SetUser("UV_TOOL_DIR", migratedUV); err != nil {
		t.Fatal(err)
	}
	// 回滚A：replay 实例把 UV_TOOL_DIR 写回迁移前的值。
	if err := replayStore.SetUser("UV_TOOL_DIR", prevUV); err != nil {
		t.Fatal(err)
	}
	// 迁移B：Manager 实例写无关键 CARGO_HOME。
	if err := managerStore.SetUser("CARGO_HOME", `C:\dev-cache\cargo-home`); err != nil {
		t.Fatal(err)
	}

	// env.json 是唯一事实来源：最终落盘的 UV_TOOL_DIR 必须保持回滚值。
	var disk envStoreDisk
	if err := safety.ReadJSON(filepath.Join(stateDir, "env.json"), &disk); err != nil {
		t.Fatal(err)
	}
	if disk.User["UV_TOOL_DIR"] != prevUV {
		t.Fatalf("落盘 UV_TOOL_DIR 应保持回滚值 %s，实际 %s", prevUV, disk.User["UV_TOOL_DIR"])
	}
	got, ok, err := managerStore.GetUser("UV_TOOL_DIR")
	if err != nil || !ok {
		t.Fatalf("expected UV_TOOL_DIR present, got ok=%v err=%v", ok, err)
	}
	if got != prevUV {
		t.Fatalf("UV_TOOL_DIR 应保持回滚值 %s，实际 %s", prevUV, got)
	}
}

// 同一实例并发写入不同键也不得互相覆盖。
func TestEnvStoreConcurrentWritesKeepBothKeys(t *testing.T) {
	stateDir := t.TempDir()
	binDir := filepath.Join(t.TempDir(), "bin")
	a, err := NewEnvStore(stateDir, binDir)
	if err != nil {
		t.Fatal(err)
	}
	b, err := NewEnvStore(stateDir, binDir)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 2)
	go func() { done <- a.SetUser("KEY_A", "1") }()
	go func() { done <- b.SetUser("KEY_B", "2") }()
	for i := 0; i < 2; i++ {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	user, err := a.ListUser()
	if err != nil {
		t.Fatal(err)
	}
	if user["KEY_A"] != "1" || user["KEY_B"] != "2" {
		t.Fatalf("并发写入丢失键: %+v", user)
	}
}

func TestDockerRunnerStateChangesInMemory(t *testing.T) {
	dataDir := t.TempDir()
	runner := newDockerRunner(Paths{DataDir: dataDir, ProjectsRoot: filepath.Join(dataDir, "sandbox-projects")})
	ctx := context.Background()
	webID := strings.Repeat("a", 64)
	if _, err := runner.Exec(ctx, "fake", []string{"--context", "sandbox", "container", "stop", webID}, time.Second); err != nil {
		t.Fatal(err)
	}
	runner.mu.Lock()
	stopped := !runner.containers[webID].Running && runner.containers[webID].Status == "exited"
	runner.mu.Unlock()
	if !stopped {
		t.Fatal("expected sandbox-web to become stopped")
	}
	if _, err := runner.Exec(ctx, "fake", []string{"--context", "sandbox", "container", "start", webID}, time.Second); err != nil {
		t.Fatal(err)
	}
	runner.mu.Lock()
	started := runner.containers[webID].Running && runner.containers[webID].Status == "running"
	runner.mu.Unlock()
	if !started {
		t.Fatal("expected sandbox-web to become running")
	}
	logs, err := runner.Exec(ctx, "fake", []string{"--context", "sandbox", "logs", "--tail", "20", webID}, time.Second)
	if err != nil || !strings.Contains(logs, "started") {
		t.Fatalf("expected lifecycle logs, got %q err=%v", logs, err)
	}
}

func TestProcessGuardRejectsNonWhitelistedPID(t *testing.T) {
	installProcessGuard()
	err := sandboxProcessGuard(4)
	if safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected PID 4 to be blocked, got %v", err)
	}
}
