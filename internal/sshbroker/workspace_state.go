package sshbroker

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"

	toml "github.com/pelletier/go-toml/v2"
)

type WorkspaceTabSpec struct {
	TabID       string `toml:"tab_id" json:"tab_id"`
	HostID      string `toml:"host_id" json:"host_id"`
	SplitMode   string `toml:"split_mode,omitempty" json:"split_mode,omitempty"`
	SplitHostID string `toml:"split_host_id,omitempty" json:"split_host_id,omitempty"`
}

type PersistentTunnelSpec struct {
	HostID     string `toml:"host_id" json:"host_id"`
	LocalPort  int    `toml:"local_port" json:"local_port"`
	RemoteHost string `toml:"remote_host,omitempty" json:"remote_host,omitempty"`
	RemotePort int    `toml:"remote_port" json:"remote_port"`
	Label      string `toml:"label,omitempty" json:"label,omitempty"`
}

type SSHWorkspaceState struct {
	Schema            int                    `toml:"schema" json:"schema"`
	Tabs              []WorkspaceTabSpec     `toml:"tabs,omitempty" json:"tabs"`
	ActiveTabID       string                 `toml:"active_tab_id,omitempty" json:"active_tab_id,omitempty"`
	SideOpen          bool                   `toml:"side_open,omitempty" json:"side_open"`
	SideTab           string                 `toml:"side_tab,omitempty" json:"side_tab,omitempty"`
	PersistentTunnels []PersistentTunnelSpec `toml:"persistent_tunnels,omitempty" json:"persistent_tunnels"`
}

func init() {
	safety.RegisterReplayer("ssh_workspace_file", func(_ context.Context, raw json.RawMessage) error {
		return restoreSSHFileBackup(raw)
	})
}

func (m *Manager) workspaceFilePath() string {
	return filepath.Join(m.dataDir, "managed", "ssh-workspace.toml")
}

func (m *Manager) GetWorkspaceState() (SSHWorkspaceState, error) {
	raw, err := os.ReadFile(m.workspaceFilePath())
	if os.IsNotExist(err) {
		return SSHWorkspaceState{
			Schema:            1,
			Tabs:              []WorkspaceTabSpec{},
			SideOpen:          true,
			SideTab:           "ops",
			PersistentTunnels: []PersistentTunnelSpec{},
		}, nil
	}
	if err != nil {
		return SSHWorkspaceState{}, err
	}
	var doc SSHWorkspaceState
	dec := toml.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&doc); err != nil {
		return SSHWorkspaceState{}, err
	}
	if doc.Tabs == nil {
		doc.Tabs = []WorkspaceTabSpec{}
	}
	if doc.PersistentTunnels == nil {
		doc.PersistentTunnels = []PersistentTunnelSpec{}
	}
	return doc, nil
}

func (m *Manager) SaveWorkspaceState(ctx context.Context, state SSHWorkspaceState, tok safety.ConfirmToken) (SSHWorkspaceState, error) {
	if err := safety.RequireConfirmed(tok, "保存 SSH 工作台会话布局"); err != nil {
		return SSHWorkspaceState{}, err
	}
	state.Schema = 1
	raw, err := toml.Marshal(state)
	if err != nil {
		return SSHWorkspaceState{}, err
	}
	dst := m.workspaceFilePath()
	prev, rErr := os.ReadFile(dst)
	payload := sshFileBackupPayload{Path: dst, Existed: rErr == nil}
	if rErr == nil {
		payload.BeforeBase64 = base64.StdEncoding.EncodeToString(prev)
	}
	_, err = safety.RunJournaled(ctx, m.dataDir, "保存 SSH 工作台状态", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "ssh_workspace_file",
		Target:  dst,
		Summary: "保存 SSH 工作台标签与常驻隧道配置",
		Payload: payload,
		Apply: func(context.Context) error {
			if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
				return err
			}
			return safety.WriteFileAtomic(dst, raw, 0o600)
		},
		Rollback: func(context.Context) error {
			if rErr != nil {
				if rmErr := os.Remove(dst); rmErr != nil && !os.IsNotExist(rmErr) {
					return rmErr
				}
				return nil
			}
			return safety.WriteFileAtomic(dst, prev, 0o600)
		},
	}})
	return state, err
}

// RestorePersistentTunnels re-establishes saved persistent local port-forwarding rules on daemon boot or wake.
func (m *Manager) RestorePersistentTunnels(ctx context.Context) {
	ws, err := m.GetWorkspaceState()
	if err != nil || len(ws.PersistentTunnels) == 0 {
		return
	}
	existing := m.ListTunnels()
	activePorts := map[int]bool{}
	for _, t := range existing {
		activePorts[t.LocalPort] = true
	}
	for _, pt := range ws.PersistentTunnels {
		if pt.RemotePort <= 0 || (pt.LocalPort > 0 && activePorts[pt.LocalPort]) {
			continue
		}
		rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		_, _ = m.StartTunnel(rctx, TunnelSpec{
			HostID:     pt.HostID,
			LocalPort:  pt.LocalPort,
			RemoteHost: pt.RemoteHost,
			RemotePort: pt.RemotePort,
			Label:      pt.Label,
		}, safety.ConfirmToken{Confirmed: true})
		cancel()
	}
}
