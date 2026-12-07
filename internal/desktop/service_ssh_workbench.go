package desktop

import (
	"context"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"berth/internal/actionrun"
	"berth/internal/i18n"
	"berth/internal/safety"
	"berth/internal/sshbroker"
	"berth/internal/telemetry"
)

type LocalFileEntry struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	IsDir     bool   `json:"is_dir"`
	IsSymlink bool   `json:"is_symlink,omitempty"`
	Size      int64  `json:"size"`
	Mode      string `json:"mode"`
	ModTime   string `json:"mod_time,omitempty"`
}

type LocalDirListing struct {
	Path    string           `json:"path"`
	Parent  string           `json:"parent,omitempty"`
	Roots   []string         `json:"roots"`
	Entries []LocalFileEntry `json:"entries"`
}

type localRenameReplay struct {
	OldPath string `json:"old_path"`
	NewPath string `json:"new_path"`
}

func init() {
	safety.RegisterReplayer("local_sftp_mkdir", func(_ context.Context, raw json.RawMessage) error {
		var p struct {
			Path string `json:"path"`
		}
		if err := json.Unmarshal(raw, &p); err != nil || p.Path == "" {
			return err
		}
		err := os.Remove(p.Path)
		if os.IsNotExist(err) {
			return nil
		}
		return err
	})
	safety.RegisterReplayer("local_sftp_rename", func(_ context.Context, raw json.RawMessage) error {
		var p localRenameReplay
		if err := json.Unmarshal(raw, &p); err != nil || p.OldPath == "" || p.NewPath == "" {
			return err
		}
		if _, err := os.Lstat(p.NewPath); err == nil {
			return os.Rename(p.NewPath, p.OldPath)
		}
		return nil
	})
}

func (s *Service) resolveSSHHostWindowMeta(hostID string) (string, string, error) {
	id := strings.TrimSpace(hostID)
	if id == "" {
		return "", "", safety.NewInvalidError("请提供远程主机 ID")
	}
	label := id
	if hosts, err := s.engine.SSH.List(); err == nil {
		for _, h := range hosts {
			if strings.EqualFold(h.ID, id) || strings.EqualFold(h.Name, id) {
				id = h.ID
				label = h.Name
				break
			}
		}
	}
	return id, label, nil
}

// OpenSSHWorkbenchWindow 打开或聚焦远程主机多会话分屏终端与伴随运维侧栏独立窗口。
func (s *Service) OpenSSHWorkbenchWindow(hostID string, sideTab string) error {
	id, label, err := s.resolveSSHHostWindowMeta(hostID)
	if err != nil {
		return err
	}
	q := url.Values{}
	q.Set("view", "ssh-workbench")
	q.Set("host", id)
	q.Set("name", label)
	if t := strings.TrimSpace(sideTab); t != "" {
		q.Set("tab", t)
	}
	return s.OpenToolWindow(
		"ssh-wb-"+sanitizeToolKeyPart(id),
		"/?"+q.Encode(),
		i18n.T("win.ssh_wb", label),
		1261,
		801,
		true,
	)
}

// OpenSSHSFTPWindow 打开或聚焦本地↔远端双栏可视化 SFTP 独立窗口。
func (s *Service) OpenSSHSFTPWindow(hostID string) error {
	id, label, err := s.resolveSSHHostWindowMeta(hostID)
	if err != nil {
		return err
	}
	q := url.Values{}
	q.Set("view", "ssh-sftp")
	q.Set("host", id)
	q.Set("name", label)
	return s.OpenToolWindow(
		"ssh-sftp-"+sanitizeToolKeyPart(id),
		"/?"+q.Encode(),
		i18n.T("win.ssh_sftp", label),
		1221,
		781,
		true,
	)
}

// OpenSSHMonitorWindow 打开或聚焦多主机实时指标监控墙独立窗口。
func (s *Service) OpenSSHMonitorWindow() error {
	return s.OpenToolWindow(
		"ssh-monitor",
		"/?view=ssh-monitor",
		i18n.T("win.ssh_monitor"),
		1181,
		761,
		true,
	)
}

func (s *Service) MkdirSSHRemote(hostID, remotePath string, confirmed bool) (created string, err error) {
	ctx, span := s.startFlow(context.Background(), "创建远程 SFTP 目录")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return s.engine.SSH.MkdirRemote(ctx, hostID, remotePath, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) RenameSSHRemote(hostID, oldPath, newPath string, confirmed bool) (dst string, err error) {
	ctx, span := s.startFlow(context.Background(), "重命名远程 SFTP 路径")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return s.engine.SSH.RenameRemote(ctx, hostID, oldPath, newPath, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) RemoveSSHRemote(hostID, remotePath string, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "删除远程 SFTP 路径")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return s.engine.SSH.RemoveRemote(ctx, hostID, remotePath, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) ChmodSSHRemote(hostID, remotePath, modeOctal string, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "修改远程 SFTP 权限")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return s.engine.SSH.ChmodRemote(ctx, hostID, remotePath, modeOctal, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) UploadSSHFileDirect(hostID, localPath, remotePath string, backup, confirmed bool) (res sshbroker.RemoteTransferResult, err error) {
	ctx, span := s.startFlow(context.Background(), "SFTP 直传文件")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	return s.engine.SSH.UploadFile(ctx, hostID, localPath, remotePath, backup, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) DownloadSSHFileDirect(hostID, remotePath, localPath string, confirmed bool) (res sshbroker.RemoteTransferResult, err error) {
	ctx, span := s.startFlow(context.Background(), "SFTP 下载文件")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	return s.engine.SSH.DownloadFile(ctx, hostID, remotePath, localPath, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) PushAndRunSSHScript(hostID, localPath, remoteDest, postCommand string, confirmed bool) (run actionrun.Run, err error) {
	ctx, span := s.startFlow(context.Background(), "推送并在远程主机执行脚本")
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.PushAndRunRemoteScript(ctx, hostID, localPath, remoteDest, postCommand, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) ExecSSHStateful(hostID, command string, confirmed bool) (res sshbroker.StatefulExecResult, err error) {
	ctx, span := s.startFlow(context.Background(), "在有状态远程终端执行命令")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	return s.engine.SSH.ExecStateful(ctx, hostID, command, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) SuggestSSHHighPort(hostID string) (int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return s.engine.SSH.SuggestUnusedHighPort(ctx, hostID)
}

func (s *Service) ApplySSHHardening(opts sshbroker.SSHHardeningOptions, confirmed bool) (res sshbroker.SSHHardeningResult, err error) {
	ctx, span := s.startFlow(context.Background(), "应用 SSH 安全加固")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	res, err = s.engine.SSH.ApplySSHHardening(ctx, opts, safety.ConfirmToken{Confirmed: confirmed})
	if err == nil {
		s.engine.Sampler.Invalidate("ssh")
	}
	return res, err
}

func (s *Service) FinalizeSSHHardening(hostID string, newPort int, disablePassword bool, confirmed bool) (res sshbroker.SSHHardeningResult, err error) {
	ctx, span := s.startFlow(context.Background(), "确认切换 SSH 加固端口")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	res, err = s.engine.SSH.FinalizeSSHHardening(ctx, hostID, newPort, disablePassword, safety.ConfirmToken{Confirmed: confirmed})
	if err == nil {
		s.engine.Sampler.Invalidate("ssh")
	}
	return res, err
}

func (s *Service) RevertSSHHardening(hostID string, confirmed bool) (res sshbroker.SSHHardeningResult, err error) {
	ctx, span := s.startFlow(context.Background(), "回退 SSH 安全加固配置")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	res, err = s.engine.SSH.RevertSSHHardening(ctx, hostID, safety.ConfirmToken{Confirmed: confirmed})
	if err == nil {
		s.engine.Sampler.Invalidate("ssh")
	}
	return res, err
}

func (s *Service) SaveSSHSudoPassword(hostID, password string, confirmed bool) error {
	return s.engine.SSH.SaveSudoPassword(context.Background(), hostID, password, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) ListSSHTunnels() []sshbroker.TunnelView {
	list := s.engine.SSH.ListTunnels()
	if list == nil {
		return []sshbroker.TunnelView{}
	}
	return list
}

func (s *Service) StartSSHTunnel(spec sshbroker.TunnelSpec, confirmed bool) (sshbroker.TunnelView, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return s.engine.SSH.StartTunnel(ctx, spec, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) StopSSHTunnel(id string) error {
	return s.engine.SSH.StopTunnel(id)
}

func (s *Service) ListSSHManagedKeys() ([]sshbroker.ManagedKeyInfo, error) {
	list, err := s.engine.SSH.ListManagedKeys()
	if list == nil {
		list = []sshbroker.ManagedKeyInfo{}
	}
	return list, err
}

func (s *Service) ListSSHKnownHosts() ([]sshbroker.KnownHostEntryView, error) {
	list, err := s.engine.SSH.ListKnownHostsEntries()
	if list == nil {
		list = []sshbroker.KnownHostEntryView{}
	}
	return list, err
}

func (s *Service) RemoveSSHKnownHost(lineNumber int, fingerprint string, confirmed bool) error {
	return s.engine.SSH.RemoveKnownHostEntry(context.Background(), lineNumber, fingerprint, safety.ConfirmToken{Confirmed: confirmed})
}

func discoverLocalRoots() []string {
	var roots []string
	seen := map[string]bool{}
	addRoot := func(p string) {
		if p == "" {
			return
		}
		clean := filepath.Clean(p)
		if runtime.GOOS == "windows" && len(clean) == 2 && clean[1] == ':' {
			clean += `\`
		}
		key := clean
		if runtime.GOOS == "windows" {
			key = strings.ToLower(clean)
		}
		if seen[key] {
			return
		}
		if st, err := os.Stat(clean); err == nil && st.IsDir() {
			seen[key] = true
			roots = append(roots, clean)
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		addRoot(home)
		if runtime.GOOS != "darwin" {
			addRoot(filepath.Join(home, "Downloads"))
			addRoot(filepath.Join(home, "Desktop"))
		}
	}
	if runtime.GOOS == "windows" {
		for c := 'C'; c <= 'Z'; c++ {
			addRoot(string(c) + `:\`)
		}
	} else {
		addRoot("/")
	}
	return roots
}

func (s *Service) ListLocalDirectory(dirPath string) (LocalDirListing, error) {
	target := strings.TrimSpace(dirPath)
	if target == "" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			target = home
		} else {
			target = "."
		}
	}
	if runtime.GOOS == "windows" && len(target) == 2 && target[1] == ':' {
		target += `\`
	}
	abs, err := filepath.Abs(target)
	if err != nil {
		return LocalDirListing{}, safety.NewInvalidError("无效的本地目录路径: " + err.Error())
	}
	dirEntries, err := os.ReadDir(abs)
	if err != nil {
		return LocalDirListing{}, err
	}
	entries := make([]LocalFileEntry, 0, min(len(dirEntries), 800))
	for _, de := range dirEntries {
		if len(entries) >= 800 {
			break
		}
		name := de.Name()
		full := filepath.Join(abs, name)
		isDir := de.IsDir()
		isLink := de.Type()&os.ModeSymlink != 0
		var size int64
		modeStr := de.Type().String()
		modStr := ""
		if info, iErr := de.Info(); iErr == nil && info != nil {
			size = info.Size()
			modeStr = info.Mode().String()
			if !info.ModTime().IsZero() {
				modStr = info.ModTime().UTC().Format(time.RFC3339)
			}
		}
		if isLink {
			if st, stErr := os.Stat(full); stErr == nil && st.IsDir() {
				isDir = true
			}
		}
		entries = append(entries, LocalFileEntry{
			Name:      name,
			Path:      full,
			IsDir:     isDir,
			IsSymlink: isLink,
			Size:      size,
			Mode:      modeStr,
			ModTime:   modStr,
		})
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsDir != entries[j].IsDir {
			return entries[i].IsDir
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
	parent := filepath.Dir(abs)
	if parent == abs {
		parent = ""
	}
	return LocalDirListing{
		Path:    abs,
		Parent:  parent,
		Roots:   discoverLocalRoots(),
		Entries: entries,
	}, nil
}

func (s *Service) CreateLocalDirectory(dirPath string, confirmed bool) (string, error) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: confirmed}
	if err := safety.RequireConfirmed(tok, "创建本地目录"); err != nil {
		return "", err
	}
	abs, err := filepath.Abs(strings.TrimSpace(dirPath))
	if err != nil || strings.TrimSpace(dirPath) == "" {
		return "", safety.NewInvalidError("请提供有效的本地目录路径")
	}
	if _, statErr := os.Lstat(abs); statErr == nil {
		return "", safety.NewBlockedError("local_dir_exists", "本地目录已存在: "+abs)
	}
	_, jErr := safety.RunJournaled(ctx, s.engine.DataDir, "创建本地目录 "+filepath.Base(abs), telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "local_sftp_mkdir",
		Target:  abs,
		Summary: "新建本地目录 " + abs,
		Payload: map[string]string{"path": abs},
		Apply: func(context.Context) error {
			return os.MkdirAll(abs, 0o755)
		},
		Rollback: func(context.Context) error {
			rErr := os.Remove(abs)
			if os.IsNotExist(rErr) {
				return nil
			}
			return rErr
		},
	}})
	if jErr != nil {
		return "", jErr
	}
	return abs, nil
}

func (s *Service) RenameLocalEntry(oldPath, newPath string, confirmed bool) (string, error) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: confirmed}
	if err := safety.RequireConfirmed(tok, "重命名本地文件或目录"); err != nil {
		return "", err
	}
	srcAbs, err := filepath.Abs(strings.TrimSpace(oldPath))
	if err != nil || strings.TrimSpace(oldPath) == "" {
		return "", safety.NewInvalidError("原路径无效")
	}
	dstRaw := strings.TrimSpace(newPath)
	if dstRaw == "" {
		return "", safety.NewInvalidError("新名称不能为空")
	}
	var dstAbs string
	if filepath.IsAbs(dstRaw) {
		dstAbs = filepath.Clean(dstRaw)
	} else {
		dstAbs = filepath.Join(filepath.Dir(srcAbs), dstRaw)
	}
	if _, statErr := os.Lstat(dstAbs); statErr == nil {
		return "", safety.NewBlockedError("local_target_exists", "目标已存在，拒绝覆盖: "+dstAbs)
	}
	payload := localRenameReplay{OldPath: srcAbs, NewPath: dstAbs}
	_, jErr := safety.RunJournaled(ctx, s.engine.DataDir, "重命名本地条目 "+filepath.Base(srcAbs), telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "local_sftp_rename",
		Target:  dstAbs,
		Summary: srcAbs + " -> " + dstAbs,
		Payload: payload,
		Apply: func(context.Context) error {
			return os.Rename(srcAbs, dstAbs)
		},
		Rollback: func(context.Context) error {
			return os.Rename(dstAbs, srcAbs)
		},
	}})
	if jErr != nil {
		return "", jErr
	}
	return dstAbs, nil
}

func (s *Service) TrashLocalEntry(targetPath string, confirmed bool) error {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: confirmed}
	if err := safety.RequireConfirmed(tok, "将本地文件或目录移入回收站"); err != nil {
		return err
	}
	abs, err := filepath.Abs(strings.TrimSpace(targetPath))
	if err != nil || strings.TrimSpace(targetPath) == "" {
		return safety.NewInvalidError("目标路径无效")
	}
	if st, sErr := os.Stat(abs); sErr == nil && st.IsDir() {
		if _, gErr := os.Stat(filepath.Join(abs, ".git")); gErr == nil {
			if err := safety.AssertGitSafeToDelete(ctx, abs); err != nil {
				return err
			}
		}
	}
	_, jErr := safety.RunJournaled(ctx, s.engine.DataDir, "移入回收站 "+filepath.Base(abs), telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "trash_local_sftp_entry",
		Target:  abs,
		Summary: "移入系统回收站 " + abs,
		Apply: func(context.Context) error {
			return safety.MoveToTrash(abs, tok)
		},
	}})
	return jErr
}
