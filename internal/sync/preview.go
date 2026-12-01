package sync

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

type SyncChange struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
}

type SyncPreview struct {
	Direction string       `json:"direction"`
	Changes   []SyncChange `json:"changes"`
	Digest    string       `json:"digest"`
	CanUndo   bool         `json:"can_undo"`
}

type syncUndo struct {
	Dir    string `json:"dir,omitempty"`
	Before string `json:"before"`
	After  string `json:"after"`
}

var objectID = regexp.MustCompile("^[a-f0-9]{40}([a-f0-9]{24})?$")

func portablePath(path string) bool {
	if path == "rules.toml" || path == "sync-meta.toml" || path == "Brewfile" || path == "winget.dsc.yaml" {
		return true
	}
	return strings.HasPrefix(path, "projects/") && strings.Count(path, "/") == 1 && strings.HasSuffix(path, ".toml")
}

func (m *Manager) syncRevision(ctx context.Context) (string, string, string, error) {
	dir := m.syncDir()
	head, err := m.git(ctx, dir, "rev-parse", "HEAD")
	if err != nil {
		return "", "", "", safety.NewInvalidError("同步仓需要有效的初始提交")
	}
	head = strings.TrimSpace(head)
	branch, err := m.git(ctx, dir, "symbolic-ref", "--short", "HEAD")
	if err != nil {
		return "", "", "", safety.NewInvalidError("同步仓需要检出分支")
	}
	ref := "refs/heads/" + strings.TrimSpace(branch)
	remote, err := m.git(ctx, dir, "ls-remote", "--refs", "origin", ref)
	if err != nil {
		return "", "", "", safety.NewInvalidError("无法读取同步仓远端分支")
	}
	fields := strings.Fields(remote)
	if len(fields) == 0 {
		return head, ref, "", nil
	}
	if len(fields) != 2 || fields[1] != ref || !objectID.MatchString(fields[0]) {
		return "", "", "", safety.NewInvalidError("远端分支响应无效")
	}
	return head, ref, fields[0], nil
}

func (m *Manager) treeFiles(ctx context.Context, dir, rev string) (map[string]string, error) {
	files := map[string]string{}
	if rev == "" {
		return files, nil
	}
	raw, err := m.git(ctx, dir, "ls-tree", "-r", "-z", rev)
	if err != nil {
		return nil, safety.NewInvalidError("无法读取同步文件清单")
	}
	for _, line := range strings.Split(raw, "\x00") {
		fields, path, ok := strings.Cut(line, "\t")
		if !ok || !portablePath(path) {
			continue
		}
		parts := strings.Fields(fields)
		if len(parts) != 3 || (parts[0] != "100644" && parts[0] != "100755") {
			return nil, safety.NewInvalidError("同步仓含非普通文件")
		}
		files[path] = parts[2]
	}
	return files, nil
}

func (m *Manager) inspectSync(ctx context.Context, direction string) (SyncPreview, string, string, string, error) {
	if direction != "push" && direction != "pull" {
		return SyncPreview{}, "", "", "", safety.NewInvalidError("请选择推送或拉取")
	}
	dir := m.syncDir()
	head, ref, remote, err := m.syncRevision(ctx)
	if err != nil {
		return SyncPreview{}, "", "", "", err
	}
	// Download into an isolated object store. Preview does not change the live checkout.
	remoteDir := dir
	if remote != "" && remote != head {
		tmp, err := os.MkdirTemp("", "berth-sync-preview-")
		if err != nil {
			return SyncPreview{}, "", "", "", err
		}
		defer os.RemoveAll(tmp)
		url, err := m.git(ctx, dir, "remote", "get-url", "origin")
		if err != nil {
			return SyncPreview{}, "", "", "", safety.NewInvalidError("无法读取同步仓地址")
		}
		if _, err = m.git(ctx, tmp, "init", "--bare", "--quiet"); err != nil {
			return SyncPreview{}, "", "", "", err
		}
		if _, err = m.git(ctx, tmp, "fetch", "--quiet", "--no-tags", "--", strings.TrimRight(url, "\r\n"), ref); err != nil {
			return SyncPreview{}, "", "", "", safety.NewInvalidError("无法预览远端同步版本")
		}
		actual, err := m.git(ctx, tmp, "rev-parse", "FETCH_HEAD")
		if err != nil || strings.TrimSpace(actual) != remote {
			return SyncPreview{}, "", "", "", safety.NewBlockedError("snapshot_changed", "远端版本已变化，请重新预览")
		}
		remoteDir = tmp
	}
	before, err := m.treeFiles(ctx, remoteDir, remote)
	if err != nil {
		return SyncPreview{}, "", "", "", err
	}
	var after map[string]string
	if direction == "pull" {
		after = before
		before, err = m.treeFiles(ctx, dir, head)
	} else {
		after, err = m.portableHashes(ctx)
	}
	if err != nil {
		return SyncPreview{}, "", "", "", err
	}
	status, err := m.git(ctx, dir, "status", "--porcelain=v1", "-z")
	if err != nil {
		return SyncPreview{}, "", "", "", err
	}
	changes := []SyncChange{}
	for path, value := range after {
		old, exists := before[path]
		if !exists {
			changes = append(changes, SyncChange{path, "added"})
		} else if old != value {
			changes = append(changes, SyncChange{path, "modified"})
		}
	}
	for path := range before {
		if _, exists := after[path]; !exists {
			changes = append(changes, SyncChange{path, "deleted"})
		}
	}
	sort.Slice(changes, func(i, j int) bool { return changes[i].Path < changes[j].Path })
	digest, err := safety.DigestValue([]any{direction, head, ref, remote, status, before, after})
	var undo syncUndo
	canUndo := status == "" && safety.ReadJSON(m.undoPath(), &undo) == nil && undo.After == head && objectID.MatchString(undo.Before)
	return SyncPreview{direction, changes, digest, canUndo}, head, ref, remote, err
}

func (m *Manager) PreviewSync(ctx context.Context, direction string) (SyncPreview, error) {
	view, _, _, _, err := m.inspectSync(ctx, direction)
	return view, err
}

func (m *Manager) undoPath() string {
	return filepath.Join(m.dataDir, "state", "sync-last-pull.json")
}

func (m *Manager) restoreSyncHead(ctx context.Context, expected, target string) error {
	dir := m.syncDir()
	head, err := m.git(ctx, dir, "rev-parse", "HEAD")
	if err != nil {
		return err
	}
	dirty, err := m.git(ctx, dir, "status", "--porcelain=v1", "-z")
	if err != nil {
		return err
	}
	if dirty == "" && strings.TrimSpace(head) == target {
		return nil
	}
	if dirty != "" || strings.TrimSpace(head) != expected {
		return safety.NewBlockedError("sync_changed", "同步仓有后续修改，无法覆盖")
	}
	_, err = m.git(ctx, dir, "reset", "--keep", target)
	return err
}

func (m *Manager) ApplySyncPreview(ctx context.Context, direction, digest string, tok safety.ConfirmToken) (SyncStatus, error) {
	if err := safety.RequireConfirmed(tok, "同步预览中的配置"); err != nil {
		return SyncStatus{}, err
	}
	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		return SyncStatus{}, err
	}
	defer lock.Release()
	ctx, span := m.tel.StartFlow(ctx, "同步配置")
	defer span.End()
	preview, head, ref, remote, err := m.inspectSync(ctx, direction)
	if err != nil {
		return SyncStatus{}, err
	}
	if digest == "" || preview.Digest != digest {
		return SyncStatus{}, safety.NewBlockedError("snapshot_changed", "同步内容已变化，请重新预览")
	}
	dir := m.syncDir()
	dirty, err := m.git(ctx, dir, "status", "--porcelain=v1", "-z")
	if err != nil {
		return SyncStatus{}, err
	}
	if dirty != "" {
		return SyncStatus{}, safety.NewBlockedError("sync_dirty", "同步工作区有未提交改动，请先处理")
	}
	if direction == "push" {
		if remote != "" && remote != head {
			return SyncStatus{}, safety.NewBlockedError("sync_diverged", "请先拉取远端改动")
		}
		return m.pushPreviewed(ctx, head, ref, remote, preview.Changes, tok)
	}
	if remote == "" || remote == head {
		return m.Status(ctx)
	}
	checkpoint := syncUndo{Dir: dir, Before: head, After: remote}
	_, err = safety.RunJournaledLocked(ctx, m.dataDir, "拉取同步配置", telemetry.TraceIDFromContext(ctx), []safety.TxStep{{
		Kind: "sync_pull", Target: dir, Summary: "应用已预览的远端版本", Payload: checkpoint,
		Apply: func(c context.Context) error {
			if _, err := m.git(c, dir, "fetch", "--no-tags", "origin", ref); err != nil {
				return safety.NewInvalidError("无法获取远端同步版本")
			}
			actual, err := m.git(c, dir, "rev-parse", "FETCH_HEAD")
			if err != nil || strings.TrimSpace(actual) != remote {
				return safety.NewBlockedError("snapshot_changed", "远端版本已变化，请重新预览")
			}
			if _, err = m.git(c, dir, "merge", "--ff-only", remote); err != nil {
				return safety.NewBlockedError("sync_conflict", "同步分支已分叉，请核对两端改动")
			}
			if _, diags, err := m.cfg.Reload(c); err != nil || len(diags) > 0 {
				return safety.NewInvalidError("远端配置校验失败")
			}
			return safety.WriteJSONAtomic(m.undoPath(), checkpoint)
		},
		RollbackOnApplyErr: true,
		Rollback: func(c context.Context) error {
			if err := m.restoreSyncHead(c, remote, head); err != nil {
				return err
			}
			_, _, err := m.cfg.Reload(c)
			return err
		},
	}})
	if err != nil {
		return SyncStatus{}, err
	}
	return m.Status(ctx)
}

func (m *Manager) UndoLastPull(ctx context.Context, tok safety.ConfirmToken) (SyncStatus, error) {
	var undo syncUndo
	if err := safety.ReadJSON(m.undoPath(), &undo); err != nil || !objectID.MatchString(undo.Before) || !objectID.MatchString(undo.After) {
		return SyncStatus{}, safety.NewInvalidError("没有可撤销的拉取")
	}
	if undo.Dir == "" {
		undo.Dir = m.syncDir()
	}
	_, err := safety.RunJournaled(ctx, m.dataDir, "撤销上次拉取", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind: "sync_undo_pull", Target: m.syncDir(), Summary: "恢复拉取前的版本", Payload: undo,
		Apply: func(c context.Context) error {
			if err := m.restoreSyncHead(c, undo.After, undo.Before); err != nil {
				return err
			}
			_, _, err := m.cfg.Reload(c)
			return err
		},
		RollbackOnApplyErr: true,
		Rollback: func(c context.Context) error {
			if err := m.restoreSyncHead(c, undo.Before, undo.After); err != nil {
				return err
			}
			_, _, err := m.cfg.Reload(c)
			return err
		},
	}})
	if err != nil {
		return SyncStatus{}, fmt.Errorf("撤销同步: %w", err)
	}
	return m.Status(ctx)
}

type syncFileBackup struct {
	Path    string
	Raw     []byte
	Existed bool
}

func restoreSyncFile(backup syncFileBackup) error {
	if backup.Existed {
		return safety.WriteFileAtomic(backup.Path, backup.Raw, 0o600)
	}
	if _, err := os.Stat(backup.Path); os.IsNotExist(err) {
		return nil
	}
	return safety.MoveToTrash(backup.Path, safety.ConfirmToken{Confirmed: true})
}

func runSyncGit(ctx context.Context, dir string, args ...string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = safety.CleanGitEnv()
	safety.HideChildWindow(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("git %s: %w (%s)", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.String(), nil
}

func restoreSyncDirHead(ctx context.Context, dir, expected, target string) error {
	if dir == "" || !objectID.MatchString(expected) || !objectID.MatchString(target) {
		return safety.NewInvalidError("同步回滚记录缺少有效的目录或提交哈希")
	}
	head, err := runSyncGit(ctx, dir, "rev-parse", "HEAD")
	if err != nil {
		return err
	}
	dirty, err := runSyncGit(ctx, dir, "status", "--porcelain=v1", "-z")
	if err != nil {
		return err
	}
	if dirty == "" && strings.TrimSpace(head) == target {
		return nil
	}
	if dirty != "" || strings.TrimSpace(head) != expected {
		return safety.NewBlockedError("sync_changed", "同步仓有后续修改，无法覆盖")
	}
	_, err = runSyncGit(ctx, dir, "reset", "--keep", target)
	return err
}

func init() {
	safety.RegisterReplayer("sync_push_file", func(_ context.Context, raw json.RawMessage) error {
		var backup syncFileBackup
		if err := json.Unmarshal(raw, &backup); err != nil {
			return err
		}
		return restoreSyncFile(backup)
	})
	safety.RegisterReplayer("sync_pull", func(ctx context.Context, raw json.RawMessage) error {
		var undo syncUndo
		if err := json.Unmarshal(raw, &undo); err != nil {
			return err
		}
		return restoreSyncDirHead(ctx, undo.Dir, undo.After, undo.Before)
	})
	safety.RegisterReplayer("sync_undo_pull", func(ctx context.Context, raw json.RawMessage) error {
		var undo syncUndo
		if err := json.Unmarshal(raw, &undo); err != nil {
			return err
		}
		return restoreSyncDirHead(ctx, undo.Dir, undo.Before, undo.After)
	})
}
