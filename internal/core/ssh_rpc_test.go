package core

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestDispatchRPCNewSSHMethodsAreRegistered(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)

	eng, err := NewEngine(EngineOptions{DataDir: dataDir, HomeDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	defer eng.Close()

	readOnlyMethods := []string{
		"ssh.tunnel.list",
		"ssh.keys.list",
		"ssh.known_hosts.list",
	}
	for _, m := range readOnlyMethods {
		res, dErr := eng.dispatchRPC(ctx, m, json.RawMessage(`{}`))
		if dErr != nil {
			t.Fatalf("dispatchRPC(%s) unexpected error: %v", m, dErr)
		}
		if res == nil {
			t.Fatalf("dispatchRPC(%s) returned nil", m)
		}
	}

	// Ensure write/host methods are routed to handlers (not "未知 IPC 方法")
	routedMethods := []string{
		"ssh.sftp.mkdir",
		"ssh.sftp.rename",
		"ssh.sftp.remove",
		"ssh.sftp.chmod",
		"ssh.push_run",
		"ssh.harden.suggest_port",
		"ssh.harden.apply",
		"ssh.harden.finalize",
		"ssh.harden.revert",
		"ssh.sudo.save",
		"ssh.tunnel.start",
		"ssh.tunnel.stop",
		"ssh.known_hosts.remove",
	}
	for _, m := range routedMethods {
		_, dErr := eng.dispatchRPC(ctx, m, json.RawMessage(`{}`))
		if dErr != nil && strings.Contains(dErr.Error(), "未知 IPC 方法") {
			t.Fatalf("method %s was NOT registered in dispatchRPC!", m)
		}
	}
}

func TestDispatchRPCGitHubWorktreeAndActivityClassification(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)

	eng, err := NewEngine(EngineOptions{DataDir: dataDir, HomeDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	defer eng.Close()

	for _, m := range []string{
		"github.readme",
		"worktree.list",
		"worktree.create",
		"worktree.remove",
		"worktree.detach",
		"worktree.prune",
	} {
		_, dErr := eng.dispatchRPC(ctx, m, json.RawMessage(`{}`))
		if dErr != nil && strings.Contains(dErr.Error(), "未知 IPC 方法") {
			t.Fatalf("method %s was NOT registered in dispatchRPC!", m)
		}
	}

	if got := activityCategory("config.import_rules", nil); got != "config" {
		t.Fatalf("expected config category for config.import_rules, got %q", got)
	}
	if got := activityTitle("config.import_rules"); got != "导入环境规则" {
		t.Fatalf("expected Chinese title for config.import_rules, got %q", got)
	}
	if got := activityCategory("worktree.list", nil); got != "" {
		t.Fatalf("read-only worktree.list must not create an activity category, got %q", got)
	}
	for _, m := range []string{"worktree.create", "worktree.remove", "worktree.detach", "worktree.prune", "github.repo.mutate"} {
		if got := activityCategory(m, nil); got != "git" {
			t.Fatalf("expected git category for %s, got %q", m, got)
		}
	}
}
