package desktop

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"berth/internal/safety"
	"berth/internal/sshbroker"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/attribute"
)

func (s *Service) ListSSHHosts() ([]sshbroker.HostView, error) {
	return s.engine.SSH.List()
}

func (s *Service) SaveSSHHost(entry sshbroker.HostEntry, secret string) (hv sshbroker.HostView, err error) {
	ctx, span := s.startFlow(context.Background(), "保存远程主机", attribute.String("host.name", entry.Name))
	defer func() { telemetry.EndSpan(span, err) }()
	hv, err = s.engine.SSH.SaveHost(ctx, entry, secret, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("ssh")
	}
	return hv, err
}

func (s *Service) DeleteSSHHost(id string) (err error) {
	ctx, span := s.startFlow(context.Background(), "删除远程主机", attribute.String("host.id", id))
	defer func() { telemetry.EndSpan(span, err) }()
	err = s.engine.SSH.DeleteHost(ctx, id, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("ssh")
	}
	return err
}

func (s *Service) TestSSHHost(id string) (sshbroker.TestResult, error) {
	return s.engine.SSH.TestConnection(context.Background(), id)
}

// TrustSSHHostKey 核对指纹后信任服务器当前主机密钥；planID/planDigest 来自 TestSSHHost 返回的 host_key。
func (s *Service) TrustSSHHostKey(id, planID, planDigest string) (err error) {
	ctx, span := s.startFlow(context.Background(), "信任 SSH 主机密钥", attribute.String("host.id", id))
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.SSH.TrustHostKey(ctx, id, safety.ConfirmToken{Confirmed: true, PlanID: planID, PlanDigest: planDigest})
}

func (s *Service) ExecSSHHost(id, command string, confirmed bool) (res sshbroker.ExecResult, err error) {
	ctx, span := s.startFlow(context.Background(), "执行远程主机命令", attribute.String("host.id", id))
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.SSH.Exec(ctx, id, command, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) OpenSSHHostTerminal(id string) error {
	_, pref := s.engine.Config.OpenersOverview()
	defSSH := strings.TrimSpace(pref.Defaults["ssh"])
	if defSSH == "" || defSSH == "berth-ssh" {
		return s.OpenSSHWorkbenchWindow(id, "")
	}
	return s.engine.SSH.OpenInteractive(id)
}

func (s *Service) OpenSSHHostSystemTerminal(id string) error {
	return s.engine.SSH.OpenInteractive(id)
}

func (s *Service) PickAndImportSSHKey(hostHint string) (*sshbroker.ImportedKeyResult, error) {
	s.mu.RLock()
	app := s.app
	win := s.window
	s.mu.RUnlock()
	if app == nil {
		return nil, safety.NewInvalidError("当前未挂载桌面应用容器")
	}
	dlg := app.Dialog.OpenFile().
		CanChooseDirectories(false).
		CanChooseFiles(true).
		SetTitle("选择要托管导入的 SSH 私钥 (.pem / .key / id_*)").
		AddFilter("SSH 私钥文件 (*.pem, *.key, id_*)", "*.pem;*.key;*.cer;id_ed25519;id_rsa;id_ecdsa;*")
	if home, err := os.UserHomeDir(); err == nil {
		sshDir := filepath.Join(home, ".ssh")
		if st, sErr := os.Stat(sshDir); sErr == nil && st.IsDir() {
			dlg.SetDirectory(sshDir)
		}
	}
	if win != nil {
		dlg.AttachToWindow(win)
	}
	picked, err := dlg.PromptForSingleSelection()
	if err != nil || picked == "" {
		return nil, nil
	}
	raw, err := os.ReadFile(picked)
	if err != nil {
		return nil, fmt.Errorf("读取所选私钥文件失败: %w", err)
	}
	res, err := s.engine.SSH.ImportKey(context.Background(), filepath.Base(picked), raw, hostHint, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		return nil, err
	}
	return &res, nil
}

func (s *Service) ImportSSHKeyContent(fileName, rawContent, hostHint string) (sshbroker.ImportedKeyResult, error) {
	return s.engine.SSH.ImportKey(context.Background(), fileName, []byte(rawContent), hostHint, safety.ConfirmToken{Confirmed: true})
}
