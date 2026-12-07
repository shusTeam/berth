package core

import (
	"context"
	"encoding/json"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.terminals.list": (*Engine).rpcSshTerminalsList,
	})
}

func (e *Engine) rpcSshTerminalsList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.SSH.ListTerminals(), nil
}
