package safety

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"berth/internal/buildinfo"
)

const PlanTTL = 24 * time.Hour

type ConfirmToken struct {
	Confirmed bool `json:"confirmed"`
	// CommandApproved 表示主人已看过并批准“需确认一次”的启动命令（ADR 0006）；与确认执行动作的 Confirmed 分开。
	CommandApproved bool   `json:"command_approved,omitempty"`
	IdleConfirmed   bool   `json:"idle_confirmed,omitempty"`
	PlanID          string `json:"plan_id,omitempty"`
	PlanDigest      string `json:"plan_digest,omitempty"`
	DisposableOK    bool   `json:"disposable_confirmed,omitempty"`
}

type StoredPlan struct {
	PlanID        string    `json:"plan_id"`
	Kind          string    `json:"kind"`
	HostID        string    `json:"host_id"`
	CreatedAt     time.Time `json:"created_at"`
	ExpiresAt     time.Time `json:"expires_at"`
	ContextDigest string    `json:"context_digest"`
	Payload       any       `json:"payload"`
	Digest        string    `json:"digest"`
	Consumed      bool      `json:"consumed"`
}

func RequireConfirmed(tok ConfirmToken, actionDesc string) error {
	if tok.Confirmed {
		return nil
	}
	return NewBlockedError("confirmation_required", fmt.Sprintf("%s 需要显式确认（--confirmed 或界面确认）后才可执行", actionDesc))
}

func SavePlan(dataDir, kind, contextDigest string, payload any) (*StoredPlan, error) {
	id, err := RandomHex(12)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	plan := &StoredPlan{
		PlanID:        id,
		Kind:          kind,
		HostID:        buildinfo.HostID(),
		CreatedAt:     now,
		ExpiresAt:     now.Add(PlanTTL),
		ContextDigest: contextDigest,
		Payload:       payload,
	}
	dg, err := DigestValue(map[string]any{
		"plan_id":        plan.PlanID,
		"kind":           plan.Kind,
		"host_id":        plan.HostID,
		"context_digest": plan.ContextDigest,
		"payload":        plan.Payload,
	})
	if err != nil {
		return nil, err
	}
	plan.Digest = dg
	path := filepath.Join(dataDir, "state", "plans", id+".json")
	if err := WriteJSONAtomic(path, plan); err != nil {
		return nil, err
	}
	return plan, nil
}

func ValidatePlanID(planID string) error {
	if len(planID) < 16 || len(planID) > 64 {
		return NewInvalidError("计划 ID 格式无效")
	}
	for i := 0; i < len(planID); i++ {
		c := planID[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return NewInvalidError("计划 ID 仅允许十六进制字符")
		}
	}
	return nil
}

func VerifyAndConsumePlan(dataDir, expectedKind, currentContextDigest string, tok ConfirmToken, rawPlan *StoredPlan) error {
	if !tok.Confirmed {
		return NewBlockedError("confirmation_required", "执行计划需要 --confirmed 确认")
	}
	planID := tok.PlanID
	if rawPlan != nil && planID == "" {
		planID = rawPlan.PlanID
	}
	if strings.TrimSpace(planID) == "" {
		return NewBlockedError("missing_plan", "缺少有效的计划 ID")
	}
	if err := ValidatePlanID(planID); err != nil {
		return err
	}
	path := filepath.Join(dataDir, "state", "plans", planID+".json")
	var stored StoredPlan
	if err := ReadJSON(path, &stored); err != nil {
		return NewBlockedError("unknown_plan", "未找到本机登记的计划记录，请重新生成计划")
	}
	if stored.Consumed {
		return NewBlockedError("plan_consumed", "该计划已执行过，不能重复重放")
	}
	if stored.Kind != expectedKind {
		return NewBlockedError("plan_kind_mismatch", "计划类型与当前操作不匹配")
	}
	if stored.HostID != buildinfo.HostID() {
		return NewBlockedError("cross_device_plan", "不能在本机执行其他设备生成的计划")
	}
	if time.Now().UTC().After(stored.ExpiresAt) {
		return NewBlockedError("plan_expired", "计划已超过 24 小时有效期，请重新检查并生成")
	}
	if rawPlan != nil && rawPlan.Digest != stored.Digest {
		return NewBlockedError("plan_tampered", "传入的计划副本与本机登记摘要不一致，拒绝执行")
	}
	if tok.PlanDigest != "" && tok.PlanDigest != stored.Digest {
		return NewBlockedError("plan_digest_mismatch", "计划摘要校验不匹配，拒绝执行")
	}
	if currentContextDigest != "" && stored.ContextDigest != currentContextDigest {
		return NewBlockedError("snapshot_changed", "当前环境、工具或资源引用已发生变化，旧计划失效")
	}
	stored.Consumed = true
	return WriteJSONAtomic(path, &stored)
}

type CommandApproval struct {
	Key        string    `json:"key"`
	Scope      string    `json:"scope"`
	ProjectID  string    `json:"project_id"`
	Service    string    `json:"service,omitempty"`
	Command    string    `json:"command"`
	WorkingDir string    `json:"working_dir"`
	Hash       string    `json:"hash"`
	ApprovedAt time.Time `json:"approved_at"`
}

type ApprovalFile struct {
	Items map[string]CommandApproval `json:"items"`
}

func CommandHash(scope, projectID, service, command, workingDir string) string {
	norm := strings.Join([]string{
		strings.TrimSpace(scope),
		strings.TrimSpace(projectID),
		strings.TrimSpace(service),
		strings.TrimSpace(command),
		filepath.Clean(strings.TrimSpace(workingDir)),
	}, "\x00")
	sum := sha256.Sum256([]byte(norm))
	return hex.EncodeToString(sum[:])
}

func approvalPath(dataDir string) string {
	return filepath.Join(dataDir, "state", "approved-commands.json")
}

func LoadApprovals(dataDir string) (*ApprovalFile, error) {
	var af ApprovalFile
	err := ReadJSON(approvalPath(dataDir), &af)
	if os.IsNotExist(err) {
		return &ApprovalFile{Items: map[string]CommandApproval{}}, nil
	}
	if err != nil {
		return nil, err
	}
	if af.Items == nil {
		af.Items = map[string]CommandApproval{}
	}
	return &af, nil
}

func IsCommandApproved(dataDir, scope, projectID, service, command, workingDir string) (bool, string, error) {
	hash := CommandHash(scope, projectID, service, command, workingDir)
	key := fmt.Sprintf("%s:%s:%s", scope, projectID, service)
	af, err := LoadApprovals(dataDir)
	if err != nil {
		return false, hash, err
	}
	rec, ok := af.Items[key]
	return ok && rec.Hash == hash, hash, nil
}

func ApproveCommand(dataDir, scope, projectID, service, command, workingDir string, tok ConfirmToken) (CommandApproval, error) {
	if err := RequireConfirmed(tok, "确认启动/自启命令"); err != nil {
		return CommandApproval{}, err
	}
	lock, err := AcquireLock(dataDir)
	if err != nil {
		return CommandApproval{}, err
	}
	defer lock.Release()

	af, err := LoadApprovals(dataDir)
	if err != nil {
		return CommandApproval{}, err
	}
	key := fmt.Sprintf("%s:%s:%s", scope, projectID, service)
	rec := CommandApproval{
		Key:        key,
		Scope:      scope,
		ProjectID:  projectID,
		Service:    service,
		Command:    command,
		WorkingDir: workingDir,
		Hash:       CommandHash(scope, projectID, service, command, workingDir),
		ApprovedAt: time.Now().UTC(),
	}
	af.Items[key] = rec
	if err := WriteJSONAtomic(approvalPath(dataDir), af); err != nil {
		return CommandApproval{}, err
	}
	return rec, nil
}
