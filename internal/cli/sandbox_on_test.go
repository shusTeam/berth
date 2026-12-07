//go:build berth_sandbox

package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"berth/internal/ipc"
	"berth/internal/safety"
)

var startupSandboxTestEnv = map[string]struct {
	val string
	ok  bool
}{}

func init() {
	for _, k := range []string{
		"USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "GOTMPDIR",
	} {
		v, ok := os.LookupEnv(k)
		startupSandboxTestEnv[k] = struct {
			val string
			ok  bool
		}{val: v, ok: ok}
	}
}

func restoreStartupTempEnv(t *testing.T) {
	t.Helper()
	for k, orig := range startupSandboxTestEnv {
		if orig.ok {
			t.Setenv(k, orig.val)
		} else {
			t.Cleanup(func() { _ = os.Unsetenv(k) })
			_ = os.Unsetenv(k)
		}
	}
}

func TestSandboxCLIMissingOrRealDataDirRejected(t *testing.T) {
	restoreStartupTempEnv(t)
	for _, k := range []string{
		"BERTH_DATA_DIR", "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP",
	} {
		k := k
		if orig, ok := os.LookupEnv(k); ok {
			t.Setenv(k, orig)
		} else {
			t.Cleanup(func() { _ = os.Unsetenv(k) })
		}
	}

	// 1. Unset BERTH_DATA_DIR must fail immediately without touching real data dir.
	t.Setenv("BERTH_DATA_DIR", "")
	if sandboxDaemonReachable() {
		t.Fatal("expected sandboxDaemonReachable to return false when BERTH_DATA_DIR is empty")
	}

	var stdout, stderr bytes.Buffer
	handled, code := sandboxCLIIntercept([]string{"status"}, &stdout, &stderr)
	if !handled || code != safety.ExitInvalid {
		t.Fatalf("expected sandboxCLIIntercept(status) rejected with ExitInvalid, got handled=%v code=%d", handled, code)
	}
	if !strings.Contains(stderr.String(), "BERTH_DATA_DIR") {
		t.Fatalf("expected BERTH_DATA_DIR error on stderr, got %q", stderr.String())
	}

	stdout.Reset()
	handled, code = sandboxCLIIntercept([]string{"__sandbox-ping"}, &stdout, &stderr)
	if !handled || code != safety.ExitInvalid {
		t.Fatalf("expected __sandbox-ping rejected with ExitInvalid when BERTH_DATA_DIR is empty, got handled=%v code=%d", handled, code)
	}
	var env Envelope
	if err := json.Unmarshal(stdout.Bytes(), &env); err != nil || env.OK || env.ExitCode != safety.ExitInvalid {
		t.Fatalf("expected JSON error envelope for __sandbox-ping, got %q err=%v", stdout.String(), err)
	}

	// 2. Pointing BERTH_DATA_DIR at %LOCALAPPDATA%\Berth must also be rejected.
	fakeLocal := t.TempDir()
	t.Setenv("LOCALAPPDATA", fakeLocal)
	t.Setenv("BERTH_DATA_DIR", filepath.Join(fakeLocal, "Berth"))
	if sandboxDaemonReachable() {
		t.Fatal("expected sandboxDaemonReachable to reject %LOCALAPPDATA%\\Berth")
	}
	stdout.Reset()
	stderr.Reset()
	handled, code = sandboxCLIIntercept([]string{"status"}, &stdout, &stderr)
	if !handled || code != safety.ExitInvalid {
		t.Fatalf("expected %%LOCALAPPDATA%%\\Berth rejected with ExitInvalid, got handled=%v code=%d", handled, code)
	}
}

func TestSandboxPingValidationAndDataDirMismatch(t *testing.T) {
	restoreStartupTempEnv(t)
	for _, k := range []string{
		"BERTH_DATA_DIR", "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP",
		"XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
		"GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME",
		"GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
		"GIT_CEILING_DIRECTORIES",
		"GOCACHE", "GOMODCACHE", "GOPATH", "GOTMPDIR", "GOENV", "GOTOOLCHAIN",
		"UV_CACHE_DIR", "UV_TOOL_DIR", "UV_TOOL_BIN_DIR", "UV_PYTHON_INSTALL_DIR", "UV_PYTHON_BIN_DIR",
		"PIP_CACHE_DIR", "npm_config_cache", "NPM_CONFIG_CACHE", "npm_config_prefix", "NPM_CONFIG_USERCONFIG",
		"pnpm_config_store_dir", "PNPM_HOME", "YARN_CACHE_FOLDER",
		"BUN_INSTALL", "BUN_INSTALL_CACHE_DIR", "CARGO_HOME", "RUSTUP_HOME",
		"GRADLE_USER_HOME", "NUGET_PACKAGES", "NUGET_HTTP_CACHE_PATH",
		"CONDA_PKGS_DIRS", "CONDA_ENVS_PATH", "CONDARC", "SCOOP_CACHE",
	} {
		k := k
		if orig, ok := os.LookupEnv(k); ok {
			t.Setenv(k, orig)
		} else {
			t.Cleanup(func() { _ = os.Unsetenv(k) })
		}
	}

	dataDir := t.TempDir()
	otherDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)

	var currentHandler func(method string) (any, error)
	srv, err := ipc.StartServer(dataDir, nil, func(_ context.Context, method string, _ json.RawMessage) (any, error) {
		return currentHandler(method)
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	// 1. Non-sandbox (release) daemon rejects sandbox.ping -> must not trust daemon.
	srv.SetSandboxModeForTest(false)
	currentHandler = func(method string) (any, error) {
		if method == "ping" {
			return map[string]any{"data_dir": dataDir}, nil
		}
		return nil, safety.NewInvalidError("未知 IPC 方法: " + method)
	}
	if sandboxDaemonReachable() {
		t.Fatal("expected sandboxDaemonReachable == false for non-sandbox daemon")
	}
	var out bytes.Buffer
	if code := runSandboxIPCCommand("__sandbox-ping", nil, &out); code != safety.ExitBlocked {
		t.Fatalf("expected __sandbox-ping on non-sandbox daemon to fail with ExitBlocked, got %d (%s)", code, out.String())
	}

	// 2. Daemon with sandbox=false must be rejected.
	srv.SetSandboxModeForTest(true)
	currentHandler = func(method string) (any, error) {
		if method == "sandbox.ping" {
			return map[string]any{"sandbox": false, "data_dir": dataDir}, nil
		}
		return nil, safety.NewInvalidError("unexpected method")
	}
	if sandboxDaemonReachable() {
		t.Fatal("expected sandboxDaemonReachable == false when sandbox=false")
	}
	out.Reset()
	if code := runSandboxIPCCommand("__sandbox-ping", nil, &out); code != safety.ExitBlocked {
		t.Fatalf("expected __sandbox-ping with sandbox=false to fail with ExitBlocked, got %d (%s)", code, out.String())
	}

	// 3. Daemon returning mismatched data_dir must be rejected.
	currentHandler = func(method string) (any, error) {
		if method == "sandbox.ping" {
			return map[string]any{"sandbox": true, "data_dir": otherDir}, nil
		}
		return nil, safety.NewInvalidError("unexpected method")
	}
	if sandboxDaemonReachable() {
		t.Fatal("expected sandboxDaemonReachable == false when data_dir mismatches")
	}
	out.Reset()
	if code := runSandboxIPCCommand("__sandbox-ping", nil, &out); code != safety.ExitBlocked {
		t.Fatalf("expected __sandbox-ping with wrong data_dir to fail with ExitBlocked, got %d (%s)", code, out.String())
	}

	// 4. Valid sandbox daemon returning cleaned/case-variant matching data_dir succeeds and skips SetupCLI().
	returnedDir := dataDir + string(os.PathSeparator) + "."
	if runtime.GOOS == "windows" {
		returnedDir = strings.ToUpper(returnedDir)
	}
	currentHandler = func(method string) (any, error) {
		if method == "ping" {
			return map[string]any{"pid": os.Getpid(), "data_dir": returnedDir}, nil
		}
		if method == "sandbox.ping" {
			return map[string]any{"sandbox": true, "data_dir": returnedDir}, nil
		}
		return nil, safety.NewInvalidError("unexpected method")
	}
	if !sandboxDaemonReachable() {
		t.Fatal("expected sandboxDaemonReachable == true for matching sandbox.ping")
	}
	out.Reset()
	if code := runSandboxIPCCommand("__sandbox-ping", nil, &out); code != safety.ExitOK {
		t.Fatalf("expected __sandbox-ping to succeed, got %d (%s)", code, out.String())
	}
	var env Envelope
	if err := json.Unmarshal(out.Bytes(), &env); err != nil || !env.OK {
		t.Fatalf("expected OK envelope from __sandbox-ping, got %q err=%v", out.String(), err)
	}

	sentinelHome := filepath.Join(t.TempDir(), "caller-home")
	t.Setenv("HOME", sentinelHome)
	var errBuf bytes.Buffer
	out.Reset()
	handled, code := sandboxCLIIntercept([]string{"status"}, &out, &errBuf)
	if handled || code != 0 {
		t.Fatalf("expected sandboxCLIIntercept(status) to pass through when sandbox daemon ready, got handled=%v code=%d stderr=%q", handled, code, errBuf.String())
	}
	if got := os.Getenv("HOME"); got != sentinelHome {
		t.Fatalf("expected SetupCLI skipped when sandbox daemon verified, HOME changed from %q to %q", sentinelHome, got)
	}
}

func TestSandboxRunWithIOAbortsBeforeBusinessRPCWhenDaemonNotSandboxOrMismatched(t *testing.T) {
	restoreStartupTempEnv(t)
	for _, k := range []string{
		"BERTH_DATA_DIR", "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP",
		"XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
		"GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME",
		"GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
		"GIT_CEILING_DIRECTORIES",
	} {
		k := k
		if orig, ok := os.LookupEnv(k); ok {
			t.Setenv(k, orig)
		} else {
			t.Cleanup(func() { _ = os.Unsetenv(k) })
		}
	}

	prodDir := t.TempDir()
	otherDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", prodDir)

	var handler func(method string) (any, error)
	var businessCalls []string
	srv, err := ipc.StartServer(prodDir, nil, func(_ context.Context, method string, _ json.RawMessage) (any, error) {
		if method != "ping" && method != "sandbox.ping" {
			businessCalls = append(businessCalls, method)
		}
		return handler(method)
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	// 场景 1：正式实例（非沙箱构建，即使恰好复用同目录 token 且仅响应 ping）占用了自定义 BERTH_DATA_DIR。
	srv.SetSandboxModeForTest(false)
	handler = func(method string) (any, error) {
		if method == "ping" {
			return map[string]any{"pid": os.Getpid(), "data_dir": prodDir}, nil
		}
		return nil, safety.NewInvalidError("未知 IPC 方法: " + method)
	}

	var stdout, stderr bytes.Buffer
	code := RunWithIO([]string{"up", "demo", "--confirmed"}, &stdout, &stderr)
	if code != safety.ExitBlocked {
		t.Fatalf("expected ExitBlocked when targeting release daemon from sandbox CLI, got %d stdout=%s stderr=%s", code, stdout.String(), stderr.String())
	}
	if len(businessCalls) != 0 {
		t.Fatalf("expected zero business RPC calls sent to release daemon, got %v", businessCalls)
	}
	if _, statErr := os.Stat(filepath.Join(prodDir, "sandbox-state")); !os.IsNotExist(statErr) {
		t.Fatalf("expected SetupCLI skipped without creating sandbox-state in release data dir, err=%v", statErr)
	}

	// 场景 1b：即便客户端跳过 sandboxCLIIntercept 直接用同一连接向切换回正式模式的实例发起业务 RPC，
	// 服务端 dispatchLine 也必须在业务 handler 之前拦截并返回 ExitBlocked。
	directClient, dcErr := ipc.NewClient(prodDir)
	if dcErr != nil {
		t.Fatalf("NewClient: %v", dcErr)
	}
	if _, _, dcCallErr := directClient.Call(context.Background(), "project.up", map[string]any{"id": "demo", "confirmed": true}); safety.ExitCodeOf(dcCallErr) != safety.ExitBlocked {
		t.Fatalf("expected direct sandbox client RPC against release server rejected with ExitBlocked at dispatchLine, got %v", dcCallErr)
	}
	if len(businessCalls) != 0 {
		t.Fatalf("expected zero business RPC calls after per-request dispatchLine rejection, got %v", businessCalls)
	}

	// 场景 2：目标虽是沙箱守护进程，但返回的 data_dir 与当前 BERTH_DATA_DIR 不一致。
	srv.SetSandboxModeForTest(true)
	handler = func(method string) (any, error) {
		switch method {
		case "ping":
			return map[string]any{"pid": os.Getpid()}, nil
		case "sandbox.ping":
			return map[string]any{"sandbox": true, "data_dir": otherDir}, nil
		default:
			return nil, safety.NewInvalidError("unexpected method")
		}
	}
	stdout.Reset()
	stderr.Reset()
	code = RunWithIO([]string{"__sandbox-show-window", "projects"}, &stdout, &stderr)
	if code != safety.ExitBlocked {
		t.Fatalf("expected ExitBlocked for __sandbox-show-window on mismatched data_dir, got %d stdout=%s", code, stdout.String())
	}
	if len(businessCalls) != 0 {
		t.Fatalf("expected zero __sandbox-show-window calls after identity mismatch, got %v", businessCalls)
	}

	// 场景 3：ensureConnectedDaemon 直接被调用时也不能绕过沙箱校验连接正式实例。
	srv.SetSandboxModeForTest(false)
	handler = func(method string) (any, error) {
		if method == "ping" {
			return map[string]any{"pid": os.Getpid()}, nil
		}
		return nil, safety.NewInvalidError("未知 IPC 方法: " + method)
	}
	if _, cErr := ensureConnectedDaemon(context.Background(), prodDir); safety.ExitCodeOf(cErr) != safety.ExitBlocked {
		t.Fatalf("expected ensureConnectedDaemon to reject release daemon with ExitBlocked, got %v", cErr)
	}
}
