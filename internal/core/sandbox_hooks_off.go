//go:build !berth_sandbox

package core

import (
	"context"
	"encoding/json"
)

const sandboxBuild = false

func (e *Engine) dispatchSandboxRPC(_ context.Context, _ string, _ json.RawMessage) (any, bool, error) {
	return nil, false, nil
}
