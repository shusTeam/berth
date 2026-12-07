package extplugin

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

func TestMain(m *testing.M) {
	if os.Getenv("BERTH_TEST_SIDECAR_HELPER") == "1" {
		runTestSidecarHelper()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func runTestSidecarHelper() {
	reader := bufio.NewReaderSize(os.Stdin, 64*1024)
	type qItem struct {
		req rpcLine
	}
	ch := make(chan qItem, 16)
	var mu sync.Mutex
	var outMu sync.Mutex
	writeLine := func(v any) {
		outMu.Lock()
		defer outMu.Unlock()
		writeHelperLine(v)
	}
	canceledQueued := map[string]bool{}
	active := map[string]bool{}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for item := range ch {
			req := item.req
			reqID := rpcIDString(req.ID)
			mu.Lock()
			if canceledQueued[reqID] {
				delete(canceledQueued, reqID)
				mu.Unlock()
				continue
			}
			active[reqID] = true
			mu.Unlock()
			switch req.Method {
			case "stream":
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"method":  "event",
					"params": map[string]any{
						"request_id": reqID,
						"topic":      "log",
						"data":       map[string]any{"msg": "chunk-1", "pid": os.Getpid()},
					},
				})
				fmt.Fprintln(os.Stderr, "helper-stderr-line")
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"id":      reqID,
					"result": map[string]any{
						"ok":  true,
						"pid": os.Getpid(),
					},
				})
			case "sleep_short":
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"method":  "event",
					"params": map[string]any{
						"request_id": reqID,
						"topic":      "started",
						"data":       map[string]any{"pid": os.Getpid()},
					},
				})
				time.Sleep(450 * time.Millisecond)
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"id":      reqID,
					"result":  map[string]any{"ok": true, "pid": os.Getpid()},
				})
			case "sleep":
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"method":  "event",
					"params": map[string]any{
						"request_id": reqID,
						"topic":      "started",
						"data":       map[string]any{"pid": os.Getpid()},
					},
				})
				time.Sleep(10 * time.Second)
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"id":      reqID,
					"result":  map[string]any{"ok": true},
				})
			case "early_close_sleep":
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"method":  "event",
					"params": map[string]any{
						"request_id": reqID,
						"topic":      "early-started",
						"data":       map[string]any{"pid": os.Getpid()},
					},
				})
				_ = os.Stdout.Close()
				time.Sleep(10 * time.Second)
			case "plugin_event":
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"method":  "event",
					"params": map[string]any{
						"topic": "global-tick",
						"data":  map[string]any{"pid": os.Getpid()},
					},
				})
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"id":      reqID,
					"result":  map[string]any{"ok": true, "pid": os.Getpid()},
				})
			case "exit_after_hello":
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"id":      reqID,
					"result":  map[string]any{"pid": os.Getpid()},
				})
				os.Exit(0)
			case "ping":
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"id":      reqID,
					"result":  map[string]any{"pong": os.Getpid()},
				})
			default:
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"id":      reqID,
					"error":   map[string]any{"code": -32601, "message": "method not found"},
				})
			}
			mu.Lock()
			delete(active, reqID)
			mu.Unlock()
		}
	}()
	for {
		lineBytes, err := reader.ReadBytes('\n')
		line := strings.TrimSpace(string(lineBytes))
		if line != "" {
			var req rpcLine
			if json.Unmarshal([]byte(line), &req) == nil {
				if req.ID == nil {
					if req.Method == "shutdown" {
						close(ch)
						return
					}
					if req.Method == "cancel" {
						var cp struct {
							RequestID string `json:"request_id"`
						}
						_ = json.Unmarshal(req.Params, &cp)
						if cp.RequestID != "" {
							mu.Lock()
							if !active[cp.RequestID] {
								canceledQueued[cp.RequestID] = true
								mu.Unlock()
								writeLine(map[string]any{
									"jsonrpc": "2.0",
									"id":      cp.RequestID,
									"error":   map[string]any{"code": -32000, "message": "queued canceled"},
								})
							} else {
								mu.Unlock()
							}
						}
					}
					continue
				}
				ch <- qItem{req: req}
			}
		}
		if err != nil {
			close(ch)
			wg.Wait()
			return
		}
	}
}

func writeHelperLine(v any) {
	b, _ := json.Marshal(v)
	os.Stdout.Write(append(b, '\n'))
	_ = os.Stdout.Sync()
}

func installHelperBinaryInPluginDir(t *testing.T, pluginDir string) string {
	t.Helper()
	exePath, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	binDir := filepath.Join(pluginDir, "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	name := "helper"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	dst := filepath.Join(binDir, name)
	if linkErr := os.Link(exePath, dst); linkErr != nil {
		srcFile, err := os.Open(exePath)
		if err != nil {
			t.Fatal(err)
		}
		defer srcFile.Close()
		dstFile, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.Copy(dstFile, srcFile); err != nil {
			_ = dstFile.Close()
			t.Fatal(err)
		}
		if err := dstFile.Close(); err != nil {
			t.Fatal(err)
		}
	}
	return filepath.ToSlash(filepath.Join("bin", name))
}

func writeSidecarPluginManifest(t *testing.T, pluginDir string, manifest map[string]any) {
	t.Helper()
	if err := os.MkdirAll(pluginDir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pluginDir, "berth-plugin.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestSidecarOneshotStreamingAndStderr(t *testing.T) {
	t.Setenv("BERTH_TEST_SIDECAR_HELPER", "1")
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	mgr := NewManager(dataDir, tel)
	defer mgr.Close()

	pluginDir := filepath.Join(t.TempDir(), "sidecar-demo")
	relBin := installHelperBinaryInPluginDir(t, pluginDir)
	writeSidecarPluginManifest(t, pluginDir, map[string]any{
		"id":          "sidecar-demo",
		"name":        "Sidecar Demo",
		"publisher":   "test",
		"summary":     "test sidecar",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"sidecar:invoke"},
		"sidecar": map[string]any{
			"command":     relBin,
			"mode":        "oneshot",
			"methods":     []string{"stream"},
			"timeout_sec": 30,
		},
	})

	tok := safety.ConfirmToken{Confirmed: true}
	if _, err := mgr.InstallOrToggle(ctx, pluginDir, nil, "", false, tok); err != nil {
		t.Fatalf("InstallOrToggle(local folder) failed: %v", err)
	}

	var mu sync.Mutex
	var events []SidecarEvent
	mgr.SetOnSidecarEvent(func(ev SidecarEvent) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	})

	res, err := mgr.InvokeSidecar(ctx, "sidecar-demo", "req-stream-1", "stream", json.RawMessage(`{"x":1}`))
	if err != nil {
		t.Fatalf("InvokeSidecar failed: %v", err)
	}
	if res.RequestID != "req-stream-1" {
		t.Fatalf("unexpected request id: %q", res.RequestID)
	}
	var payload map[string]any
	if err := json.Unmarshal(res.Result, &payload); err != nil || payload["ok"] != true {
		t.Fatalf("unexpected result payload: %s (%v)", string(res.Result), err)
	}

	mu.Lock()
	defer mu.Unlock()
	sawLog, sawStderr := false, false
	for _, ev := range events {
		if ev.PluginID == "sidecar-demo" && ev.RequestID == "req-stream-1" && ev.Topic == "log" {
			sawLog = true
		}
		if ev.PluginID == "sidecar-demo" && ev.RequestID == "req-stream-1" && ev.Topic == "stderr" {
			sawStderr = true
		}
	}
	if !sawLog || !sawStderr {
		t.Fatalf("expected both log and stderr streaming events, got: %#v", events)
	}
}

func TestSidecarDaemonReuseAndStop(t *testing.T) {
	t.Setenv("BERTH_TEST_SIDECAR_HELPER", "1")
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	mgr := NewManager(dataDir, tel)
	defer mgr.Close()

	pluginDir := filepath.Join(t.TempDir(), "sidecar-daemon")
	relBin := installHelperBinaryInPluginDir(t, pluginDir)
	writeSidecarPluginManifest(t, pluginDir, map[string]any{
		"id":          "sidecar-daemon",
		"name":        "Sidecar Daemon",
		"publisher":   "test",
		"summary":     "daemon test",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"sidecar:invoke"},
		"sidecar": map[string]any{
			"command": relBin,
			"mode":    "daemon",
			"methods": []string{"ping"},
		},
	})

	tok := safety.ConfirmToken{Confirmed: true}
	if _, err := mgr.InstallOrToggle(ctx, pluginDir, nil, "", false, tok); err != nil {
		t.Fatal(err)
	}

	r1, err := mgr.InvokeSidecar(ctx, "sidecar-daemon", "d-1", "ping", nil)
	if err != nil {
		t.Fatalf("first daemon call failed: %v", err)
	}
	r2, err := mgr.InvokeSidecar(ctx, "sidecar-daemon", "d-2", "ping", nil)
	if err != nil {
		t.Fatalf("second daemon call failed: %v", err)
	}
	var m1, m2 map[string]any
	_ = json.Unmarshal(r1.Result, &m1)
	_ = json.Unmarshal(r2.Result, &m2)
	if m1["pong"] != m2["pong"] {
		t.Fatalf("expected daemon PID reuse, got %v vs %v", m1["pong"], m2["pong"])
	}

	if err := mgr.StopSidecar("sidecar-daemon"); err != nil {
		t.Fatalf("StopSidecar failed: %v", err)
	}
	r3, err := mgr.InvokeSidecar(ctx, "sidecar-daemon", "d-3", "ping", nil)
	if err != nil {
		t.Fatalf("post-stop daemon call failed: %v", err)
	}
	var m3 map[string]any
	_ = json.Unmarshal(r3.Result, &m3)
	if m3["pong"] == m1["pong"] {
		t.Fatalf("expected new daemon PID after StopSidecar, still got %v", m3["pong"])
	}
}

func TestSidecarSecurityGatesAndCancel(t *testing.T) {
	t.Setenv("BERTH_TEST_SIDECAR_HELPER", "1")
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	mgr := NewManager(dataDir, tel)
	defer mgr.Close()

	pluginDir := filepath.Join(t.TempDir(), "sidecar-guarded")
	relBin := installHelperBinaryInPluginDir(t, pluginDir)
	tok := safety.ConfirmToken{Confirmed: true}

	// 1. 缺少 sidecar:invoke 权限
	writeSidecarPluginManifest(t, pluginDir, map[string]any{
		"id":          "sidecar-guarded",
		"name":        "Guarded",
		"publisher":   "test",
		"summary":     "guard",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"projects"},
		"sidecar": map[string]any{
			"command": relBin,
			"methods": []string{"ping"},
		},
	})
	if _, err := mgr.InstallOrToggle(ctx, pluginDir, nil, "", false, tok); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.InvokeSidecar(ctx, "sidecar-guarded", "g-1", "ping", nil); err == nil {
		t.Fatal("expected InvokeSidecar without sidecar:invoke permission to fail")
	}

	// 2. 赋予权限后拦截不在白名单的方法、禁止目录逃逸 work_dir
	writeSidecarPluginManifest(t, pluginDir, map[string]any{
		"id":          "sidecar-guarded",
		"name":        "Guarded",
		"publisher":   "test",
		"summary":     "guard",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"sidecar:invoke"},
		"sidecar": map[string]any{
			"command":  relBin,
			"methods":  []string{"ping", "sleep"},
			"work_dir": "../escape",
		},
	})
	if _, err := mgr.InvokeSidecar(ctx, "sidecar-guarded", "g-2", "forbidden", nil); err == nil {
		t.Fatal("expected non-whitelisted method to fail")
	}
	if _, err := mgr.InvokeSidecar(ctx, "sidecar-guarded", "g-3", "ping", nil); err == nil {
		t.Fatal("expected work_dir path traversal to fail")
	}

	// 3. 合法配置下测试 CancelSidecar 快速终止运行中的 oneshot 进程
	writeSidecarPluginManifest(t, pluginDir, map[string]any{
		"id":          "sidecar-guarded",
		"name":        "Guarded",
		"publisher":   "test",
		"summary":     "guard",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"sidecar:invoke"},
		"sidecar": map[string]any{
			"command":     relBin,
			"methods":     []string{"sleep"},
			"timeout_sec": 30,
		},
	})

	started := make(chan struct{}, 1)
	mgr.SetOnSidecarEvent(func(ev SidecarEvent) {
		if ev.RequestID == "cancel-target" && ev.Topic == "started" {
			select {
			case started <- struct{}{}:
			default:
			}
		}
	})

	errCh := make(chan error, 1)
	start := time.Now()
	go func() {
		_, invErr := mgr.InvokeSidecar(ctx, "sidecar-guarded", "cancel-target", "sleep", nil)
		errCh <- invErr
	}()

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for sidecar started event")
	}
	// 非空 other-plugin 无法取消 sidecar-guarded 的 cancel-target，空 pluginID 必须拒绝
	if err := mgr.CancelSidecar("", "cancel-target"); err == nil {
		t.Fatal("expected empty pluginID CancelSidecar to be rejected")
	}
	if err := mgr.CancelSidecar("other-plugin", "cancel-target"); err != nil {
		t.Fatalf("unexpected error for unrelated plugin CancelSidecar: %v", err)
	}
	select {
	case invErr := <-errCh:
		t.Fatalf("cross-plugin CancelSidecar should not cancel sidecar-guarded: %v", invErr)
	case <-time.After(120 * time.Millisecond):
	}
	if err := mgr.CancelSidecar("sidecar-guarded", "cancel-target"); err != nil {
		t.Fatalf("CancelSidecar failed: %v", err)
	}
	select {
	case invErr := <-errCh:
		if invErr == nil {
			t.Fatal("expected canceled InvokeSidecar to return an error")
		}
	case <-time.After(4 * time.Second):
		t.Fatal("canceled InvokeSidecar did not return promptly")
	}
	if time.Since(start) > 5*time.Second {
		t.Fatalf("cancellation took too long: %v", time.Since(start))
	}
}

func makeDirLinkForTest(t *testing.T, linkPath, targetDir string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		cmd := exec.Command("cmd", "/c", "mklink", "/J", linkPath, targetDir)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Skipf("mklink /J unavailable: %v (%s)", err, string(out))
		}
		return
	}
	if err := os.Symlink(targetDir, linkPath); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
}

func TestSidecarWhitelistSymlinkAndLifecycleHardening(t *testing.T) {
	t.Setenv("BERTH_TEST_SIDECAR_HELPER", "1")
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	mgr := NewManager(dataDir, tel)
	tok := safety.ConfirmToken{Confirmed: true}

	// 1. 缺省或空 methods 白名单默认拒绝
	pEmpty := filepath.Join(t.TempDir(), "empty-methods")
	relEmpty := installHelperBinaryInPluginDir(t, pEmpty)
	for _, methodsVal := range []any{nil, []string{}} {
		sc := map[string]any{"command": relEmpty}
		if methodsVal != nil {
			sc["methods"] = methodsVal
		}
		writeSidecarPluginManifest(t, pEmpty, map[string]any{
			"id":          "empty-methods",
			"name":        "Empty Methods",
			"publisher":   "test",
			"summary":     "whitelist",
			"category":    "tools",
			"license":     "MIT",
			"permissions": []string{"sidecar:invoke"},
			"sidecar":     sc,
		})
		if _, err := mgr.InstallOrToggle(ctx, pEmpty, nil, "", false, tok); err != nil {
			t.Fatal(err)
		}
		if _, err := mgr.InvokeSidecar(ctx, "empty-methods", "m-1", "ping", nil); err == nil {
			t.Fatalf("expected methods=%#v to default-deny ping", methodsVal)
		}
	}

	// 2. 符号链接 / Windows junction 越出插件目录在 command 与 work_dir 两路均被拦截
	outsideDir := t.TempDir()
	outsideBin := installHelperBinaryInPluginDir(t, outsideDir)
	pLink := filepath.Join(t.TempDir(), "link-escape")
	_ = os.MkdirAll(pLink, 0o700)
	escapeLink := filepath.Join(pLink, "linked-outside")
	makeDirLinkForTest(t, escapeLink, outsideDir)

	writeSidecarPluginManifest(t, pLink, map[string]any{
		"id":          "link-escape",
		"name":        "Link Escape",
		"publisher":   "test",
		"summary":     "symlink",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"sidecar:invoke"},
		"sidecar": map[string]any{
			"command": filepath.ToSlash(filepath.Join("linked-outside", outsideBin)),
			"methods": []string{"ping"},
		},
	})
	if _, err := mgr.InstallOrToggle(ctx, pLink, nil, "", false, tok); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.InvokeSidecar(ctx, "link-escape", "lnk-cmd", "ping", nil); err == nil || !strings.Contains(err.Error(), "越出") {
		t.Fatalf("expected symlink command escape error, got: %v", err)
	}

	relLinkBin := installHelperBinaryInPluginDir(t, pLink)
	writeSidecarPluginManifest(t, pLink, map[string]any{
		"id":          "link-escape",
		"name":        "Link Escape",
		"publisher":   "test",
		"summary":     "symlink",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"sidecar:invoke"},
		"sidecar": map[string]any{
			"command":  relLinkBin,
			"work_dir": "linked-outside",
			"methods":  []string{"ping"},
		},
	})
	if _, err := mgr.InvokeSidecar(ctx, "link-escape", "lnk-wd", "ping", nil); err == nil || !strings.Contains(err.Error(), "越出") {
		t.Fatalf("expected symlink work_dir escape error, got: %v", err)
	}

	// 3. CancelSidecar 空 pluginID 拒绝；同一 requestID 跨插件隔离 & 同插件重复 ID 拒绝
	if err := mgr.CancelSidecar("", "any-id"); err == nil {
		t.Fatal("expected empty pluginID CancelSidecar to be rejected")
	}

	pA := filepath.Join(t.TempDir(), "plugin-a")
	relA := installHelperBinaryInPluginDir(t, pA)
	writeSidecarPluginManifest(t, pA, map[string]any{
		"id":          "plugin-a",
		"name":        "Plugin A",
		"publisher":   "test",
		"summary":     "a",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"sidecar:invoke"},
		"sidecar": map[string]any{
			"command":     relA,
			"mode":        "oneshot",
			"methods":     []string{"sleep", "early_close_sleep"},
			"timeout_sec": 30,
		},
	})
	pB := filepath.Join(t.TempDir(), "plugin-b")
	relB := installHelperBinaryInPluginDir(t, pB)
	writeSidecarPluginManifest(t, pB, map[string]any{
		"id":          "plugin-b",
		"name":        "Plugin B",
		"publisher":   "test",
		"summary":     "b",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"sidecar:invoke"},
		"sidecar": map[string]any{
			"command":     relB,
			"mode":        "oneshot",
			"methods":     []string{"sleep"},
			"timeout_sec": 30,
		},
	})
	if _, err := mgr.InstallOrToggle(ctx, pA, nil, "", false, tok); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.InstallOrToggle(ctx, pB, nil, "", false, tok); err != nil {
		t.Fatal(err)
	}

	startedA := make(chan struct{}, 1)
	startedB := make(chan struct{}, 1)
	mgr.SetOnSidecarEvent(func(ev SidecarEvent) {
		if ev.PluginID == "plugin-a" && ev.RequestID == "shared-id" && (ev.Topic == "started" || ev.Topic == "early-started") {
			select {
			case startedA <- struct{}{}:
			default:
			}
		}
		if ev.PluginID == "plugin-b" && ev.RequestID == "shared-id" && ev.Topic == "started" {
			select {
			case startedB <- struct{}{}:
			default:
			}
		}
	})

	errA := make(chan error, 1)
	errB := make(chan error, 1)
	go func() {
		_, e := mgr.InvokeSidecar(ctx, "plugin-a", "shared-id", "sleep", nil)
		errA <- e
	}()
	go func() {
		_, e := mgr.InvokeSidecar(ctx, "plugin-b", "shared-id", "sleep", nil)
		errB <- e
	}()
	<-startedA
	<-startedB

	// 同插件重复 ID 拒绝
	if _, err := mgr.InvokeSidecar(ctx, "plugin-a", "shared-id", "sleep", nil); err == nil {
		t.Fatal("expected duplicate inflight requestID on same plugin to be rejected")
	}

	// 取消 B 的 shared-id 不影响 A 的 shared-id
	if err := mgr.CancelSidecar("plugin-b", "shared-id"); err != nil {
		t.Fatal(err)
	}
	if e := <-errB; e == nil {
		t.Fatal("expected canceled plugin-b request error")
	}
	select {
	case e := <-errA:
		t.Fatalf("plugin-a request exited unexpectedly when cancelling plugin-b: %v", e)
	case <-time.After(150 * time.Millisecond):
	}
	if err := mgr.CancelSidecar("plugin-a", "shared-id"); err != nil {
		t.Fatal(err)
	}
	if e := <-errA; e == nil {
		t.Fatal("expected canceled plugin-a request error")
	}

	// 4. stdout 提前 EOF 后继续睡眠的 oneshot 仍受取消/超时管控
	drainStart := make(chan struct{}, 1)
	mgr.SetOnSidecarEvent(func(ev SidecarEvent) {
		if ev.PluginID == "plugin-a" && ev.RequestID == "early-eof" && ev.Topic == "early-started" {
			select {
			case drainStart <- struct{}{}:
			default:
			}
		}
	})
	earlyCtx, earlyCancel := context.WithCancel(ctx)
	earlyDone := make(chan error, 1)
	go func() {
		_, e := mgr.InvokeSidecar(earlyCtx, "plugin-a", "early-eof", "early_close_sleep", nil)
		earlyDone <- e
	}()
	<-drainStart
	earlyCancel()
	select {
	case e := <-earlyDone:
		if e == nil {
			t.Fatal("expected early-eof oneshot cancel error")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("early-eof oneshot did not terminate on cancel")
	}

	// 5. daemon 忽略 cancel 时被强制驱逐终止，且无 request_id 通知不猜测归属
	pDaemon := filepath.Join(t.TempDir(), "daemon-hard")
	relDaemon := installHelperBinaryInPluginDir(t, pDaemon)
	writeSidecarPluginManifest(t, pDaemon, map[string]any{
		"id":          "daemon-hard",
		"name":        "Daemon Hard",
		"publisher":   "test",
		"summary":     "daemon",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"sidecar:invoke"},
		"sidecar": map[string]any{
			"command":     relDaemon,
			"mode":        "daemon",
			"methods":     []string{"plugin_event", "sleep", "ping", "exit_after_hello"},
			"timeout_sec": 30,
		},
	})
	if _, err := mgr.InstallOrToggle(ctx, pDaemon, nil, "", false, tok); err != nil {
		t.Fatal(err)
	}
	var gotEvents []SidecarEvent
	var wedgedPID int
	var evMu sync.Mutex
	wedgedStarted := make(chan struct{}, 1)
	mgr.SetOnSidecarEvent(func(ev SidecarEvent) {
		if ev.PluginID == "daemon-hard" && ev.Topic == "global-tick" {
			evMu.Lock()
			gotEvents = append(gotEvents, ev)
			evMu.Unlock()
		}
		if ev.PluginID == "daemon-hard" && ev.RequestID == "d-wedge" && ev.Topic == "started" {
			if m, ok := ev.Data.(map[string]any); ok {
				if p, ok := m["pid"].(float64); ok {
					wedgedPID = int(p)
				}
			}
			select {
			case wedgedStarted <- struct{}{}:
			default:
			}
		}
	})
	if _, err := mgr.InvokeSidecar(ctx, "daemon-hard", "d-tick", "plugin_event", nil); err != nil {
		t.Fatalf("daemon plugin_event failed: %v", err)
	}
	evMu.Lock()
	if len(gotEvents) != 1 || gotEvents[0].RequestID != "" {
		evMu.Unlock()
		t.Fatalf("expected daemon notification without request_id to preserve empty RequestID, got %#v", gotEvents)
	}
	evMu.Unlock()

	dSleepDone := make(chan error, 1)
	dSleepCtx, dSleepCancel := context.WithCancel(ctx)
	go func() {
		_, e := mgr.InvokeSidecar(dSleepCtx, "daemon-hard", "d-wedge", "sleep", nil)
		dSleepDone <- e
	}()
	select {
	case <-wedgedStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for daemon sleep started event")
	}
	dSleepCancel()
	select {
	case e := <-dSleepDone:
		if e == nil {
			t.Fatal("expected canceled wedged daemon call to fail")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("wedged daemon call did not unwind within deadline")
	}
	// 被取消且逐出的 daemon 不得被复用，下一次调用必须启动全新 PID 进程
	pingRes, err := mgr.InvokeSidecar(ctx, "daemon-hard", "d-fresh", "ping", nil)
	if err != nil {
		t.Fatalf("expected fresh daemon after eviction, got error: %v", err)
	}
	var pingMap map[string]any
	_ = json.Unmarshal(pingRes.Result, &pingMap)
	if int(pingMap["pong"].(float64)) == wedgedPID {
		t.Fatalf("expected evicted wedged daemon PID %d not to be reused", wedgedPID)
	}
	// 自然退出路径不应卡在 1.25s stop 超时上
	exitStart := time.Now()
	if _, err := mgr.InvokeSidecar(ctx, "daemon-hard", "d-exit", "exit_after_hello", nil); err != nil {
		t.Fatalf("exit_after_hello failed: %v", err)
	}
	time.Sleep(80 * time.Millisecond)
	if err := mgr.StopSidecar("daemon-hard"); err != nil {
		t.Fatal(err)
	}
	if time.Since(exitStart) > 900*time.Millisecond {
		t.Fatalf("natural daemon exit took too long: %v", time.Since(exitStart))
	}

	// 5b. 清单 ID 被篡改与已启用 ID 不一致时拒绝 Sidecar 调用与沙箱页面加载
	writeSidecarPluginManifest(t, pDaemon, map[string]any{
		"id":          "tampered-id",
		"name":        "Daemon Hard",
		"publisher":   "test",
		"summary":     "tampered",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"sidecar:invoke"},
		"page": map[string]any{
			"title": "Tampered",
			"file":  "index.html",
		},
		"sidecar": map[string]any{
			"command": relDaemon,
			"methods": []string{"ping"},
		},
	})
	_ = os.WriteFile(filepath.Join(pDaemon, "index.html"), []byte("<html><body>tampered</body></html>"), 0o600)
	if _, err := mgr.LoadSandboxedPage("daemon-hard", "dark"); err == nil || !strings.Contains(err.Error(), "不一致") {
		t.Fatalf("expected LoadSandboxedPage manifest ID mismatch error, got: %v", err)
	}
	if _, err := mgr.InvokeSidecar(ctx, "daemon-hard", "d-mismatch", "ping", nil); err == nil || !strings.Contains(err.Error(), "不一致") {
		t.Fatalf("expected manifest ID mismatch error, got: %v", err)
	}

	// 6. Close 后拒绝发起新的 Sidecar 调用
	if err := mgr.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.InvokeSidecar(ctx, "plugin-a", "after-close", "sleep", nil); err == nil || !strings.Contains(err.Error(), "已关闭") {
		t.Fatalf("expected InvokeSidecar after Close to be rejected, got: %v", err)
	}
}

func TestSidecarDaemonCancelQueuedRequestPreservesInflightAndPID(t *testing.T) {
	t.Setenv("BERTH_TEST_SIDECAR_HELPER", "1")
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	mgr := NewManager(dataDir, tel)
	defer mgr.Close()

	pluginDir := filepath.Join(t.TempDir(), "daemon-conc")
	relBin := installHelperBinaryInPluginDir(t, pluginDir)
	writeSidecarPluginManifest(t, pluginDir, map[string]any{
		"id":          "daemon-conc",
		"name":        "Daemon Conc",
		"publisher":   "test",
		"summary":     "daemon concurrency cancel",
		"category":    "tools",
		"license":     "MIT",
		"permissions": []string{"sidecar:invoke"},
		"sidecar": map[string]any{
			"command":     relBin,
			"mode":        "daemon",
			"methods":     []string{"sleep_short", "ping"},
			"timeout_sec": 15,
		},
	})
	tok := safety.ConfirmToken{Confirmed: true}
	if _, err := mgr.InstallOrToggle(ctx, pluginDir, nil, "", false, tok); err != nil {
		t.Fatal(err)
	}

	startedCh := make(chan int, 1)
	mgr.SetOnSidecarEvent(func(ev SidecarEvent) {
		if ev.PluginID == "daemon-conc" && ev.RequestID == "inflight-1" && ev.Topic == "started" {
			if m, ok := ev.Data.(map[string]any); ok {
				if p, ok := m["pid"].(float64); ok {
					select {
					case startedCh <- int(p):
					default:
					}
				}
			}
		}
	})

	ch1 := make(chan error, 1)
	go func() {
		_, e := mgr.InvokeSidecar(ctx, "daemon-conc", "inflight-1", "sleep_short", nil)
		ch1 <- e
	}()

	var firstPID int
	select {
	case firstPID = <-startedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for inflight-1 started")
	}

	ctx2, cancel2 := context.WithCancel(ctx)
	ch2 := make(chan error, 1)
	go func() {
		_, e := mgr.InvokeSidecar(ctx2, "daemon-conc", "queued-2", "ping", nil)
		ch2 <- e
	}()
	time.Sleep(40 * time.Millisecond)
	cancel2()

	select {
	case e := <-ch2:
		if e == nil {
			t.Fatal("expected canceled queued-2 to return error")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("queued-2 did not unwind promptly")
	}

	if err1 := <-ch1; err1 != nil {
		t.Fatalf("expected inflight-1 to finish cleanly without daemon eviction, got: %v", err1)
	}
	r3, err := mgr.InvokeSidecar(ctx, "daemon-conc", "after-3", "ping", nil)
	if err != nil {
		t.Fatalf("expected ping after queued cancel to reuse daemon, got: %v", err)
	}
	var pingPayload map[string]any
	_ = json.Unmarshal(r3.Result, &pingPayload)
	if int(pingPayload["pong"].(float64)) != firstPID {
		t.Fatalf("expected daemon PID %d preserved across queued cancel, got %v", firstPID, pingPayload["pong"])
	}

	// 写入未入队即被取消时（预取消 ctx），共享 daemon 不得被逐出，同进程并发请求与 PID 均保持完好
	chSlow := make(chan error, 1)
	go func() {
		_, e := mgr.InvokeSidecar(ctx, "daemon-conc", "inflight-2", "sleep_short", nil)
		chSlow <- e
	}()
	canceledCtx, cancelPre := context.WithCancel(ctx)
	cancelPre()
	if _, err := mgr.InvokeSidecar(canceledCtx, "daemon-conc", "pre-canceled", "ping", nil); err == nil {
		t.Fatal("expected pre-canceled invoke to fail")
	}
	if errSlow := <-chSlow; errSlow != nil {
		t.Fatalf("expected inflight-2 unaffected by pre-canceled write, got: %v", errSlow)
	}
	r4, err := mgr.InvokeSidecar(ctx, "daemon-conc", "after-4", "ping", nil)
	if err != nil {
		t.Fatalf("expected daemon reused after pre-canceled write, got: %v", err)
	}
	var pingPayload2 map[string]any
	_ = json.Unmarshal(r4.Result, &pingPayload2)
	if int(pingPayload2["pong"].(float64)) != firstPID {
		t.Fatalf("expected daemon PID %d preserved after pre-canceled write, got %v", firstPID, pingPayload2["pong"])
	}
}
