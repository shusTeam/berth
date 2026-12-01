package placement

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

var miseSpec = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9_.+-]*$")

func (m *Manager) MiseInstall(ctx context.Context, spec string, tok safety.ConfirmToken) (string, error) {
	return m.miseRun(ctx, spec, false, tok)
}

func (m *Manager) MiseUse(ctx context.Context, spec string, tok safety.ConfirmToken) (string, error) {
	return m.miseRun(ctx, spec, true, tok)
}

func (m *Manager) miseRun(ctx context.Context, spec string, activate bool, tok safety.ConfirmToken) (string, error) {
	if err := safety.RequireConfirmed(tok, "安装语言运行时"); err != nil {
		return "", err
	}
	if !miseSpec.MatchString(spec) {
		return "", safety.NewInvalidError("请输入工具与版本，例如 node@22")
	}
	exe, err := exec.LookPath("mise")
	if err != nil {
		return "", safety.NewInvalidError("本机未安装 mise")
	}
	snapshot, _ := m.cfg.Snapshot()
	hot := snapshot.Workspace.HotRootDarwin
	if runtime.GOOS == "windows" {
		hot = snapshot.Workspace.HotRootWindows
	}
	hot = expandLocation(hot, m.homeDir)
	if !filepath.IsAbs(hot) || m.media.MediaOf(hot) == "hdd" {
		return "", safety.NewInvalidError("请先配置有效的固态热目录")
	}
	ctx, span := m.tel.StartFlow(ctx, "安装工具链")
	defer span.End()
	root := filepath.Join(hot, "mise")
	action, args := "安装工具链", []string{"install", spec}
	environment := append(os.Environ(), "MISE_DATA_DIR="+root)
	var backup *miseConfigBackup
	if activate {
		action, args = "切换工具版本", []string{"use", "--global", spec}
		explicit := os.Getenv("MISE_GLOBAL_CONFIG_FILE")
		configDir := os.Getenv("MISE_CONFIG_DIR")
		if configDir == "" {
			configHome := os.Getenv("XDG_CONFIG_HOME")
			if configHome == "" {
				configHome = filepath.Join(m.homeDir, ".config")
			}
			configDir = filepath.Join(configHome, "mise")
		}
		if explicit == "" {
			explicit = filepath.Join(configDir, "config.toml")
		}
		if !filepath.IsAbs(explicit) {
			return "", safety.NewInvalidError("mise 全局配置应使用绝对路径")
		}
		explicit = filepath.Clean(explicit)
		before, err := readMiseConfig(explicit)
		if err != nil {
			return "", err
		}
		backup = &before
		environment = append(environment, "MISE_GLOBAL_CONFIG_FILE="+explicit)
	}
	var output string
	var started bool
	step := safety.TxStep{Kind: "mise_install", Target: spec, Summary: action, Apply: func(c context.Context) error {
		if backup != nil {
			prior, err := readMiseConfig(backup.Path)
			if err != nil {
				return err
			}
			if prior.Exists != backup.Exists || !bytes.Equal(prior.Data, backup.Data) {
				return safety.NewBlockedError("mise_changed", "mise 全局配置已变化")
			}
		}
		deadline, cancel := context.WithTimeout(c, 5*time.Minute)
		defer cancel()
		started = true
		cmd := exec.CommandContext(deadline, exe, args...)
		cmd.Dir = m.dataDir
		cmd.Env = environment
		hidePlacementWindow(cmd)
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("mise 操作失败: %w", err)
		}
		output = strings.TrimSpace(spec)
		return nil
	}}
	if backup != nil {
		step.Kind = "mise_config"
		step.Target = backup.Path
		// Keep the configuration bytes out of the journal and its user-visible payload.
		id, err := safety.RandomHex(12)
		if err != nil {
			return "", err
		}
		path := filepath.Join(m.dataDir, "state", "mise-backups", id+".json")
		if err := safety.WriteJSONAtomic(path, backup); err != nil {
			return "", err
		}
		step.Payload = path
		step.RollbackOnApplyErr = true
		step.Rollback = func(context.Context) error {
			if !started {
				return nil
			}
			return restoreMiseConfig(*backup)
		}
	}
	_, err = safety.RunJournaled(ctx, m.dataDir, action, telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{step})
	if err == nil {
		InvalidateToolchainCache()
	}
	return output, err
}

type miseConfigBackup struct {
	Path   string
	Data   []byte
	Exists bool
	Mode   os.FileMode
}

func readMiseConfig(path string) (miseConfigBackup, error) {
	backup := miseConfigBackup{Path: path}
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return backup, nil
	}
	if err != nil {
		return backup, err
	}
	if !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return backup, safety.NewInvalidError("mise 全局配置不是可备份的普通文件")
	}
	backup.Exists, backup.Mode = true, info.Mode().Perm()
	backup.Data, err = os.ReadFile(path)
	return backup, err
}

func restoreMiseConfig(backup miseConfigBackup) error {
	if backup.Exists {
		return safety.WriteFileAtomic(backup.Path, backup.Data, backup.Mode)
	}
	if _, err := os.Lstat(backup.Path); os.IsNotExist(err) {
		return nil
	}
	return safety.MoveToTrash(backup.Path, safety.ConfirmToken{Confirmed: true})
}

func init() {
	safety.RegisterReplayer("mise_config", func(_ context.Context, raw json.RawMessage) error {
		var path string
		if err := json.Unmarshal(raw, &path); err != nil {
			return err
		}
		var before miseConfigBackup
		if err := safety.ReadJSON(path, &before); err != nil {
			return err
		}
		return restoreMiseConfig(before)
	})
}
