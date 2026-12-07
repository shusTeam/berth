package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
	"berth/internal/sshbroker"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.tunnel.list":  (*Engine).rpcSshTunnelList,
		"ssh.tunnel.start": (*Engine).rpcSshTunnelStart,
		"ssh.tunnel.stop":  (*Engine).rpcSshTunnelStop,
	})
}

func (e *Engine) rpcSshTunnelList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.SSH.ListTunnels(), nil
}

func (e *Engine) rpcSshTunnelStart(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		HostID     string              `json:"host_id"`
		LocalPort  int                 `json:"local_port"`
		RemoteHost string              `json:"remote_host"`
		RemotePort int                 `json:"remote_port"`
		Label      string              `json:"label"`
		Confirm    safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.StartTunnel(ctx, sshbroker.TunnelSpec{
		HostID:     p.HostID,
		LocalPort:  p.LocalPort,
		RemoteHost: p.RemoteHost,
		RemotePort: p.RemotePort,
		Label:      p.Label,
	}, p.Confirm)
}

func (e *Engine) rpcSshTunnelStop(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID string `json:"id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.SSH.StopTunnel(p.ID); err != nil {
		return nil, err
	}
	return map[string]any{"stopped": p.ID}, nil
}
