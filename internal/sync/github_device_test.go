package sync

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"sync/atomic"
	"testing"
	"time"
)

const helperMarker = "-test.run=TestDeviceFlowHelperProcess"

// TestDeviceFlowHelperProcess 充当假的 gh 进程，按参数里的模式输出验证码并退出。
func TestDeviceFlowHelperProcess(t *testing.T) {
	mode := ""
	for i, a := range os.Args {
		if a == "--" && i+1 < len(os.Args) {
			mode = os.Args[i+1]
		}
	}
	if mode == "" {
		return
	}
	switch mode {
	case "code_then_ok":
		println("! First copy your one-time code: ABCD-1234")
		time.Sleep(300 * time.Millisecond)
		os.Exit(0)
	case "code_wait":
		println("! First copy your one-time code: ABCD-1234")
		time.Sleep(30 * time.Second)
		os.Exit(0)
	case "fail":
		println("! First copy your one-time code: ABCD-1234")
		time.Sleep(200 * time.Millisecond)
		os.Exit(1)
	case "nocode":
		println("nothing useful here")
		time.Sleep(100 * time.Millisecond)
		os.Exit(1)
	}
	os.Exit(0)
}

type deviceHarness struct {
	m       *Manager
	events  chan GitHubDeviceAuth
	copied  atomic.Int32
	opened  atomic.Int32
	copyArg atomic.Value
}

func newDeviceHarness(t *testing.T, mode string) *deviceHarness {
	t.Helper()
	h := &deviceHarness{m: &Manager{}, events: make(chan GitHubDeviceAuth, 16)}
	stubGH(t, nil, func(...string) ([]byte, error) { return nil, errors.New("stub") })
	h.m.SetOnAuthChange(func(a GitHubDeviceAuth) {
		select {
		case h.events <- a:
		default:
		}
	})

	oldCmd, oldCopy, oldOpen, oldTTL := ghDeviceCommand, copyToClipboard, openVerificationURL, deviceFlowTTL
	ghDeviceCommand = func(ctx context.Context, _ string, _ ...string) *exec.Cmd {
		return exec.CommandContext(ctx, os.Args[0], helperMarker, "--", mode)
	}
	copyToClipboard = func(s string) error {
		h.copied.Add(1)
		h.copyArg.Store(s)
		return nil
	}
	openVerificationURL = func(string) { h.opened.Add(1) }
	t.Cleanup(func() {
		ghDeviceCommand, copyToClipboard, openVerificationURL, deviceFlowTTL = oldCmd, oldCopy, oldOpen, oldTTL
		h.m.CancelGitHubDeviceFlow()
	})
	return h
}

func (h *deviceHarness) waitEvent(t *testing.T, match func(GitHubDeviceAuth) bool) GitHubDeviceAuth {
	t.Helper()
	timeout := time.After(8 * time.Second)
	for {
		select {
		case a := <-h.events:
			if match(a) {
				return a
			}
		case <-timeout:
			t.Fatal("等待 auth:changed 推送超时")
		}
	}
}

func statusIs(want string) func(GitHubDeviceAuth) bool {
	return func(a GitHubDeviceAuth) bool { return a.DeviceFlow != nil && a.DeviceFlow.Status == want }
}

func TestDeviceFlowPushesCodeImmediatelyAndCancels(t *testing.T) {
	h := newDeviceHarness(t, "code_wait")
	sess, err := h.m.runGHDeviceFlow(context.Background(), DeviceFlowDeleteScope, "auth", "refresh")
	if err != nil {
		t.Fatalf("不应出错: %v", err)
	}
	if sess.UserCode != "ABCD-1234" || sess.Status != "waiting" || !sess.Active {
		t.Fatalf("会话不符: %+v", sess)
	}
	if sess.Purpose != DeviceFlowDeleteScope || sess.ExpiresAt == "" {
		t.Fatalf("缺少 purpose 或 expires_at: %+v", sess)
	}
	if h.copied.Load() != 1 || h.copyArg.Load() != "ABCD-1234" {
		t.Fatalf("应先复制验证码一次，实际 %d", h.copied.Load())
	}
	if h.opened.Load() != 1 {
		t.Fatalf("应打开浏览器一次，实际 %d", h.opened.Load())
	}
	pushed := h.waitEvent(t, func(a GitHubDeviceAuth) bool { return a.DeviceFlow != nil && a.DeviceFlow.UserCode == "ABCD-1234" })
	if pushed.DeviceFlow.Status != "waiting" {
		t.Fatalf("拿到验证码时的推送应为 waiting: %+v", pushed.DeviceFlow)
	}

	h.m.CancelGitHubDeviceFlow()
	h.waitEvent(t, statusIs("cancelled"))
}

func TestDeviceFlowSuccess(t *testing.T) {
	h := newDeviceHarness(t, "code_then_ok")
	if _, err := h.m.runGHDeviceFlow(context.Background(), DeviceFlowLogin, "auth", "login"); err != nil {
		t.Fatalf("不应出错: %v", err)
	}
	final := h.waitEvent(t, statusIs("authorized"))
	if final.DeviceFlow.Active {
		t.Fatalf("成功后不应仍为 active: %+v", final.DeviceFlow)
	}
}

func TestDeviceFlowFailureWritesError(t *testing.T) {
	h := newDeviceHarness(t, "fail")
	if _, err := h.m.runGHDeviceFlow(context.Background(), DeviceFlowLogin, "auth", "login"); err != nil {
		t.Fatalf("拿到验证码后不应返回错误: %v", err)
	}
	final := h.waitEvent(t, statusIs("failed"))
	if final.DeviceFlow.Error == "" {
		t.Fatal("失败应写入中文 error")
	}
}

func TestDeviceFlowExpires(t *testing.T) {
	h := newDeviceHarness(t, "code_wait")
	deviceFlowTTL = 600 * time.Millisecond
	if _, err := h.m.runGHDeviceFlow(context.Background(), DeviceFlowLogin, "auth", "login"); err != nil {
		t.Fatalf("不应出错: %v", err)
	}
	final := h.waitEvent(t, statusIs("expired"))
	if final.DeviceFlow.Error == "" {
		t.Fatal("过期应写入 error")
	}
}

func TestDeviceFlowWithoutCodeDoesNotOpenBrowser(t *testing.T) {
	h := newDeviceHarness(t, "nocode")
	sess, err := h.m.runGHDeviceFlow(context.Background(), DeviceFlowLogin, "auth", "login")
	if err == nil {
		t.Fatal("拿不到验证码应返回错误")
	}
	if sess.Status != "failed" || sess.Error == "" {
		t.Fatalf("应写入 failed 与 error: %+v", sess)
	}
	if h.opened.Load() != 0 || h.copied.Load() != 0 {
		t.Fatalf("不应复制或打开浏览器: copied=%d opened=%d", h.copied.Load(), h.opened.Load())
	}
}

func TestDeviceFlowRejectsUnknownPurpose(t *testing.T) {
	if _, _, ok := deviceFlowArgs("bogus"); ok {
		t.Fatal("未知用途应被拒绝")
	}
	if args, _, ok := deviceFlowArgs(DeviceFlowDeleteScope); !ok || args[len(args)-1] != "delete_repo" {
		t.Fatalf("delete_scope 参数不符: %v", args)
	}
}
