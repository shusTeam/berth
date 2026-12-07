package placement

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

type RelocationBackupEntry struct {
	OperationID string `json:"operation_id"`
	Source      string `json:"source"`
	Destination string `json:"destination"`
	BackupPath  string `json:"backup_path"`
	Bytes       int64  `json:"bytes"`
	Complete    bool   `json:"complete"`
	CreatedAt   string `json:"created_at,omitempty"`
}

type RelocationPlan struct {
	Source      string `json:"source"`
	Destination string `json:"destination"`
	Backup      string `json:"backup"`
	ID          string `json:"id"`
	Digest      string `json:"digest"`
}

func (m *Manager) relocationContext(ctx context.Context, src, dst string) (RelocationPlan, string, error) {
	if !filepath.IsAbs(src) || !filepath.IsAbs(dst) {
		return RelocationPlan{}, "", safety.NewInvalidError("请输入两个绝对目录")
	}
	src, dst = filepath.Clean(src), filepath.Clean(dst)
	if isSubPath(src, dst) || isSubPath(dst, src) || strings.EqualFold(src+".berth-old", dst) {
		return RelocationPlan{}, "", safety.NewInvalidError("源与目标目录必须互相独立")
	}
	checks, err := m.PreflightDowntimeMigration(ctx)
	if err != nil {
		return RelocationPlan{}, "", err
	}
	if checks.Blocked {
		return RelocationPlan{}, "", safety.NewBlockedError("relocation_preflight", "请先解决停机迁移预检问题")
	}
	if err := assertNoProcessUsingDir(ctx, src); err != nil {
		return RelocationPlan{}, "", err
	}
	info, err := os.Lstat(src)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return RelocationPlan{}, "", safety.NewInvalidError("源目录必须是实际存在的普通目录")
	}
	for _, path := range []string{dst, src + ".berth-old"} {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			return RelocationPlan{}, "", safety.NewBlockedError("destination_exists", "目标或备份路径已被占用")
		}
	}
	state, err := snapshotDirState(src)
	if err != nil {
		return RelocationPlan{}, "", err
	}
	plan := RelocationPlan{Source: src, Destination: dst, Backup: src + ".berth-old"}
	digest, err := safety.DigestValue([]any{plan, state.fileCount, state.totalSize, state.maxMtime})
	return plan, digest, err
}

func (m *Manager) PlanRelocation(ctx context.Context, src, dst string) (RelocationPlan, error) {
	plan, digest, err := m.relocationContext(ctx, src, dst)
	if err != nil {
		return RelocationPlan{}, err
	}
	stored, err := safety.SavePlan(m.dataDir, "relocate_directory", digest, plan)
	if err != nil {
		return RelocationPlan{}, err
	}
	plan.ID, plan.Digest = stored.PlanID, stored.Digest
	return plan, nil
}

func (m *Manager) ApplyRelocation(ctx context.Context, plan RelocationPlan, tok safety.ConfirmToken) (*safety.JournalEntry, error) {
	_, digest, err := m.relocationContext(ctx, plan.Source, plan.Destination)
	if err != nil {
		return nil, err
	}
	tok.PlanID, tok.PlanDigest = plan.ID, plan.Digest
	if len(plan.ID) != 24 || len(plan.Digest) != 64 || strings.ContainsAny(plan.ID, "/\\.") {
		return nil, safety.NewInvalidError("迁移计划 ID 无效")
	}
	if err := safety.VerifyAndConsumePlan(m.dataDir, "relocate_directory", digest, tok, nil); err != nil {
		return nil, err
	}
	return m.RelocateDirectory(ctx, plan.Source, plan.Destination, tok)
}

func (m *Manager) TrashRelocationBackup(ctx context.Context, operationID string, tok safety.ConfirmToken) (string, error) {
	if err := safety.RequireConfirmed(tok, "回收迁移备份"); err != nil {
		return "", err
	}
	journals, err := safety.ListJournals(m.dataDir, 100)
	if err != nil {
		return "", err
	}
	for _, entry := range journals {
		if entry.OperationID != operationID || entry.Operation != "迁移目录" || entry.Status != "committed" {
			continue
		}
		var source, backup, dest string
		for _, step := range entry.Steps {
			var paths map[string]string
			if json.Unmarshal(step.Payload, &paths) != nil {
				continue
			}
			switch step.Kind {
			case "relocate_rename_old":
				source, backup = paths["src"], paths["old"]
			case "relocate_create_junction":
				dest = paths["dst"]
			}
		}
		if source == "" || backup != source+".berth-old" || !filepath.IsAbs(backup) || dest == "" {
			break
		}
		resolved, err := filepath.EvalSymlinks(source)
		if err != nil || !strings.EqualFold(resolved, dest) {
			return "", safety.NewBlockedError("relocation_changed", "原目录不再指向迁移目标")
		}
		info, err := os.Lstat(backup)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", safety.NewInvalidError("没有可回收的迁移备份")
		}
		if err := assertNoProcessUsingDir(ctx, backup); err != nil {
			return "", err
		}
		je, err := safety.RunJournaled(ctx, m.dataDir, "回收迁移备份", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{Kind: "trash_relocation_backup", Target: backup, Summary: "移入系统回收站", Apply: func(context.Context) error { return safety.MoveToTrash(backup, tok) }}})
		if err != nil {
			return "", err
		}
		return je.OperationID, nil
	}
	return "", safety.NewInvalidError("未找到已完成的迁移日志")
}

func (m *Manager) ListRelocationBackups() []RelocationBackupEntry {
	out := []RelocationBackupEntry{}
	journals, err := safety.ListJournals(m.dataDir, 100)
	if err != nil {
		return out
	}
	seen := map[string]bool{}
	for _, entry := range journals {
		if entry.Operation != "迁移目录" || entry.Status != "committed" {
			continue
		}
		var source, backup, dest string
		for _, step := range entry.Steps {
			var paths map[string]string
			if json.Unmarshal(step.Payload, &paths) != nil {
				continue
			}
			switch step.Kind {
			case "relocate_rename_old":
				source, backup = paths["src"], paths["old"]
			case "relocate_create_junction":
				dest = paths["dst"]
			}
		}
		if source == "" || backup != source+".berth-old" || !filepath.IsAbs(backup) || dest == "" {
			continue
		}
		key := normPath(backup)
		if seen[key] {
			continue
		}
		resolved, err := filepath.EvalSymlinks(source)
		if err != nil || !strings.EqualFold(filepath.Clean(resolved), filepath.Clean(dest)) {
			continue
		}
		info, err := os.Lstat(backup)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		seen[key] = true
		size, complete := projects.MeasureDirectoryBounded(backup, 20000, 300*time.Millisecond)
		createdAt := ""
		if !entry.StartedAt.IsZero() {
			createdAt = entry.StartedAt.UTC().Format(time.RFC3339)
		}
		out = append(out, RelocationBackupEntry{
			OperationID: entry.OperationID,
			Source:      source,
			Destination: dest,
			BackupPath:  backup,
			Bytes:       size,
			Complete:    complete,
			CreatedAt:   createdAt,
		})
	}
	return out
}
