package safety

import (
	"context"
	"errors"
	"strings"
	"testing"
)

// TestTxStepFailHookTriggersReverseRollback 验证故障注入钩子：执行到匹配 kind 的步骤时
// 跳过真实 Apply 按失败处理，前序步骤被逆序回滚，journal 状态为 rolled_back。
func TestTxStepFailHookTriggersReverseRollback(t *testing.T) {
	dataDir := t.TempDir()
	var order []string
	mkStep := func(kind string) TxStep {
		return TxStep{
			Kind:    kind,
			Target:  kind + "-target",
			Summary: "step " + kind,
			Apply: func(context.Context) error {
				order = append(order, "apply:"+kind)
				return nil
			},
			Rollback: func(context.Context) error {
				order = append(order, "rollback:"+kind)
				return nil
			},
		}
	}
	steps := []TxStep{mkStep("kind_a"), mkStep("kind_b"), mkStep("kind_c")}

	injected := errors.New("注入故障")
	SetTxStepFailHook(func(kind, target string) error {
		if kind == "kind_c" {
			return injected
		}
		return nil
	})
	t.Cleanup(func() { SetTxStepFailHook(nil) })

	entry, err := RunJournaledLocked(context.Background(), dataDir, "故障注入测试", "", steps)
	if err == nil || !strings.Contains(err.Error(), injected.Error()) {
		t.Fatalf("应返回注入错误, got %v", err)
	}
	if entry == nil || entry.Status != "rolled_back" {
		t.Fatalf("journal 状态应为 rolled_back, got %+v", entry)
	}
	joined := strings.Join(order, ",")
	if strings.Contains(joined, "apply:kind_c") {
		t.Fatalf("被注入失败的步骤不应执行真实 Apply: %s", joined)
	}
	want := "apply:kind_a,apply:kind_b,rollback:kind_b,rollback:kind_a"
	if joined != want {
		t.Fatalf("回滚顺序应为严格逆序: got %s want %s", joined, want)
	}
	if entry.Steps[0].RollbackStatus != "rolled_back" || entry.Steps[1].RollbackStatus != "rolled_back" {
		t.Fatalf("前两步应标记 rolled_back: %+v", entry.Steps)
	}
	if entry.Steps[2].Status != "failed" {
		t.Fatalf("注入失败步骤应标记 failed: %+v", entry.Steps[2])
	}

	persisted, lerr := ListJournals(dataDir, 10)
	if lerr != nil || len(persisted) != 1 || persisted[0].Status != "rolled_back" {
		t.Fatalf("磁盘 journal 应记录 rolled_back: %+v err=%v", persisted, lerr)
	}
}

// TestTxStepFailHookNilByDefault 验证未注入时钩子为零值无行为变化。
func TestTxStepFailHookNilByDefault(t *testing.T) {
	SetTxStepFailHook(nil)
	if currentTxStepFailHook() != nil {
		t.Fatal("默认钩子应为 nil")
	}
}
