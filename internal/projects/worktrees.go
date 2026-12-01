package projects

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

type Worktree struct {
	ID          string `json:"id"`
	Path        string `json:"path"`
	Head        string `json:"head,omitempty"`
	Branch      string `json:"branch,omitempty"`
	Main        bool   `json:"main"`
	Locked      bool   `json:"locked"`
	Prunable    bool   `json:"prunable"`
	Dirty       bool   `json:"dirty"`
	Unpushed    int    `json:"unpushed"`
	StatusKnown bool   `json:"status_known"`
}

func ListWorktrees(ctx context.Context, root string, includeStatus bool) ([]Worktree, error) {
	out, err := runGitOut(ctx, root, 8*time.Second, "worktree", "list", "--porcelain", "-z")
	if err != nil {
		return nil, err
	}
	trees := []Worktree{}
	var tree *Worktree
	for _, row := range strings.Split(out, "\x00") {
		key, value, _ := strings.Cut(row, " ")
		if key == "worktree" {
			sum := sha256.Sum256([]byte(normalizeKey(value)))
			trees = append(trees, Worktree{ID: hex.EncodeToString(sum[:12]), Path: filepath.Clean(value), Main: len(trees) == 0})
			tree = &trees[len(trees)-1]
			continue
		}
		if tree == nil {
			continue
		}
		switch key {
		case "HEAD":
			tree.Head = value
		case "branch":
			tree.Branch = strings.TrimPrefix(value, "refs/heads/")
		case "locked":
			tree.Locked = true
		case "prunable":
			tree.Prunable = true
		}
	}
	if includeStatus {
		for i := range trees {
			entry := &trees[i]
			if entry.Prunable {
				continue
			}
			status, err := safety.InspectGitRepo(ctx, entry.Path)
			if err == nil {
				entry.Dirty = status.DirtyCount > 0
				entry.Unpushed = status.UnpushedCount
				entry.StatusKnown = true
			}
		}
	}
	return trees, nil
}

func ResolveWorktree(ctx context.Context, root, id string) (Worktree, error) {
	trees, err := ListWorktrees(ctx, root, false)
	if err != nil {
		if id == "" {
			return Worktree{Path: root}, nil
		}
		return Worktree{}, fmt.Errorf("读取工作树: %w", err)
	}
	for _, tree := range trees {
		if !tree.Prunable && (tree.ID == id || (id == "" && normalizeKey(tree.Path) == normalizeKey(root))) {
			return tree, nil
		}
	}
	return Worktree{}, safety.NewInvalidError("工作树不存在或目录已失效")
}

type WorktreeChange struct {
	ProjectID  string              `json:"project_id"`
	WorktreeID string              `json:"worktree_id,omitempty"`
	Directory  string              `json:"directory,omitempty"`
	Ref        string              `json:"ref,omitempty"`
	Confirm    safety.ConfirmToken `json:"confirm"`
}

type worktreeMove struct{ Root, From, To string }

type worktreeAddPayload struct {
	Root       string `json:"root"`
	Directory  string `json:"directory"`
	BackupRoot string `json:"backup_root"`
}

func moveWorktree(ctx context.Context, move worktreeMove) error {
	_, err := runGitOut(ctx, move.Root, 45*time.Second, "worktree", "move", "--", move.From, move.To)
	return err
}

func init() {
	safety.RegisterReplayer("git_worktree_archive", func(ctx context.Context, raw json.RawMessage) error {
		var move worktreeMove
		if err := json.Unmarshal(raw, &move); err != nil {
			return err
		}
		return moveWorktree(ctx, worktreeMove{move.Root, move.To, move.From})
	})
	safety.RegisterReplayer("git_worktree_add", func(ctx context.Context, raw json.RawMessage) error {
		var p worktreeAddPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		if p.Root == "" || p.Directory == "" {
			return nil
		}
		if _, err := os.Lstat(p.Directory); os.IsNotExist(err) {
			return nil
		}
		backupRoot := p.BackupRoot
		if backupRoot == "" {
			backupRoot = filepath.Join(filepath.Dir(p.Directory), ".berth-worktree-backups")
		}
		if err := os.MkdirAll(backupRoot, 0o700); err != nil {
			return err
		}
		id, err := safety.RandomHex(8)
		if err != nil {
			return err
		}
		return moveWorktree(ctx, worktreeMove{p.Root, p.Directory, filepath.Join(backupRoot, id)})
	})
}

func (m *Manager) ChangeWorktree(ctx context.Context, request WorktreeChange, archive bool) ([]Worktree, error) {
	if err := safety.RequireConfirmed(request.Confirm, "变更 Git 工作树"); err != nil {
		return nil, err
	}
	snap, _ := m.cfg.Snapshot()
	project, ok := snap.Projects[request.ProjectID]
	if !ok || project.Project.LocalPath == "" {
		return nil, safety.NewInvalidError("项目未登记本机目录")
	}
	root := project.Project.LocalPath
	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		return nil, err
	}
	defer lock.Release()
	if archive {
		if request.WorktreeID == "" {
			return nil, safety.NewInvalidError("请指定要归档的工作树")
		}
		tree, err := ResolveWorktree(ctx, root, request.WorktreeID)
		if err != nil {
			return nil, err
		}
		if tree.Main || tree.Locked || normalizeKey(tree.Path) == normalizeKey(root) {
			return nil, safety.NewBlockedError("worktree_protected", "当前工作树受保护")
		}
		archiveRoot := filepath.Join(m.dataDir, "state", "worktree-backups")
		if pathContains(archiveRoot, tree.Path) {
			return nil, safety.NewBlockedError("worktree_archived", "该工作树已归档")
		}
		id, err := safety.RandomHex(8)
		if err != nil {
			return nil, err
		}
		if err := os.MkdirAll(archiveRoot, 0700); err != nil {
			return nil, err
		}
		move := worktreeMove{Root: root, From: tree.Path, To: filepath.Join(archiveRoot, id)}
		steps := []safety.TxStep{{Kind: "git_worktree_archive", Target: move.To, Summary: "归档工作树", Payload: move,
			Apply:    func(ctx context.Context) error { return moveWorktree(ctx, move) },
			Rollback: func(ctx context.Context) error { return moveWorktree(ctx, worktreeMove{root, move.To, move.From}) }}}
		if _, err := safety.RunJournaledLocked(ctx, m.dataDir, "归档工作树", telemetry.TraceIDFromContext(ctx), steps); err != nil {
			return nil, err
		}
	} else {
		if !filepath.IsAbs(request.Directory) {
			return nil, safety.NewInvalidError("请输入新工作树的绝对路径")
		}
		if _, err := os.Lstat(request.Directory); !os.IsNotExist(err) {
			return nil, safety.NewBlockedError("worktree_path_exists", "工作树目标目录已存在或不可访问")
		}
		ref := request.Ref
		if ref == "" {
			ref = "HEAD"
		}
		hash, err := runGitOut(ctx, root, 8*time.Second, "rev-parse", "--verify", "--end-of-options", ref+"^{commit}")
		if err != nil {
			return nil, safety.NewInvalidError("无法解析工作树提交")
		}
		backupRoot := filepath.Join(m.dataDir, "state", "worktree-backups")
		steps := []safety.TxStep{{
			Kind:    "git_worktree_add",
			Target:  request.Directory,
			Summary: "新建工作树",
			Payload: worktreeAddPayload{Root: root, Directory: request.Directory, BackupRoot: backupRoot},
			Apply: func(ctx context.Context) error {
				_, err := runGitOut(ctx, root, 45*time.Second, "worktree", "add", "--detach", "--", request.Directory, strings.TrimSpace(hash))
				return err
			},
			Rollback: func(ctx context.Context) error {
				if err := os.MkdirAll(backupRoot, 0700); err != nil {
					return err
				}
				id, err := safety.RandomHex(8)
				if err != nil {
					return err
				}
				return moveWorktree(ctx, worktreeMove{root, request.Directory, filepath.Join(backupRoot, id)})
			},
		}}
		if _, err := safety.RunJournaledLocked(ctx, m.dataDir, "新建工作树", telemetry.TraceIDFromContext(ctx), steps); err != nil {
			return nil, err
		}
	}
	return ListWorktrees(ctx, root, true)
}
