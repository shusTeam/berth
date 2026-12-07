package safety

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

type StepRecord struct {
	Index          int             `json:"index"`
	Kind           string          `json:"kind"`
	Target         string          `json:"target"`
	Summary        string          `json:"summary"`
	Status         string          `json:"status"`
	Payload        json.RawMessage `json:"payload,omitempty"`
	Error          string          `json:"error,omitempty"`
	RollbackStatus string          `json:"rollback_status,omitempty"`
	RollbackError  string          `json:"rollback_error,omitempty"`
	UpdatedAt      time.Time       `json:"updated_at"`
}

type JournalEntry struct {
	OperationID string       `json:"operation_id"`
	Operation   string       `json:"operation"`
	TraceID     string       `json:"trace_id,omitempty"`
	StartedAt   time.Time    `json:"started_at"`
	FinishedAt  *time.Time   `json:"finished_at,omitempty"`
	Status      string       `json:"status"`
	Undoable    bool         `json:"undoable"`
	Steps       []StepRecord `json:"steps"`
}

type TxStep struct {
	Kind               string
	Target             string
	Summary            string
	Payload            any
	UpdatePayload      func() any
	RollbackOnApplyErr bool
	Apply              func(ctx context.Context) error
	Rollback           func(ctx context.Context) error
}

type RollbackReplayer func(ctx context.Context, payload json.RawMessage) error

var (
	replayerMu sync.RWMutex
	replayers  = map[string]RollbackReplayer{}
)

func RegisterReplayer(kind string, fn RollbackReplayer) {
	replayerMu.Lock()
	defer replayerMu.Unlock()
	replayers[kind] = fn
}

func HasReplayer(kind string) bool {
	replayerMu.RLock()
	defer replayerMu.RUnlock()
	_, ok := replayers[kind]
	return ok
}

func RegisteredReplayerKinds() []string {
	replayerMu.RLock()
	defer replayerMu.RUnlock()
	kinds := make([]string, 0, len(replayers))
	for kind := range replayers {
		kinds = append(kinds, kind)
	}
	sort.Strings(kinds)
	return kinds
}

func stepNeedsRollback(st StepRecord) bool {
	if st.Status == "committed" && st.RollbackStatus != "rolled_back" && st.RollbackStatus != "noop" {
		return true
	}
	return st.Status == "failed" && st.RollbackStatus == "rollback_failed"
}

func CanRollbackEntry(je JournalEntry) bool {
	if (je.Status != "committed" && je.Status != "rollback_failed") || len(je.Steps) == 0 {
		return false
	}
	replayerMu.RLock()
	defer replayerMu.RUnlock()
	pending := 0
	for _, st := range je.Steps {
		if stepNeedsRollback(st) {
			pending++
			if _, ok := replayers[st.Kind]; !ok {
				return false
			}
		}
	}
	return pending > 0
}

func CanRollbackJournal(dataDir, opID string) bool {
	if strings.TrimSpace(opID) == "" {
		return false
	}
	var je JournalEntry
	if err := ReadJSON(journalPath(dataDir, opID), &je); err != nil {
		return false
	}
	return CanRollbackEntry(je)
}

func journalDir(dataDir string) string {
	return filepath.Join(dataDir, "state", "journal")
}

func journalPath(dataDir, opID string) string {
	return filepath.Join(journalDir(dataDir), opID+".json")
}

func RunJournaled(ctx context.Context, dataDir, operation, traceID string, tok ConfirmToken, steps []TxStep) (*JournalEntry, error) {
	if err := RequireConfirmed(tok, operation); err != nil {
		return nil, err
	}
	lock, err := AcquireLock(dataDir)
	if err != nil {
		return nil, err
	}
	defer lock.Release()

	return RunJournaledLocked(ctx, dataDir, operation, traceID, steps)
}

func RunJournaledLocked(ctx context.Context, dataDir, operation, traceID string, steps []TxStep) (*JournalEntry, error) {
	opID, err := RandomHex(12)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	entry := &JournalEntry{
		OperationID: opID,
		Operation:   operation,
		TraceID:     traceID,
		StartedAt:   now,
		Status:      "running",
		Steps:       make([]StepRecord, 0, len(steps)),
	}
	path := journalPath(dataDir, opID)
	if err := WriteJSONAtomic(path, entry); err != nil {
		return nil, fmt.Errorf("写入预写式 journal 初始记录失败: %w", err)
	}

	for idx, st := range steps {
		var rawPayload json.RawMessage
		if st.Payload != nil {
			b, err := json.Marshal(st.Payload)
			if err != nil {
				return entry, fmt.Errorf("序列化 journal 载荷失败: %w", err)
			}
			rawPayload = b
		}
		rec := StepRecord{
			Index:     idx,
			Kind:      st.Kind,
			Target:    st.Target,
			Summary:   st.Summary,
			Status:    "intent",
			Payload:   rawPayload,
			UpdatedAt: time.Now().UTC(),
		}
		entry.Steps = append(entry.Steps, rec)
		if err := WriteJSONAtomic(path, entry); err != nil {
			rbErr := rollbackInMemory(ctx, entry, steps, idx-1)
			finishJournal(path, entry, "failed")
			if rbErr != nil {
				return entry, fmt.Errorf("步骤 %d 预写 journal 失败 (%v)，且回滚出错: %v", idx, err, rbErr)
			}
			return entry, fmt.Errorf("步骤 %d 预写 journal 失败，已逆序回滚前序步骤: %w", idx, err)
		}

		var applyErr error
		if hook := currentTxStepFailHook(); hook != nil {
			applyErr = hook(st.Kind, st.Target)
		}
		if applyErr == nil {
			applyErr = st.Apply(ctx)
		}
		if applyErr != nil {
			entry.Steps[idx].Status = "failed"
			entry.Steps[idx].Error = applyErr.Error()
			entry.Steps[idx].UpdatedAt = time.Now().UTC()
			startRB := idx - 1
			if st.RollbackOnApplyErr {
				startRB = idx
				if st.UpdatePayload != nil {
					if updated := st.UpdatePayload(); updated != nil {
						if b, mErr := json.Marshal(updated); mErr == nil {
							entry.Steps[idx].Payload = b
						}
					}
				}
			}
			rbErr := rollbackInMemory(ctx, entry, steps, startRB)
			if rbErr != nil {
				finishJournal(path, entry, "rollback_failed")
				return entry, fmt.Errorf("步骤 [%s] 执行失败 (%v)；逆序回滚部分失败: %v", st.Summary, applyErr, rbErr)
			}
			finishJournal(path, entry, "rolled_back")
			return entry, fmt.Errorf("步骤 [%s] 执行失败，已自动逆序回滚全部变更: %w", st.Summary, applyErr)
		}

		if st.UpdatePayload != nil {
			updated := st.UpdatePayload()
			if updated != nil {
				b, mErr := json.Marshal(updated)
				if mErr != nil {
					entry.Steps[idx].Status = "failed"
					entry.Steps[idx].Error = fmt.Sprintf("序列化更新后的 journal 载荷失败: %v", mErr)
					entry.Steps[idx].UpdatedAt = time.Now().UTC()
					rbErr := rollbackInMemory(ctx, entry, steps, idx)
					if rbErr != nil {
						finishJournal(path, entry, "rollback_failed")
						return entry, fmt.Errorf("步骤 [%s] 更新 journal 载荷失败 (%v)；逆序回滚部分失败: %v", st.Summary, mErr, rbErr)
					}
					finishJournal(path, entry, "rolled_back")
					return entry, fmt.Errorf("步骤 [%s] 更新 journal 载荷失败，已自动逆序回滚全部变更: %w", st.Summary, mErr)
				}
				entry.Steps[idx].Payload = b
			} else {
				entry.Steps[idx].Payload = nil
			}
		}

		entry.Steps[idx].Status = "committed"
		entry.Steps[idx].UpdatedAt = time.Now().UTC()
		if err := WriteJSONAtomic(path, entry); err != nil {
			rbErr := rollbackInMemory(ctx, entry, steps, idx)
			finishJournal(path, entry, "rollback_failed")
			return entry, fmt.Errorf("提交 journal 状态失败 (%v)，回滚结果: %v", err, rbErr)
		}
	}

	finishJournal(path, entry, "committed")
	return entry, nil
}

func rollbackInMemory(ctx context.Context, entry *JournalEntry, steps []TxStep, fromIdx int) error {
	rbBase := context.Background()
	if ctx != nil {
		rbBase = context.WithoutCancel(ctx)
	}
	rbCtx, cancel := context.WithTimeout(rbBase, 30*time.Second)
	defer cancel()

	var errs []string
	for j := fromIdx; j >= 0; j-- {
		if steps[j].Rollback == nil {
			entry.Steps[j].RollbackStatus = "noop"
			continue
		}
		if err := steps[j].Rollback(rbCtx); err != nil {
			entry.Steps[j].RollbackStatus = "rollback_failed"
			entry.Steps[j].RollbackError = err.Error()
			errs = append(errs, fmt.Sprintf("%s: %v", steps[j].Summary, err))
		} else {
			entry.Steps[j].RollbackStatus = "rolled_back"
		}
		entry.Steps[j].UpdatedAt = time.Now().UTC()
	}
	if len(errs) > 0 {
		return fmt.Errorf("%s", strings.Join(errs, "; "))
	}
	return nil
}

func finishJournal(path string, entry *JournalEntry, status string) {
	fin := time.Now().UTC()
	entry.FinishedAt = &fin
	entry.Status = status
	entry.Undoable = CanRollbackEntry(*entry)
	_ = WriteJSONAtomic(path, entry)
}

func ListJournals(dataDir string, limit int) ([]JournalEntry, error) {
	dir := journalDir(dataDir)
	entries, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return []JournalEntry{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := make([]JournalEntry, 0, len(entries))
	for _, de := range entries {
		if de.IsDir() || !strings.HasSuffix(de.Name(), ".json") {
			continue
		}
		var je JournalEntry
		if err := ReadJSON(filepath.Join(dir, de.Name()), &je); err != nil {
			return nil, fmt.Errorf("journal 记录损坏 (%s): %w", de.Name(), err)
		}
		je.Undoable = CanRollbackEntry(je)
		out = append(out, je)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].StartedAt.After(out[j].StartedAt)
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func RollbackJournal(ctx context.Context, dataDir, opID string, tok ConfirmToken) (*JournalEntry, error) {
	if err := RequireConfirmed(tok, "回滚历史操作记录"); err != nil {
		return nil, err
	}
	lock, err := AcquireLock(dataDir)
	if err != nil {
		return nil, err
	}
	defer lock.Release()

	var target *JournalEntry
	if strings.TrimSpace(opID) == "" {
		all, err := ListJournals(dataDir, 0)
		if err != nil {
			return nil, err
		}
		for i := range all {
			if CanRollbackEntry(all[i]) {
				target = &all[i]
				break
			}
		}
		if target == nil {
			return nil, NewInvalidError("当前没有可回滚的已提交操作记录")
		}
	} else {
		var je JournalEntry
		if err := ReadJSON(journalPath(dataDir, opID), &je); err != nil {
			return nil, NewInvalidError(fmt.Sprintf("未找到操作记录 %s", opID))
		}
		je.Undoable = CanRollbackEntry(je)
		target = &je
	}

	if target.Status == "rolled_back" {
		return nil, NewInvalidError(fmt.Sprintf("操作 %s 已经回滚过了", target.OperationID))
	}
	if target.Status != "committed" && target.Status != "rollback_failed" {
		return nil, NewBlockedError("journal_not_undoable", fmt.Sprintf("操作 %s 当前状态为 %s，不支持回滚", target.OperationID, target.Status))
	}

	replayerMu.RLock()
	defer replayerMu.RUnlock()

	for i := range target.Steps {
		step := &target.Steps[i]
		if stepNeedsRollback(*step) {
			if _, ok := replayers[step.Kind]; !ok {
				return nil, NewBlockedError("journal_not_undoable", fmt.Sprintf("步骤 [%s] (%s) 未注册回滚处理器，已拒绝回滚", step.Summary, step.Kind))
			}
		}
	}

	var rbErrs []string
	for j := len(target.Steps) - 1; j >= 0; j-- {
		step := &target.Steps[j]
		if !stepNeedsRollback(*step) {
			continue
		}
		fn := replayers[step.Kind]
		if err := fn(ctx, step.Payload); err != nil {
			step.RollbackStatus = "rollback_failed"
			step.RollbackError = err.Error()
			step.UpdatedAt = time.Now().UTC()
			rbErrs = append(rbErrs, fmt.Sprintf("%s: %v", step.Summary, err))
			// 按依赖逆序回滚时某步阻断/失败（如槽位或前置依赖冲突），立即中止继续执行更早的步骤，保留可重试状态。
			break
		}
		step.RollbackStatus = "rolled_back"
		step.RollbackError = ""
		step.UpdatedAt = time.Now().UTC()
	}

	path := journalPath(dataDir, target.OperationID)
	if len(rbErrs) > 0 {
		finishJournal(path, target, "rollback_failed")
		return target, NewPartialError("部分步骤回滚失败: " + strings.Join(rbErrs, "; "))
	}
	finishJournal(path, target, "rolled_back")
	return target, nil
}
