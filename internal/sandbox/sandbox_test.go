//go:build berth_sandbox

package sandbox

import (
	"context"
	"os"
	"os/exec"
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

func TestPrepareEnvironmentIsolatesToolCacheVars(t *testing.T) {
	restoreEnvKeys := []string{
		"USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP",
		"XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
		"GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME",
		"GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
		"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE",
		"GIT_SUPER_PREFIX", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES",
		"GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_ASKPASS", "SSH_ASKPASS",
		"GIT_SSH", "GIT_SSH_COMMAND", "GCM_INTERACTIVE",
		"GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS",
		"GOCACHE", "GOMODCACHE", "GOPATH", "GOTMPDIR", "GOENV", "GOTOOLCHAIN",
		"UV_CACHE_DIR", "UV_TOOL_DIR", "UV_TOOL_BIN_DIR", "UV_PYTHON_INSTALL_DIR", "UV_PYTHON_BIN_DIR",
		"PIP_CACHE_DIR", "npm_config_cache", "NPM_CONFIG_CACHE", "npm_config_prefix", "NPM_CONFIG_USERCONFIG",
		"pnpm_config_store_dir", "PNPM_HOME", "YARN_CACHE_FOLDER",
		"BUN_INSTALL", "BUN_INSTALL_CACHE_DIR", "CARGO_HOME", "RUSTUP_HOME",
		"GRADLE_USER_HOME", "NUGET_PACKAGES", "NUGET_HTTP_CACHE_PATH",
		"CONDA_PKGS_DIRS", "CONDA_ENVS_PATH", "CONDARC", "SCOOP_CACHE",
		"BERTH_DATA_DIR",
	}
	for _, k := range restoreEnvKeys {
		k := k
		if orig, ok := os.LookupEnv(k); ok {
			t.Setenv(k, orig)
		} else {
			t.Cleanup(func() { _ = os.Unsetenv(k) })
		}
	}
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)
	hostLeaks := []string{
		"GOCACHE",
		"UV_CACHE_DIR",
		"PIP_CACHE_DIR",
		"npm_config_cache",
		"NPM_CONFIG_USERCONFIG",
		"pnpm_config_store_dir",
		"YARN_CACHE_FOLDER",
		"CARGO_HOME",
		"GRADLE_USER_HOME",
		"BUN_INSTALL_CACHE_DIR",
		"NUGET_PACKAGES",
		"XDG_CACHE_HOME",
	}
	for _, key := range hostLeaks {
		t.Setenv(key, filepath.Join(`C:\host-leaked`, key))
	}
	p, err := PrepareEnvironment()
	if err != nil {
		t.Fatalf("PrepareEnvironment failed: %v", err)
	}
	for _, key := range hostLeaks {
		got := os.Getenv(key)
		if !withinPath(p.DataDir, got) {
			t.Fatalf("expected %s=%q to be isolated inside sandbox %q", key, got, p.DataDir)
		}
	}
	if got := os.Getenv("GOTOOLCHAIN"); got != "local" {
		t.Fatalf("expected GOTOOLCHAIN=local in sandbox, got %q", got)
	}
}

func TestPrepareEnvironmentUnsetsGitOverridesAndIsolatesGenerateGitFixtures(t *testing.T) {
	restoreEnvKeys := []string{
		"USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP",
		"XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
		"GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME",
		"GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
		"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE",
		"GIT_SUPER_PREFIX", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES",
		"GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_ASKPASS", "SSH_ASKPASS",
		"GIT_SSH", "GIT_SSH_COMMAND", "GCM_INTERACTIVE",
		"GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS",
		"GOCACHE", "GOMODCACHE", "GOPATH", "GOTMPDIR", "GOENV", "GOTOOLCHAIN",
		"UV_CACHE_DIR", "UV_TOOL_DIR", "UV_TOOL_BIN_DIR", "UV_PYTHON_INSTALL_DIR", "UV_PYTHON_BIN_DIR",
		"PIP_CACHE_DIR", "npm_config_cache", "NPM_CONFIG_CACHE", "npm_config_prefix", "NPM_CONFIG_USERCONFIG",
		"pnpm_config_store_dir", "PNPM_HOME", "YARN_CACHE_FOLDER",
		"BUN_INSTALL", "BUN_INSTALL_CACHE_DIR", "CARGO_HOME", "RUSTUP_HOME",
		"GRADLE_USER_HOME", "NUGET_PACKAGES", "NUGET_HTTP_CACHE_PATH",
		"CONDA_PKGS_DIRS", "CONDA_ENVS_PATH", "CONDARC", "SCOOP_CACHE",
		"BERTH_DATA_DIR",
	}
	for _, k := range restoreEnvKeys {
		k := k
		if orig, ok := os.LookupEnv(k); ok {
			t.Setenv(k, orig)
		} else {
			t.Cleanup(func() { _ = os.Unsetenv(k) })
		}
	}

	hostRepo := filepath.Join(t.TempDir(), "host-repo")
	if err := os.MkdirAll(hostRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	runRawGit := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = safety.CleanGitEnv()
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v (%s)", args, err, string(out))
		}
		return strings.TrimSpace(string(out))
	}
	runRawGit(hostRepo, "init", "-b", "host-main")
	runRawGit(hostRepo, "config", "user.name", "Host User")
	runRawGit(hostRepo, "config", "user.email", "host@example.invalid")
	if err := os.WriteFile(filepath.Join(hostRepo, "host.txt"), []byte("host-intact\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runRawGit(hostRepo, "add", ".")
	runRawGit(hostRepo, "commit", "-m", "host initial")
	hostHeadBefore := runRawGit(hostRepo, "rev-parse", "HEAD")

	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)

	unsetKeys := []string{
		"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE",
		"GIT_SUPER_PREFIX", "GIT_PREFIX", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
		"GIT_ASKPASS", "SSH_ASKPASS", "GIT_SSH", "GIT_SSH_COMMAND", "GCM_INTERACTIVE",
	}
	t.Setenv("GIT_DIR", filepath.Join(hostRepo, ".git"))
	t.Setenv("GIT_WORK_TREE", hostRepo)
	t.Setenv("GIT_INDEX_FILE", filepath.Join(hostRepo, ".git", "index"))
	t.Setenv("GIT_OBJECT_DIRECTORY", filepath.Join(hostRepo, ".git", "objects"))
	t.Setenv("GIT_ALTERNATE_OBJECT_DIRECTORIES", filepath.Join(hostRepo, ".git", "objects"))
	t.Setenv("GIT_COMMON_DIR", filepath.Join(hostRepo, ".git"))
	t.Setenv("GIT_NAMESPACE", "host-ns")
	t.Setenv("GIT_SUPER_PREFIX", "sub/")
	t.Setenv("GIT_PREFIX", "sub/")
	t.Setenv("GIT_CEILING_DIRECTORIES", filepath.Dir(hostRepo))
	t.Setenv("GIT_DISCOVERY_ACROSS_FILESYSTEM", "1")
	t.Setenv("GIT_ASKPASS", "echo")
	t.Setenv("SSH_ASKPASS", "echo")
	t.Setenv("GIT_SSH", "false")
	t.Setenv("GIT_SSH_COMMAND", "false")
	t.Setenv("GCM_INTERACTIVE", "never")

	p, err := PrepareEnvironment()
	if err != nil {
		t.Fatalf("PrepareEnvironment failed: %v", err)
	}
	for _, k := range unsetKeys {
		if val, ok := os.LookupEnv(k); ok {
			t.Fatalf("expected PrepareEnvironment to unset %s, still set to %q", k, val)
		}
	}
	if got := os.Getenv("GIT_CEILING_DIRECTORIES"); !samePath(got, p.DataDir) {
		t.Fatalf("expected GIT_CEILING_DIRECTORIES=%q, got %q", p.DataDir, got)
	}

	// Even if GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE are re-injected directly before generateGitFixtures,
	// gitOutput uses safety.CleanGitEnv() and must never touch the host repo.
	t.Setenv("GIT_DIR", filepath.Join(hostRepo, ".git"))
	t.Setenv("GIT_WORK_TREE", hostRepo)
	t.Setenv("GIT_INDEX_FILE", filepath.Join(hostRepo, ".git", "index"))
	if err := generateGitFixtures(p); err != nil {
		t.Fatalf("generateGitFixtures failed: %v", err)
	}

	hostHeadAfter := runRawGit(hostRepo, "rev-parse", "HEAD")
	if hostHeadAfter != hostHeadBefore {
		t.Fatalf("host repo HEAD modified by generateGitFixtures: %s -> %s", hostHeadBefore, hostHeadAfter)
	}
	if status := runRawGit(hostRepo, "status", "--porcelain=v1"); status != "" {
		t.Fatalf("host repo working tree/index touched by generateGitFixtures: %q", status)
	}
	if _, err := os.Stat(filepath.Join(p.ProjectsRoot, "clean-app", "README.md")); err != nil {
		t.Fatalf("expected sandbox clean-app fixture created, err=%v", err)
	}
}
