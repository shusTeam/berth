package core

import (
	"context"
	"encoding/json"
	"os"

	"berth/internal/buildinfo"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ping":    (*Engine).rpcPing,
		"version": (*Engine).rpcPing,
	})
}

func (e *Engine) rpcPing(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	ep := ""
	if e.IPCServer != nil {
		ep = e.IPCServer.Endpoint()
	}
	exePath, binHash := SelfBinaryIdentity()
	return map[string]any{
		"version":       buildinfo.Version,
		"commit":        buildinfo.Commit,
		"data_dir":      e.DataDir,
		"ipc_endpoint":  ep,
		"pid":           os.Getpid(),
		"exe_path":      exePath,
		"binary_sha256": binHash,
	}, nil
}
