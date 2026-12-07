package core

import (
	"context"
	"encoding/json"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.keys.list": (*Engine).rpcSshKeysList,
	})
}

func (e *Engine) rpcSshKeysList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.SSH.ListManagedKeys()
}
