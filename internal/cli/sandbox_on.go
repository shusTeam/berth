//go:build berth_sandbox

package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"berth/internal/ipc"
	"berth/internal/safety"
	"berth/internal/sandbox"
)

func sandboxCLIIntercept(args []string, stdout, stderr io.Writer) (bool, int) {
	if len(args) > 0 && args[0] == "__fixture-serve" {
		return true, sandbox.FixtureServeMain(args[1:], stdout, stderr)
	}
	if len(args) > 0 && (args[0] == "__sandbox-ping" || args[0] == "__sandbox-show-window" || args[0] == "__sandbox-resize-window" || args[0] == "__sandbox-flush-telemetry") {
		return true, runSandboxIPCCommand(args[0], args[1:], stdout)
	}
	if _, err := sandbox.RequireDataDir(); err != nil {
		_, _ = fmt.Fprintln(stderr, err)
		return true, safety.ExitInvalid
	}
	// CLI 只是 RPC 客户端；先检查同目录是否已有在运行的守护进程：
	// - 若为已校验通过的沙箱守护进程：无需重写调用进程的 HOME/TEMP；
	// - 若已有非沙箱或不匹配目录的守护进程占用该目录：直接阻断并终止，绝不向其发送业务请求；
	// - 若当前无守护进程就绪：再初始化沙箱 CLI 环境。
	reachable, mismatchErr := probeSandboxDaemon()
	if mismatchErr != nil {
		_, _ = fmt.Fprintln(stderr, mismatchErr)
		return true, writeOut(stdout, safety.ExitCodeOf(mismatchErr), "", nil, mismatchErr.Error())
	}
	if !reachable {
		if err := sandbox.SetupCLI(); err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return true, safety.ExitInvalid
		}
	}
	return false, 0
}

func runSandboxIPCCommand(cmd string, rest []string, stdout io.Writer) int {
	dataDir, err := sandbox.RequireDataDir()
	if err != nil {
		return writeOut(stdout, safety.ExitInvalid, "", nil, err.Error())
	}
	client, err := ipc.NewClient(dataDir)
	if err != nil {
		return writeOut(stdout, safety.ExitCodeOf(err), "", nil, err.Error())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if cmd != "__sandbox-ping" {
		if vErr := verifyDaemonIdentity(ctx, client, dataDir); vErr != nil {
			return writeOut(stdout, safety.ExitCodeOf(vErr), "", nil, vErr.Error())
		}
	}

	method := "sandbox.flush_telemetry"
	var params any
	switch cmd {
	case "__sandbox-ping":
		method = "sandbox.ping"
	case "__sandbox-show-window":
		method = "sandbox.show_window"
		target := ""
		if len(rest) > 0 {
			target = strings.TrimSpace(rest[0])
		}
		params = map[string]string{"target": target}
	case "__sandbox-resize-window":
		method = "sandbox.resize_window"
		if len(rest) < 2 {
			return writeOut(stdout, safety.ExitInvalid, "", nil, "用法: __sandbox-resize-window <width> <height> [<x> <y>]")
		}
		w, wErr := strconv.Atoi(strings.TrimSpace(rest[0]))
		h, hErr := strconv.Atoi(strings.TrimSpace(rest[1]))
		if wErr != nil || hErr != nil || w <= 0 || h <= 0 {
			return writeOut(stdout, safety.ExitInvalid, "", nil, "窗口宽高必须为正整数")
		}
		bounds := map[string]int{"width": w, "height": h}
		if len(rest) == 3 || len(rest) > 4 {
			return writeOut(stdout, safety.ExitInvalid, "", nil, "用法: __sandbox-resize-window <width> <height> [<x> <y>]")
		}
		if len(rest) == 4 {
			x, xErr := strconv.Atoi(strings.TrimSpace(rest[2]))
			y, yErr := strconv.Atoi(strings.TrimSpace(rest[3]))
			if xErr != nil || yErr != nil {
				return writeOut(stdout, safety.ExitInvalid, "", nil, "窗口坐标必须为整数")
			}
			bounds["x"], bounds["y"] = x, y
		}
		params = bounds
	}
	rawRes, traceID, callErr := client.Call(ctx, method, params)
	var decoded any
	if len(rawRes) > 0 {
		_ = json.Unmarshal(rawRes, &decoded)
	}
	if callErr != nil {
		return writeOut(stdout, safety.ExitCodeOf(callErr), traceID, decoded, callErr.Error())
	}
	if cmd == "__sandbox-ping" {
		if err := validateSandboxPingPayload(rawRes, dataDir); err != nil {
			return writeOut(stdout, safety.ExitCodeOf(err), traceID, decoded, err.Error())
		}
	}
	return writeOut(stdout, safety.ExitOK, traceID, decoded, "")
}

func verifyDaemonIdentity(ctx context.Context, client *ipc.Client, dataDir string) error {
	if client == nil {
		return safety.NewBlockedError("not_sandbox_daemon", "缺少 IPC 客户端，无法核验沙箱守护进程身份")
	}
	pctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	rawRes, _, err := client.Call(pctx, "sandbox.ping", nil)
	if err != nil {
		return safety.NewBlockedError("not_sandbox_daemon", fmt.Sprintf("目标守护进程未通过沙箱身份校验: %v", err))
	}
	return validateSandboxPingPayload(rawRes, dataDir)
}

func probeSandboxDaemon() (bool, error) {
	dataDir, err := sandbox.RequireDataDir()
	if err != nil {
		return false, nil
	}
	client, err := ipc.NewClient(dataDir)
	if err != nil {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 350*time.Millisecond)
	defer cancel()
	if _, _, pingErr := client.Call(ctx, "ping", nil); pingErr != nil {
		if safety.ExitCodeOf(pingErr) == safety.ExitBlocked {
			return false, pingErr
		}
		return false, nil
	}
	if err := verifyDaemonIdentity(ctx, client, dataDir); err != nil {
		return false, err
	}
	return true, nil
}

func sandboxDaemonReachable() bool {
	reachable, err := probeSandboxDaemon()
	return err == nil && reachable
}

func validateSandboxPingPayload(raw json.RawMessage, expectedDataDir string) error {
	var resp struct {
		Sandbox bool   `json:"sandbox"`
		DataDir string `json:"data_dir"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &resp) != nil {
		return safety.NewBlockedError("sandbox_ping_invalid", "沙箱握手响应格式无效")
	}
	if !resp.Sandbox {
		return safety.NewBlockedError("not_sandbox_daemon", "目标守护进程不是沙箱构建")
	}
	if !sameSandboxDataDir(resp.DataDir, expectedDataDir) {
		return safety.NewBlockedError("sandbox_datadir_mismatch", fmt.Sprintf("沙箱守护进程数据目录不匹配: 期望 %s，实际 %s", expectedDataDir, resp.DataDir))
	}
	return nil
}

func sameSandboxDataDir(got, expected string) bool {
	gotTrim := strings.TrimSpace(got)
	expTrim := strings.TrimSpace(expected)
	if gotTrim == "" || expTrim == "" {
		return false
	}
	if absGot, err := filepath.Abs(gotTrim); err == nil {
		gotTrim = absGot
	}
	if absExp, err := filepath.Abs(expTrim); err == nil {
		expTrim = absExp
	}
	gotClean := filepath.Clean(gotTrim)
	expClean := filepath.Clean(expTrim)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(gotClean, expClean)
	}
	return gotClean == expClean
}
