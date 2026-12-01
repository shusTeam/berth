package sync

import (
	"bufio"
	"context"
	"errors"
	"io"
	"os/exec"
	"time"

	"berth/internal/clipboard"
	"berth/internal/safety"
)

// 设备码授权的用途：登录账号，或为删除远端仓库追加 delete_repo 权限。
const (
	DeviceFlowLogin       = "login"
	DeviceFlowDeleteScope = "delete_scope"

	deviceVerificationURI = "https://github.com/login/device"
)

// 以下变量是测试替换点。
var (
	deviceFlowTTL  = 15 * time.Minute
	deviceCodeWait = 6 * time.Second

	ghDeviceCommand = func(ctx context.Context, exe string, args ...string) *exec.Cmd {
		return exec.CommandContext(ctx, exe, args...)
	}
	copyToClipboard     = clipboard.Copy
	openVerificationURL = openExternalURL
)

func deviceFlowArgs(purpose string) (args []string, action string, ok bool) {
	switch purpose {
	case DeviceFlowLogin:
		return []string{"auth", "login", "--web", "--hostname", "github.com", "--git-protocol", "https"}, "启动 GitHub 设备码授权流程", true
	case DeviceFlowDeleteScope:
		return []string{"auth", "refresh", "--hostname", "github.com", "-s", "delete_repo"}, "追加 GitHub delete_repo 授权", true
	}
	return nil, "", false
}

// StartGitHubDeviceFlow 非阻塞启动 GitHub 设备码授权。拿到验证码后立即推送一次 auth:changed，
// 先尽力复制到剪贴板再打开浏览器；拿不到验证码时返回错误且不打开浏览器。
func (m *Manager) StartGitHubDeviceFlow(ctx context.Context, purpose string, tok safety.ConfirmToken) (DeviceFlowSession, error) {
	ctx, span := m.tel.StartFlow(ctx, "授权 GitHub 设备流")
	defer span.End()

	args, action, ok := deviceFlowArgs(purpose)
	if !ok {
		return DeviceFlowSession{}, safety.NewInvalidError("不支持的授权用途: " + purpose)
	}
	if err := safety.RequireConfirmed(tok, action); err != nil {
		return DeviceFlowSession{}, err
	}
	return m.runGHDeviceFlow(ctx, purpose, args...)
}

func (m *Manager) runGHDeviceFlow(_ context.Context, purpose string, args ...string) (DeviceFlowSession, error) {
	exe, err := ghLookPath("gh")
	if err != nil {
		return DeviceFlowSession{}, safety.NewInvalidError("本机未安装 GitHub CLI (gh)，请先在存储与环境的工具链中安装或通过系统包管理器安装")
	}

	m.flowMu.Lock()
	if m.flowCancel != nil {
		m.flowCancel()
		m.flowCancel = nil
	}
	bgCtx, cancel := context.WithTimeout(context.Background(), deviceFlowTTL)
	now := time.Now().UTC()
	sess := &DeviceFlowSession{
		Active:          true,
		Purpose:         purpose,
		VerificationURI: deviceVerificationURI,
		Status:          "waiting",
		StartedAt:       now.Format(time.RFC3339),
		ExpiresAt:       now.Add(deviceFlowTTL).Format(time.RFC3339),
	}
	m.flowCancel = cancel
	m.flowState = sess
	m.flowMu.Unlock()

	cmd := ghDeviceCommand(bgCtx, exe, args...)
	// BROWSER=echo 防止 gh 卡在交互式回车提示，浏览器由 Berth 拿到验证码后再打开。
	cmd.Env = append(safety.CleanGitEnv(), "BROWSER=echo", "GH_PROMPT_DISABLED=1")
	hideSyncWindow(cmd)
	pr, pw := io.Pipe()
	cmd.Stdout = pw
	cmd.Stderr = pw
	stdinR, stdinW := io.Pipe()
	cmd.Stdin = stdinR

	if err := cmd.Start(); err != nil {
		cancel()
		_ = pw.Close()
		_ = stdinW.Close()
		m.flowMu.Lock()
		if m.flowState == sess {
			sess.Active = false
			sess.Status = "failed"
			sess.Error = "无法启动 gh，请检查 GitHub CLI 是否可用"
		}
		m.flowMu.Unlock()
		return DeviceFlowSession{}, err
	}
	// 发送回车让 gh 立即吐出一次性验证码并进入轮询等待。
	go func() {
		_, _ = stdinW.Write([]byte("\n"))
		time.Sleep(300 * time.Millisecond)
		_ = stdinW.Close()
	}()

	codeReady := make(chan struct{}, 1)
	done := make(chan struct{})

	go func() {
		scanner := bufio.NewScanner(pr)
		for scanner.Scan() {
			matches := deviceCodeRe.FindStringSubmatch(scanner.Text())
			if len(matches) < 2 {
				continue
			}
			m.flowMu.Lock()
			first := m.flowState == sess && sess.UserCode == ""
			if first {
				sess.UserCode = matches[1]
			}
			m.flowMu.Unlock()
			if first {
				select {
				case codeReady <- struct{}{}:
				default:
				}
				go m.pushAuth()
			}
		}
	}()

	go func() {
		waitErr := cmd.Wait()
		_ = pw.Close()
		_ = pr.Close()
		ctxErr := bgCtx.Err()
		cancel()

		m.flowMu.Lock()
		if m.flowState != sess {
			m.flowMu.Unlock()
			close(done)
			return
		}
		sess.Active = false
		// 取消与拿不到验证码已由对应入口写好状态，这里只处理仍在等待的会话。
		if sess.Status == "waiting" {
			switch {
			case waitErr == nil:
				sess.Status = "authorized"
			case errors.Is(ctxErr, context.DeadlineExceeded):
				sess.Status = "expired"
				sess.Error = "验证码已过期（15 分钟内未完成授权），请重新获取验证码"
			case errors.Is(ctxErr, context.Canceled):
				sess.Status = "cancelled"
			default:
				sess.Status = "failed"
				sess.Error = "授权未完成或被拒绝，请重新获取验证码"
			}
		}
		m.flowMu.Unlock()
		close(done)
		m.pushAuth()
	}()

	select {
	case <-codeReady:
	case <-done:
	case <-time.After(deviceCodeWait):
	}

	m.flowMu.Lock()
	snap := *sess
	m.flowMu.Unlock()

	if snap.UserCode == "" {
		if snap.Status == "authorized" {
			// gh 判定无需再授权（权限已具备），没有验证码也没有失败。
			return snap, nil
		}
		m.flowMu.Lock()
		if m.flowState == sess && sess.Status == "waiting" {
			sess.Active = false
			sess.Status = "failed"
			sess.Error = "未能从 gh 获取验证码，请确认 gh 可正常使用后重试"
			cancel()
		}
		snap = *sess
		m.flowMu.Unlock()
		msg := snap.Error
		if msg == "" {
			msg = "未能从 gh 获取验证码，请确认 gh 可正常使用后重试"
		}
		return snap, safety.NewBlockedError("device_code_missing", msg)
	}

	if snap.Status == "waiting" {
		// 复制与打开浏览器都是尽力而为：先复制再打开，失败不影响界面展示验证码。
		_ = copyToClipboard(snap.UserCode)
		openVerificationURL(snap.VerificationURI)
	}
	return snap, nil
}

// CancelGitHubDeviceFlow 取消进行中的设备码授权，状态写为 cancelled 并推送一次。
func (m *Manager) CancelGitHubDeviceFlow() {
	m.flowMu.Lock()
	if m.flowCancel != nil {
		m.flowCancel()
		m.flowCancel = nil
	}
	if m.flowState != nil && m.flowState.Active {
		m.flowState.Active = false
		m.flowState.Status = "cancelled"
	}
	m.flowMu.Unlock()
	m.pushAuth()
}

// pushAuth 采集最新授权状态并推送 auth:changed。推送串行化，会话取推送时刻的最新值，避免旧快照覆盖新状态。
func (m *Manager) pushAuth() {
	m.flowMu.Lock()
	cb := m.onAuth
	m.flowMu.Unlock()
	if cb == nil {
		return
	}
	m.pushMu.Lock()
	defer m.pushMu.Unlock()
	auth := m.InspectGitHubAuth(context.Background())
	m.flowMu.Lock()
	if m.flowState != nil {
		cp := *m.flowState
		auth.DeviceFlow = &cp
	} else {
		auth.DeviceFlow = nil
	}
	m.flowMu.Unlock()
	cb(auth)
}

// RevokeDeleteScope 通过 gh auth refresh -r delete_repo 收回远端删除权限，并推送 auth:changed。
func (m *Manager) RevokeDeleteScope(ctx context.Context, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "收回 GitHub delete_repo 授权"); err != nil {
		return err
	}
	exe, err := ghLookPath("gh")
	if err != nil {
		return safety.NewInvalidError("未找到 gh 命令行工具")
	}
	_, runErr := ghRun(ctx, exe, "auth", "refresh", "--hostname", "github.com", "-r", "delete_repo")
	m.pushAuth()
	return runErr
}
