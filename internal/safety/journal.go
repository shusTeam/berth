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
	Steps       []StepRecord `json:"steps"`
}

type TxStep struct {
	Kind               string
	Target             string
	Summary            string
	Payload            any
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
			}
			rbErr := rollbackInMemory(ctx, entry, steps, startRB)
			if rbErr != nil {
				finishJournal(path, entry, "rollback_failed")
				return entry, fmt.Errorf("步骤 [%s] 执行失败 (%v)；逆序回滚部分失败: %v", st.Summary, applyErr, rbErr)
			}
			finishJournal(path, entry, "rolled_back")
			return entry, fmt.Errorf("步骤 [%s] 执行失败，已自动逆序回滚全部变更: %w", st.Summary, applyErr)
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
	var errs []string
	for j := fromIdx; j >= 0; j-- {
		if steps[j].Rollback == nil {
			entry.Steps[j].RollbackStatus = "noop"
			continue
		}
		if err := steps[j].Rollback(ctx); err != nil {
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
			if all[i].Status == "committed" {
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
		target = &je
	}

	if target.Status == "rolled_back" {
		return nil, NewInvalidError(fmt.Sprintf("操作 %s 已经回滚过了", target.OperationID))
	}

	replayerMu.RLock()
	defer replayerMu.RUnlock()

	var rbErrs []string
	for j := len(target.Steps) - 1; j >= 0; j-- {
		step := &target.Steps[j]
		if step.Status != "committed" {
			continue
		}
		fn, ok := replayers[step.Kind]
		if !ok {
			step.RollbackStatus = "rollback_failed"
			step.RollbackError = "未注册该步骤类型的回滚处理器: " + step.Kind
			rbErrs = append(rbErrs, step.RollbackError)
			continue
		}
		if err := fn(ctx, step.Payload); err != nil {
			step.RollbackStatus = "rollback_failed"
			step.RollbackError = err.Error()
			rbErrs = append(rbErrs, fmt.Sprintf("%s: %v", step.Summary, err))
		} else {
			step.RollbackStatus = "rolled_back"
		}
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
