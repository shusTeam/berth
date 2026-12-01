//go:build berth_sandbox

package cli

import (
	"context"
	"fmt"
	"io"
	"time"

	"berth/internal/buildinfo"
	"berth/internal/ipc"
	"berth/internal/safety"
	"berth/internal/sandbox"
)

func sandboxCLIIntercept(args []string, stdout, stderr io.Writer) (bool, int) {
	if len(args) > 0 && args[0] == "__fixture-serve" {
		return true, sandbox.FixtureServeMain(args[1:], stdout, stderr)
	}
	// CLI 只是 RPC 客户端；守护进程已就绪时无需把测试或调用进程的HOME/TEMP 重定向进沙箱。
	if !sandboxDaemonReachable() {
		if err := sandbox.SetupCLI(); err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return true, safety.ExitInvalid
		}
	}
	return false, 0
}

func sandboxDaemonReachable() bool {
	dataDir, err := buildinfo.DataDir()
	if err != nil {
		return false
	}
	client, err := ipc.NewClient(dataDir)
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	_, _, err = client.Call(ctx, "ping", nil)
	return err == nil
}
