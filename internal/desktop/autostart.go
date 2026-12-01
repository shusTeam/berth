package desktop

import (
	"context"
	"encoding/json"
	"os"
	"strings"

	"berth/internal/safety"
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

func (s *Service) SaveAutostart(enabled, confirmed bool) error {
	tok := safety.ConfirmToken{Confirmed: confirmed}
	if err := safety.RequireConfirmed(tok, "修改 Berth 开机自启"); err != nil {
		return err
	}
	if os.Getenv("BERTH_DATA_DIR") != "" {
		return safety.NewBlockedError("isolated_data", "隔离实例不能改动开机自启")
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	before, err := readAutostart(exe)
	if err != nil || before == enabled {
		return err
	}
	ctx, span := s.engine.Telemetry.StartFlow(context.Background(), "修改桌面开机自启")
	defer span.End()
	if enabled {
		if _, err := safety.ApproveCommand(s.engine.DataDir, "desktop-autostart", "berth", "daemon", exe+" --tray", "", tok); err != nil {
			return err
		}
	}
	_, err = safety.RunJournaled(ctx, s.engine.DataDir, "修改桌面开机自启", span.SpanContext().TraceID().String(), tok, []safety.TxStep{{
		Kind: "desktop_autostart", Target: exe, Summary: "更新当前用户登录启动项", Payload: autostartBackup{exe, before},
		Apply:    func(context.Context) error { return writeAutostart(exe, enabled) },
		Rollback: func(context.Context) error { return writeAutostart(exe, before) },
	}})
	return err
}
