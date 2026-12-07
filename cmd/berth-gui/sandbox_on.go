//go:build berth_sandbox

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"berth/internal/core"
	"berth/internal/desktop"
	"berth/internal/ipc"
	"berth/internal/safety"
	"berth/internal/sandbox"
	"berth/internal/sandboxcore"
)

func sandboxIsEnabled() bool { return true }

func sandboxPrepareEnv() error {
	_, err := sandbox.PrepareEnvironment()
	return err
}

func sandboxSetupDaemon() error { return sandbox.SetupDaemon() }

func sandboxVerifyPeerDaemon(client *ipc.Client, dataDir string) error {
	if client == nil {
		return safety.NewBlockedError("not_sandbox_daemon", "缺少 IPC 客户端，无法核验沙箱守护进程身份")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	raw, _, err := client.Call(ctx, "sandbox.ping", nil)
	if err != nil {
		return safety.NewBlockedError("not_sandbox_daemon", fmt.Sprintf("目标数据目录 %s 上运行着非沙箱守护进程，已拒绝接管或交互: %v", dataDir, err))
	}
	var resp struct {
		Sandbox bool   `json:"sandbox"`
		DataDir string `json:"data_dir"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &resp) != nil || !resp.Sandbox {
		return safety.NewBlockedError("not_sandbox_daemon", fmt.Sprintf("目标数据目录 %s 上的守护进程不是沙箱构建，已拒绝交互", dataDir))
	}
	gotClean := filepath.Clean(strings.TrimSpace(resp.DataDir))
	if absGot, aErr := filepath.Abs(gotClean); aErr == nil {
		gotClean = absGot
	}
	expClean := filepath.Clean(strings.TrimSpace(dataDir))
	if absExp, aErr := filepath.Abs(expClean); aErr == nil {
		expClean = absExp
	}
	match := gotClean == expClean
	if runtime.GOOS == "windows" {
		match = strings.EqualFold(gotClean, expClean)
	}
	if !match {
		return safety.NewBlockedError("sandbox_datadir_mismatch", fmt.Sprintf("沙箱守护进程数据目录不匹配: 期望 %s，实际 %s", expClean, gotClean))
	}
	return nil
}

const isSandboxBuild = true

func engineOptions() (core.EngineOptions, error) { return sandboxcore.EngineOptions() }

func validateSandboxEngine(eng *core.Engine) error { return sandboxcore.ValidateEngine(eng) }

func registerSandboxHooks(eng *core.Engine, svc *desktop.Service) {
	if eng == nil || svc == nil {
		return
	}
	eng.SetSandboxWindowHook(func(target string) error {
		return svc.ShowMainWindowWithoutFocus(target)
	})
	eng.SetSandboxResizeHook(func(width, height int, pos *[2]int) error {
		return svc.ResizeMainWindowWithoutFocus(width, height, pos)
	})
}

func sandboxShutdown() { sandbox.ShutdownSSHServers() }
