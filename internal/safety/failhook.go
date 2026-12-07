package safety

import (
	"fmt"
	"strings"
	"sync"
)

// ReplayerFailHook builds an injector for a known journal kind. An empty kind disables injection.
func ReplayerFailHook(kind string) (TxStepFailHook, error) {
	kind = strings.TrimSpace(kind)
	if kind == "" {
		return nil, nil
	}
	if !HasReplayer(kind) {
		return nil, fmt.Errorf("BERTH_SANDBOX_FAIL_STEP 未注册步骤 %q，可选步骤: %s", kind, strings.Join(RegisteredReplayerKinds(), ", "))
	}
	return func(step, target string) error {
		if step == kind {
			return fmt.Errorf("沙箱故障注入: 步骤 %s (%s) 按 BERTH_SANDBOX_FAIL_STEP 强制失败", step, target)
		}
		return nil
	}, nil
}

// TxStepFailHook 事务步骤故障注入钩子：在步骤执行前按 kind/target 判定，
// 返回非 nil 错误时该步骤按执行失败处理（跳过真实 Apply），触发逆序回滚。
// 默认 nil，正式构建无行为变化；仅供沙箱环境与测试做中途失败故障注入。
type TxStepFailHook func(kind, target string) error

var txStepFailHookState struct {
	sync.RWMutex
	fn TxStepFailHook
}

func SetTxStepFailHook(fn TxStepFailHook) {
	txStepFailHookState.Lock()
	defer txStepFailHookState.Unlock()
	txStepFailHookState.fn = fn
}

func currentTxStepFailHook() TxStepFailHook {
	txStepFailHookState.RLock()
	defer txStepFailHookState.RUnlock()
	return txStepFailHookState.fn
}
