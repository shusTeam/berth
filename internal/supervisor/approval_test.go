package supervisor

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func blockedReason(err error) string {
	var ce *safety.CodedError
	if errors.As(err, &ce) {
		return ce.Reason
	}
	return ""
}

// runnerDataDir 供会真正拉起服务的测试使用：Windows 上服务日志句柄在停止后异步释放，清理时短暂重试。
func runnerDataDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "berth-supervisor-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		deadline := time.Now().Add(10 * time.Second)
		for {
			err := os.RemoveAll(dir)
			if err == nil {
				return
			}
			if time.Now().After(deadline) {
				t.Errorf("清理测试数据目录失败: %v", err)
				return
			}
			time.Sleep(200 * time.Millisecond)
		}
	})
	return dir
}

// waitServicePid 等到服务进入运行态并返回其 PID。
func waitServicePid(t *testing.T, mgr *Manager, projectID, service string) int {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		mgr.mu.Lock()
		ar, ok := mgr.runners[projectID]
		mgr.mu.Unlock()
		if ok {
			if ps, err := ar.runner.GetProcessesState(); err == nil && ps != nil {
				for _, st := range ps.States {
					if st.Name == service && st.IsRunning && st.Pid > 0 {
						return st.Pid
					}
				}
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("服务 %s/%s 10 秒内未进入运行态", projectID, service)
	return 0
}

// waitProcessGone 核实停止返回后进程确实已退出，不留无人管理的残留。
func waitProcessGone(t *testing.T, pid int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if !processAlive(pid) {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("停止返回后进程 %d 仍在运行", pid)
}

func processAlive(pid int) bool {
	if runtime.GOOS == "windows" {
		out, err := exec.Command("tasklist", "/FI", fmt.Sprintf("PID eq %d", pid), "/NH", "/FO", "CSV").Output()
		return err == nil && strings.Contains(string(out), fmt.Sprintf("\"%d\"", pid))
	}
	p, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	return p.Signal(syscall.Signal(0)) == nil
}

// 启动命令需确认一次：确认执行动作（Confirmed）不等于批准命令（CommandApproved），重启回退路径也不能顺带批准。
func TestStartRequiresExplicitCommandApproval(t *testing.T) {
	dataDir := runnerDataDir(t)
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
	mgr, err := NewManager(dataDir, cfg, tel, nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	projDir := t.TempDir()
	sleepCmd := "Start-Sleep -Seconds 30"
	if runtime.GOOS != "windows" {
		sleepCmd = "sleep 30"
	}
	projTOML := fmt.Sprintf("schema = 1\nid = \"approve-demo\"\nname = \"Approve Demo\"\nlocal_path = %q\n\n[services.worker]\ncommand = %q\nautostart = true\nshutdown_timeout = 2\n",
		strings.ReplaceAll(projDir, `\`, `/`), sleepCmd)
	ctx := t.Context()
	if _, _, err := cfg.ImportProject(ctx, config.LayerManaged, []byte(projTOML), safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatalf("import project: %v", err)
	}

	confirmOnly := safety.ConfirmToken{Confirmed: true}
	if err := mgr.StartProject(ctx, "approve-demo", nil, confirmOnly); blockedReason(err) != "command_approval_required" {
		t.Fatalf("Confirmed 不应顺带批准启动命令，期望 command_approval_required，得到 %v", err)
	}
	if err := mgr.RestartService(ctx, "approve-demo", "worker", confirmOnly); blockedReason(err) != "command_approval_required" {
		t.Fatalf("重启回退到启动时也必须拦截未批准命令，得到 %v", err)
	}
	if ok, _, _ := safety.IsCommandApproved(dataDir, "autostart", "approve-demo", "worker", sleepCmd, strings.ReplaceAll(projDir, `\`, `/`)); ok {
		t.Fatal("未经 CommandApproved 不应写入批准记录")
	}

	if err := mgr.StartProject(ctx, "approve-demo", nil, safety.ConfirmToken{Confirmed: true, CommandApproved: true}); err != nil {
		t.Fatalf("批准后应能启动: %v", err)
	}
	// 等进程真正拉起再停：只在拉起前停止覆盖不到“运行中停止后进程残留”。
	pid := waitServicePid(t, mgr, "approve-demo", "worker")
	if err := mgr.StopProject(ctx, "approve-demo", confirmOnly); err != nil {
		t.Fatalf("stop: %v", err)
	}
	waitProcessGone(t, pid)

	// 已批准的命令记住，之后只需确认执行动作。
	if err := mgr.StartProject(ctx, "approve-demo", nil, confirmOnly); err != nil {
		t.Fatalf("已批准的命令再次启动不应拦截: %v", err)
	}
	if err := mgr.StopProject(ctx, "approve-demo", confirmOnly); err != nil {
		t.Fatalf("stop: %v", err)
	}
}
