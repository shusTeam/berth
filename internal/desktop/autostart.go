package desktop

import (
	"context"
	"encoding/json"
	"os"
	"strings"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

func (s *Service) GetAutostart() bool {
	if os.Getenv("BERTH_DATA_DIR") != "" {
		return false
	}
	exe, err := os.Executable()
	if err != nil {
		return false
	}
	enabled, _ := readAutostart(exe)
	return enabled
}

type autostartBackup struct {
	Exe     string
	Enabled bool
}

func init() {
	safety.RegisterReplayer("desktop_autostart", func(_ context.Context, data json.RawMessage) error {
		var backup autostartBackup
		if err := json.Unmarshal(data, &backup); err != nil {
			return err
		}
		exe, err := os.Executable()
		if err != nil || !strings.EqualFold(backup.Exe, exe) {
			return safety.NewInvalidError("启动文件路径有变化")
		}
		return writeAutostart(exe, backup.Enabled)
	})
}

func (s *Service) SaveAutostart(enabled, confirmed bool) (err error) {
	tok := safety.ConfirmToken{Confirmed: confirmed}
	if cErr := safety.RequireConfirmed(tok, "修改 Berth 开机自启"); cErr != nil {
		return cErr
	}
	if os.Getenv("BERTH_DATA_DIR") != "" {
		return safety.NewBlockedError("isolated_data", "隔离实例不能改动开机自启")
	}
	exe, eErr := os.Executable()
	if eErr != nil {
		return eErr
	}
	before, rErr := readAutostart(exe)
	if rErr != nil || before == enabled {
		return rErr
	}
	ctx, span := s.startFlow(context.Background(), "修改桌面开机自启")
	defer func() { telemetry.EndSpan(span, err) }()
	if enabled {
		if _, aErr := safety.ApproveCommand(s.engine.DataDir, "desktop-autostart", "berth", "daemon", exe+" --tray", "", tok); aErr != nil {
			err = aErr
			return err
		}
	}
	_, err = safety.RunJournaled(ctx, s.engine.DataDir, "修改桌面开机自启", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind: "desktop_autostart", Target: exe, Summary: "更新当前用户登录启动项", Payload: autostartBackup{exe, before},
		Apply:    func(context.Context) error { return writeAutostart(exe, enabled) },
		Rollback: func(context.Context) error { return writeAutostart(exe, before) },
	}})
	return err
}
