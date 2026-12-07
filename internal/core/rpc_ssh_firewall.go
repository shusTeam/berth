package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.firewall.inspect": (*Engine).rpcSshFirewallInspect,
		"ssh.firewall.apply":   (*Engine).rpcSshFirewallApply,
	})
}

func (e *Engine) rpcSshFirewallInspect(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID string `json:"id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.InspectRemoteFirewall(ctx, p.ID)
}

func (e *Engine) rpcSshFirewallApply(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID              string              `json:"id"`
		Op              string              `json:"op"`
		PortSpec        string              `json:"port_spec"`
		Proto           string              `json:"proto"`
		SourceIP        string              `json:"source_ip"`
		RuleNum         int                 `json:"rule_num"`
		ExpectedAction  string              `json:"expected_action"`
		ExpectedRawRule string              `json:"expected_raw_rule"`
		Confirm         safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ApplyFirewallRule(ctx, p.ID, p.Op, p.PortSpec, p.Proto, p.SourceIP, p.RuleNum, p.ExpectedAction, p.ExpectedRawRule, p.Confirm)
}
