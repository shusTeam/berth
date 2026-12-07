package core

import (
	"context"
	"encoding/json"
	"strings"

	"berth/internal/safety"
	"berth/internal/sshbroker"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.list":          (*Engine).rpcSshList,
		"ssh.save":          (*Engine).rpcSshSave,
		"ssh.delete":        (*Engine).rpcSshDelete,
		"ssh.test":          (*Engine).rpcSshTest,
		"ssh.exec":          (*Engine).rpcSshExec,
		"ssh.pool_stats":    (*Engine).rpcSshPoolStats,
		"ssh.inspect":       (*Engine).rpcSshInspect,
		"ssh.probe":         (*Engine).rpcSshProbe,
		"ssh.probes":        (*Engine).rpcSshProbes,
		"ssh.discover":      (*Engine).rpcSshDiscover,
		"ssh.import_config": (*Engine).rpcSshImportConfig,
		"ssh.note":          (*Engine).rpcSshNote,
		"ssh.trust":         (*Engine).rpcSshTrust,
		"ssh.deploy_key":    (*Engine).rpcSshDeployKey,
		"ssh.push_run":      (*Engine).rpcSshPushRun,
	})
}

func (e *Engine) rpcSshList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.SSH.List()
}

func (e *Engine) rpcSshSave(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Host    sshbroker.HostEntry `json:"host"`
		Secret  string              `json:"secret"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	saved, err := e.SSH.SaveHost(ctx, p.Host, p.Secret, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("ssh")
	}
	return saved, err
}

func (e *Engine) rpcSshDelete(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string              `json:"id"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.SSH.DeleteHost(ctx, p.ID, p.Confirm); err != nil {
		return nil, err
	}
	if e.Sampler != nil {
		e.Sampler.Invalidate("ssh")
	}
	return map[string]any{"deleted": p.ID}, nil
}

func (e *Engine) rpcSshTest(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID string `json:"id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.TestConnection(ctx, p.ID)
}

func (e *Engine) rpcSshExec(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Host            string              `json:"host"`
		Command         string              `json:"command"`
		Async           bool                `json:"async"`
		Stateful        bool                `json:"stateful"`
		RequestApproval bool                `json:"request_approval"`
		Reason          string              `json:"reason"`
		Confirm         safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.ExecSSHCommand(ctx, p.Host, p.Command, p.Async, p.Stateful, p.RequestApproval, p.Reason, p.Confirm)
}

func (e *Engine) rpcSshPoolStats(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.SSH.Stats(), nil
}

func (e *Engine) rpcSshInspect(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID    string `json:"id"`
		Probe bool   `json:"probe"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if p.Probe {
		_, _ = e.SSH.ProbeHost(ctx, p.ID)
	}
	return e.SSH.Inspect(p.ID)
}

func (e *Engine) rpcSshProbe(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID  string `json:"id"`
		All bool   `json:"all"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if p.All || strings.TrimSpace(p.ID) == "" {
		return e.SSH.ProbeDueHosts(ctx, 0, false), nil
	}
	return e.SSH.ProbeHost(ctx, p.ID)
}

func (e *Engine) rpcSshProbes(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.SSH.CachedProbes(), nil
}

func (e *Engine) rpcSshDiscover(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.SSH.DiscoverConfigHosts()
}

func (e *Engine) rpcSshImportConfig(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Alias   string              `json:"alias"`
		All     bool                `json:"all"`
		EnvTag  string              `json:"env_tag"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	saved, err := e.SSH.ImportConfigHosts(ctx, p.Alias, p.All, p.EnvTag, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("ssh")
	}
	return saved, err
}

func (e *Engine) rpcSshNote(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string              `json:"id"`
		Note    string              `json:"note"`
		Append  bool                `json:"append"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	saved, err := e.SSH.UpdateNote(ctx, p.ID, p.Note, p.Append, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("ssh")
	}
	return saved, err
}

func (e *Engine) rpcSshTrust(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string              `json:"id"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.SSH.TrustHostKey(ctx, p.ID, p.Confirm); err != nil {
		return nil, err
	}
	return map[string]any{"trusted": p.ID}, nil
}

func (e *Engine) rpcSshDeployKey(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string              `json:"id"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	saved, err := e.SSH.GenerateAndDeployEd25519(ctx, p.ID, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("ssh")
	}
	return saved, err
}

func (e *Engine) rpcSshPushRun(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID          string              `json:"id"`
		LocalPath   string              `json:"local_path"`
		RemoteDest  string              `json:"remote_dest"`
		PostCommand string              `json:"post_command"`
		Confirm     safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.PushAndRunRemoteScript(ctx, p.ID, p.LocalPath, p.RemoteDest, p.PostCommand, p.Confirm)
}
