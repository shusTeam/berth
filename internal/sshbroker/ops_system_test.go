package sshbroker

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"berth/internal/safety"
	"berth/internal/sshbroker/sshtest"
	"berth/internal/telemetry"
)

func setupScriptedSystemHost(t *testing.T, replyFn func(cmd string) (string, uint32)) (*Manager, HostView, func()) {
	t.Helper()
	host, port, stop := startScriptedSSHServer(t, "pass123", replyFn)
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		stop()
		t.Fatal(err)
	}
	mgr := NewManager(dataDir, tel, &memSecretStore{})
	saved, err := mgr.SaveHost(context.Background(), HostEntry{
		Name:     "sys-test",
		Host:     host,
		Port:     port,
		User:     "root",
		AuthMode: "password",
		EnvTag:   "dev",
	}, "pass123", safety.ConfirmToken{Confirmed: true})
	if err != nil {
		mgr.Close()
		_ = tel.Shutdown(context.Background())
		stop()
		t.Fatalf("SaveHost: %v", err)
	}
	res, err := mgr.TestConnection(context.Background(), saved.ID)
	if err != nil || res.HostKey == nil {
		mgr.Close()
		_ = tel.Shutdown(context.Background())
		stop()
		t.Fatalf("TestConnection: %v (%+v)", err, res)
	}
	if err := mgr.TrustHostKey(context.Background(), saved.ID, safety.ConfirmToken{
		Confirmed:  true,
		PlanID:     res.HostKey.PlanID,
		PlanDigest: res.HostKey.PlanDigest,
	}); err != nil {
		mgr.Close()
		_ = tel.Shutdown(context.Background())
		stop()
		t.Fatalf("TrustHostKey: %v", err)
	}
	return mgr, saved, func() {
		mgr.Close()
		_ = tel.Shutdown(context.Background())
		stop()
	}
}

func TestListRemoteProcessesLimitClampAndParsing(t *testing.T) {
	if got := ListRemoteProcessesLimitClamp(0); got != 45 {
		t.Fatalf("expected default limit 45, got %d", got)
	}
	if got := ListRemoteProcessesLimitClamp(999); got != 200 {
		t.Fatalf("expected max limit 200, got %d", got)
	}

	var seenCmd string
	mgr, h, cleanup := setupScriptedSystemHost(t, func(cmd string) (string, uint32) {
		seenCmd = cmd
		return "123 www 12.5 3.1 20480 01:23:45 nginx nginx -g daemon off;\n", 0
	})
	defer cleanup()

	rows, err := mgr.ListRemoteProcesses(context.Background(), h.ID, "mem", 300)
	if err != nil {
		t.Fatalf("ListRemoteProcesses: %v", err)
	}
	if !strings.Contains(seenCmd, "--sort=-%mem") || !strings.Contains(seenCmd, "head -n 200") {
		t.Fatalf("unexpected process query cmd: %s", seenCmd)
	}
	if len(rows) != 1 || rows[0].PID != 123 || rows[0].Name != "nginx" {
		t.Fatalf("unexpected parsed processes: %+v", rows)
	}
}

func TestApplyFirewallRuleUFWSourceIPAndDeleteShiftGuard(t *testing.T) {
	var mu sync.Mutex
	var cmds []string
	inspectCalls := 0
	var sshPort int

	mgr, h, cleanup := setupScriptedSystemHost(t, func(cmd string) (string, uint32) {
		mu.Lock()
		cmds = append(cmds, cmd)
		mu.Unlock()
		if strings.Contains(cmd, "BACKEND=ufw") {
			inspectCalls++
			if inspectCalls <= 2 {
				return fmt.Sprintf("BACKEND=ufw\nStatus: active\n[ 1] 8080/tcp ALLOW IN Anywhere\n[ 2] %d/tcp ALLOW IN Anywhere\n", sshPort), 0
			}
			// Simulate rule numbering shift before live delete verification: rule 1 is now SSH!
			return fmt.Sprintf("BACKEND=ufw\nStatus: active\n[ 1] %d/tcp ALLOW IN Anywhere\n", sshPort), 0
		}
		if strings.Contains(cmd, "SSH_CLIENT") {
			return "10.0.0.5", 0
		}
		return "Rule added\n", 0
	})
	sshPort = h.Port
	defer cleanup()

	if _, err := mgr.ApplyFirewallRule(context.Background(), h.ID, "allow", "8080", "tcp", "10.0.0.1; id", 0, "", "", safety.ConfirmToken{Confirmed: true}); err == nil {
		t.Fatalf("expected invalid source_ip with shell injection to fail")
	}

	ov, err := mgr.ApplyFirewallRule(context.Background(), h.ID, "allow", "8080", "tcp", "10.0.0.0/24", 0, "", "", safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("ApplyFirewallRule allow with source_ip failed: %v", err)
	}
	if ov.Backend != "ufw" {
		t.Fatalf("expected ufw backend, got %+v", ov)
	}
	mu.Lock()
	joined := strings.Join(cmds, "\n")
	mu.Unlock()
	if !strings.Contains(joined, "sudo ufw allow from '10.0.0.0/24' to any port '8080' proto tcp") {
		t.Fatalf("expected ufw source-ip allow rule, got cmds:\n%s", joined)
	}

	// Lockout guard when denying a port range spanning SSH port with SSH_CLIENT matching source CIDR
	if _, err := mgr.ApplyFirewallRule(context.Background(), h.ID, "deny", fmt.Sprintf("%d:%d", h.Port-1, h.Port+1), "tcp", "10.0.0.0/24", 0, "", "", safety.ConfirmToken{Confirmed: true}); err == nil || !strings.Contains(err.Error(), "SSH") {
		t.Fatalf("expected SSH lockout error when denying range covering SSH port, got %v", err)
	}

	// Live re-verification guard before `ufw delete`: rule 1 shifted to SSH port -> must block!
	_, delErr := mgr.ApplyFirewallRule(context.Background(), h.ID, "delete", "", "tcp", "", 1, "", "", safety.ConfirmToken{Confirmed: true})
	if delErr == nil || !strings.Contains(delErr.Error(), "SSH") {
		t.Fatalf("expected live ufw rule shift guard to block deleting SSH rule 1, got %v", delErr)
	}
}

func TestApplyFirewallRuleFirewalldDenyUsesRichRuleNotRemovePort(t *testing.T) {
	var cmds []string
	richAdded := false
	var sshPort int

	mgr, h, cleanup := setupScriptedSystemHost(t, func(cmd string) (string, uint32) {
		cmds = append(cmds, cmd)
		if strings.Contains(cmd, "BACKEND=ufw") {
			if richAdded {
				return fmt.Sprintf("BACKEND=firewalld\nSTATE=running\n%d/tcp\nRICH_RULES_BEGIN\nrule family=\"ipv4\" source address=\"192.168.10.5\" port protocol=\"tcp\" port=\"6379\" reject\n", sshPort), 0
			}
			return fmt.Sprintf("BACKEND=firewalld\nSTATE=running\n%d/tcp\nRICH_RULES_BEGIN\n", sshPort), 0
		}
		if strings.Contains(cmd, "--add-rich-rule=") {
			richAdded = true
		}
		return "success\n", 0
	})
	sshPort = h.Port
	defer cleanup()

	ov, err := mgr.ApplyFirewallRule(context.Background(), h.ID, "deny", "6379", "tcp", "192.168.10.5", 0, "", "", safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("firewalld deny failed: %v", err)
	}
	joined := strings.Join(cmds, "\n")
	if strings.Contains(joined, "--remove-port=6379") {
		t.Fatalf("firewalld deny MUST NOT use --remove-port, got cmds:\n%s", joined)
	}
	if !strings.Contains(joined, "--add-rich-rule=") || !strings.Contains(joined, "reject") {
		t.Fatalf("expected firewalld rich-rule reject, got cmds:\n%s", joined)
	}
	if len(ov.Rules) != 2 || ov.Rules[1].Action != "DENY" || ov.Rules[1].From != "192.168.10.5" || ov.Rules[1].Target != "6379/tcp" {
		t.Fatalf("expected parsed DENY rich-rule in overview, got %+v", ov.Rules)
	}

	// Range delete spanning active SSH port must be blocked on firewalld as well
	if _, err := mgr.ApplyFirewallRule(context.Background(), h.ID, "delete", fmt.Sprintf("%d:%d/tcp", h.Port-1, h.Port+1), "tcp", "", 0, "", "", safety.ConfirmToken{Confirmed: true}); err == nil || !strings.Contains(err.Error(), "SSH") {
		t.Fatalf("expected range delete blocking SSH port on firewalld, got %v", err)
	}
}

func TestNonProdSSHExecRequiresConfirmationOrSessionApproval(t *testing.T) {
	ctx := context.Background()
	mgr, h, cleanup := setupScriptedSystemHost(t, func(cmd string) (string, uint32) {
		return "ok\n", 0
	})
	defer cleanup()

	if _, err := mgr.Exec(ctx, h.ID, "uname -a", safety.ConfirmToken{}); err == nil {
		t.Fatalf("expected unconfirmed Exec on non-prod dev host to be rejected")
	}
	if _, err := mgr.OpenTerminal(ctx, h.ID, 80, 24, safety.ConfirmToken{}, nil, nil); err == nil {
		t.Fatalf("expected unconfirmed OpenTerminal on non-prod dev host to be rejected")
	}
	if _, err := mgr.ExecStateful(ctx, h.ID, "pwd", safety.ConfirmToken{}); err == nil {
		t.Fatalf("expected unconfirmed ExecStateful on non-prod dev host to be rejected")
	}

	if _, err := mgr.GrantSessionApproval(5, "host:"+h.ID, safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatalf("GrantSessionApproval: %v", err)
	}
	res, err := mgr.Exec(ctx, h.ID, "uname -a", safety.ConfirmToken{})
	if err != nil || strings.TrimSpace(res.Output) != "ok" {
		t.Fatalf("expected session-approved Exec to succeed without per-call token, res=%+v err=%v", res, err)
	}
}

func setupSSHTestSystemHost(t *testing.T, handler func(cmd string, stdin string) (string, uint32)) (*Manager, HostView, *sshtest.Server, func()) {
	t.Helper()
	srv, err := sshtest.Start(sshtest.Config{
		AcceptPassword: "pass123",
		ExecHandler:    handler,
	})
	if err != nil {
		t.Fatalf("sshtest.Start: %v", err)
	}
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		_ = srv.Close()
		t.Fatal(err)
	}
	mgr := NewManager(dataDir, tel, &memSecretStore{})
	trustMockHost(t, mgr, srv.Host, srv.Port)
	saved, err := mgr.SaveHost(context.Background(), HostEntry{
		Name:     "sshtest-fw",
		Host:     srv.Host,
		Port:     srv.Port,
		User:     "root",
		AuthMode: "password",
		EnvTag:   "dev",
	}, "pass123", safety.ConfirmToken{Confirmed: true})
	if err != nil {
		mgr.Close()
		_ = tel.Shutdown(context.Background())
		_ = srv.Close()
		t.Fatalf("SaveHost: %v", err)
	}
	return mgr, saved, srv, func() {
		mgr.Close()
		_ = tel.Shutdown(context.Background())
		_ = srv.Close()
	}
}

func assertFirewallRuleChangedError(t *testing.T, err error) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected firewall_rule_changed error, got nil")
	}
	var ce *safety.CodedError
	if !errors.As(err, &ce) || ce.Reason != "firewall_rule_changed" {
		t.Fatalf("expected CodedError reason firewall_rule_changed, got %T: %v", err, err)
	}
}

func TestApplyFirewallRuleDeleteIdentityVerificationWithSSHTest(t *testing.T) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}

	t.Run("ufw rejects mismatched portSpec or sourceIP without issuing delete", func(t *testing.T) {
		var sshPort int
		mgr, h, srv, cleanup := setupSSHTestSystemHost(t, func(cmd string, _ string) (string, uint32) {
			if strings.Contains(cmd, "BACKEND=ufw") {
				return fmt.Sprintf("BACKEND=ufw\nStatus: active\n[ 1] 8080/tcp ALLOW IN 10.0.0.5\n[ 2] 9090/tcp ALLOW IN Anywhere\n[ 3] %d/tcp ALLOW IN Anywhere\n", sshPort), 0
			}
			return "Rule deleted\n", 0
		})
		sshPort = h.Port
		defer cleanup()

		// Wrong portSpec for rule 1
		_, err := mgr.ApplyFirewallRule(ctx, h.ID, "delete", "443/tcp", "tcp", "", 1, "", "", tok)
		assertFirewallRuleChangedError(t, err)

		// Wrong protocol for rule 1
		_, err = mgr.ApplyFirewallRule(ctx, h.ID, "delete", "8080/udp", "udp", "", 1, "", "", tok)
		assertFirewallRuleChangedError(t, err)

		// Wrong sourceIP for rule 1 (10.0.0.9 vs 10.0.0.5)
		_, err = mgr.ApplyFirewallRule(ctx, h.ID, "delete", "8080/tcp", "tcp", "10.0.0.9", 1, "", "", tok)
		assertFirewallRuleChangedError(t, err)

		// Non-Anywhere sourceIP passed for Anywhere rule 2
		_, err = mgr.ApplyFirewallRule(ctx, h.ID, "delete", "9090/tcp", "tcp", "10.0.0.5", 2, "", "", tok)
		assertFirewallRuleChangedError(t, err)

		// Anywhere sourceIP passed for IP-scoped rule 1
		_, err = mgr.ApplyFirewallRule(ctx, h.ID, "delete", "8080/tcp", "tcp", "Anywhere", 1, "", "", tok)
		assertFirewallRuleChangedError(t, err)

		for _, c := range srv.RecordedCmds() {
			if strings.Contains(c, "--force delete") {
				t.Fatalf("expected zero ufw delete commands after mismatches, got %q", c)
			}
		}

		// Matching portSpec and sourceIP deletes rule 1 cleanly.
		if _, err := mgr.ApplyFirewallRule(ctx, h.ID, "delete", "8080/tcp", "tcp", "10.0.0.5", 1, "", "", tok); err != nil {
			t.Fatalf("expected matching ufw delete to succeed, got %v", err)
		}
		foundDelete := false
		for _, c := range srv.RecordedCmds() {
			if strings.Contains(c, "sudo ufw --force delete 1") {
				foundDelete = true
				break
			}
		}
		if !foundDelete {
			t.Fatalf("expected ufw --force delete 1 command, got %v", srv.RecordedCmds())
		}
	})

	t.Run("firewalld live inspects and rejects mismatched portSpec or sourceIP without issuing remove", func(t *testing.T) {
		var sshPort int
		mgr, h, srv, cleanup := setupSSHTestSystemHost(t, func(cmd string, _ string) (string, uint32) {
			if strings.Contains(cmd, "BACKEND=ufw") {
				return fmt.Sprintf("BACKEND=firewalld\nSTATE=running\n%d/tcp 30000-30010/tcp\nRICH_RULES_BEGIN\nrule family=\"ipv4\" source address=\"192.168.1.50\" port protocol=\"tcp\" port=\"6379\" reject\n", sshPort), 0
			}
			return "success\n", 0
		})
		sshPort = h.Port
		defer cleanup()

		// Rule 2 is 30000:30010/tcp Anywhere; Rule 3 is 6379/tcp DENY 192.168.1.50.
		_, err := mgr.ApplyFirewallRule(ctx, h.ID, "delete", "8080/tcp", "tcp", "", 2, "", "", tok)
		assertFirewallRuleChangedError(t, err)

		_, err = mgr.ApplyFirewallRule(ctx, h.ID, "delete", "6379/tcp", "tcp", "192.168.1.99", 3, "", "", tok)
		assertFirewallRuleChangedError(t, err)

		_, err = mgr.ApplyFirewallRule(ctx, h.ID, "delete", "6379/tcp", "tcp", "Anywhere", 3, "", "", tok)
		assertFirewallRuleChangedError(t, err)

		for _, c := range srv.RecordedCmds() {
			if strings.Contains(c, "--remove-port") || strings.Contains(c, "--remove-rich-rule") {
				t.Fatalf("expected zero firewalld remove commands after mismatches, got %q", c)
			}
		}

		// Normalized range '-' vs ':' and 'Anywhere' matches rule 2.
		if _, err := mgr.ApplyFirewallRule(ctx, h.ID, "delete", "30000-30010/tcp", "tcp", "Anywhere", 2, "", "", tok); err != nil {
			t.Fatalf("expected normalized firewalld delete for rule 2 to succeed, got %v", err)
		}
		// Matching rule 3 constructs rich-rule removal from verified rule spec.
		if _, err := mgr.ApplyFirewallRule(ctx, h.ID, "delete", "6379", "tcp", "192.168.1.50", 3, "", "", tok); err != nil {
			t.Fatalf("expected matching firewalld rich-rule delete for rule 3 to succeed, got %v", err)
		}

		joined := strings.Join(srv.RecordedCmds(), "\n")
		if !strings.Contains(joined, "--remove-port='30000-30010/tcp'") {
			t.Fatalf("expected --remove-port='30000-30010/tcp', got:\n%s", joined)
		}
		if !strings.Contains(joined, `--remove-rich-rule='rule family="ipv4" source address="192.168.1.50" port protocol="tcp" port="6379" reject'`) {
			t.Fatalf("expected --remove-rich-rule for rule 3, got:\n%s", joined)
		}
	})
}

func TestListRemoteProcessesStartIDAndAtomicKill(t *testing.T) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}

	t.Run("parses StartID prefix and fails closed when ps fails", func(t *testing.T) {
		var cmds []string
		var mu sync.Mutex
		mgr, h, _, cleanup := setupSSHTestSystemHost(t, func(cmd string, _ string) (string, uint32) {
			mu.Lock()
			cmds = append(cmds, cmd)
			mu.Unlock()
			if strings.Contains(cmd, "ps -eo") {
				return "__BERTH_PROC__\t55123\t4321 app 4.2 1.1 32768 00:10:00 worker worker --port 8080\n", 0
			}
			// Simulate ps failure / missing PID inside single atomic kill command.
			return "BERTH_KILL_STATUS=missing\n", 65
		})
		defer cleanup()

		rows, err := mgr.ListRemoteProcesses(ctx, h.ID, "cpu", 10)
		if err != nil {
			t.Fatalf("ListRemoteProcesses: %v", err)
		}
		if len(rows) != 1 || rows[0].StartID != "55123" || rows[0].PID != 4321 || rows[0].Name != "worker" {
			t.Fatalf("expected StartID=55123 for worker, got %+v", rows)
		}

		if _, err := mgr.KillRemoteProcess(ctx, h.ID, 4321, "TERM", "55123", "worker", tok); err == nil {
			t.Fatalf("expected KillRemoteProcess to fail closed when atomic ps inspection reports missing")
		}
		mu.Lock()
		killInvocations := 0
		for _, c := range cmds {
			if strings.Contains(c, "kill -s") {
				killInvocations++
			}
		}
		mu.Unlock()
		if killInvocations != 1 {
			t.Fatalf("expected exactly 1 single atomic shell invocation for verification+kill, got %d", killInvocations)
		}
	})

	t.Run("sshtest atomic kill rejects protected, mismatch, missing, and succeeds on match", func(t *testing.T) {
		mgr, h, srv, cleanup := setupSSHTestSystemHost(t, nil)
		defer cleanup()

		rows, err := mgr.ListRemoteProcesses(ctx, h.ID, "cpu", 20)
		if err != nil || len(rows) < 3 {
			t.Fatalf("ListRemoteProcesses via sshtest failed: rows=%+v err=%v", rows, err)
		}
		var nodeRow *RemoteProcessItem
		for i := range rows {
			if rows[i].PID == 1234 {
				nodeRow = &rows[i]
				break
			}
		}
		if nodeRow == nil || nodeRow.StartID != "42100" || nodeRow.Name != "node" {
			t.Fatalf("expected node pid=1234 start_id=42100 from sshtest, got %+v", rows)
		}

		// Protected daemon sshd (pid 42) must be blocked.
		if _, err := mgr.KillRemoteProcess(ctx, h.ID, 42, "TERM", "", "", tok); err == nil {
			t.Fatalf("expected sshd (pid 42) to be blocked")
		} else {
			var ce *safety.CodedError
			if !errors.As(err, &ce) || ce.Reason != "ssh_protected_process" {
				t.Fatalf("expected ssh_protected_process, got %T: %v", err, err)
			}
		}

		// Wrong expectedComm must be blocked as ssh_process_changed.
		if _, err := mgr.KillRemoteProcess(ctx, h.ID, 1234, "TERM", "42100", "python", tok); err == nil {
			t.Fatalf("expected mismatched expectedComm to be blocked")
		} else {
			var ce *safety.CodedError
			if !errors.As(err, &ce) || ce.Reason != "ssh_process_changed" {
				t.Fatalf("expected ssh_process_changed, got %T: %v", err, err)
			}
		}

		// Wrong expectedStartID must be blocked as ssh_process_changed.
		if _, err := mgr.KillRemoteProcess(ctx, h.ID, 1234, "TERM", "99999", "node", tok); err == nil {
			t.Fatalf("expected mismatched expectedStartID to be blocked")
		} else {
			var ce *safety.CodedError
			if !errors.As(err, &ce) || ce.Reason != "ssh_process_changed" {
				t.Fatalf("expected ssh_process_changed, got %T: %v", err, err)
			}
		}

		// Missing PID must fail closed.
		if _, err := mgr.KillRemoteProcess(ctx, h.ID, 98765, "TERM", "", "", tok); err == nil {
			t.Fatalf("expected missing PID to fail closed")
		}

		// Matching expectedStartID and expectedComm succeeds in one atomic invocation.
		res, err := mgr.KillRemoteProcess(ctx, h.ID, 1234, "KILL", nodeRow.StartID, nodeRow.Name, tok)
		if err != nil || res.ExitCode != 0 {
			t.Fatalf("expected verified KillRemoteProcess to succeed, got res=%+v err=%v", res, err)
		}
		_ = srv
	})

	t.Run("firewall exact raw_rule verify and drop rich-rule preservation", func(t *testing.T) {
		var sshPort int
		dropRich := `rule family="ipv6" source address="2001:db8::/32" port protocol="tcp" port="8443" drop`
		mgr, h, srv, cleanup := setupSSHTestSystemHost(t, func(cmd string, _ string) (string, uint32) {
			if strings.Contains(cmd, "BACKEND=ufw") {
				return fmt.Sprintf("BACKEND=firewalld\nSTATE=running\n%d/tcp\nRICH_RULES_BEGIN\n%s\n", sshPort, dropRich), 0
			}
			return "success\n", 0
		})
		sshPort = h.Port
		defer cleanup()

		ov, err := mgr.InspectRemoteFirewall(ctx, h.ID)
		if err != nil || len(ov.Rules) != 2 {
			t.Fatalf("InspectRemoteFirewall failed: %+v err=%v", ov, err)
		}
		if ov.Rules[0].RawRule != fmt.Sprintf("port:%d/tcp", sshPort) {
			t.Fatalf("expected port: RawRule for port entry, got %q", ov.Rules[0].RawRule)
		}
		if ov.Rules[1].RawRule != dropRich || ov.Rules[1].Action != "DENY" {
			t.Fatalf("expected exact drop rich-rule RawRule, got %+v", ov.Rules[1])
		}

		// Wrong expectedAction or expectedRawRule rejects cleanly without calling remove.
		_, err = mgr.ApplyFirewallRule(ctx, h.ID, "delete", "", "", "", ov.Rules[1].Number, "ALLOW", dropRich, tok)
		assertFirewallRuleChangedError(t, err)
		_, err = mgr.ApplyFirewallRule(ctx, h.ID, "delete", "", "", "", ov.Rules[1].Number, "DENY", "rule wrong", tok)
		assertFirewallRuleChangedError(t, err)
		for _, c := range srv.RecordedCmds() {
			if strings.Contains(c, "--remove-rich-rule") {
				t.Fatalf("expected zero --remove-rich-rule on mismatch, got %q", c)
			}
		}

		// Exact match deletes preserving drop & ipv6 verbatim from RawRule.
		if _, err := mgr.ApplyFirewallRule(ctx, h.ID, "delete", "", "", "", ov.Rules[1].Number, "DENY", dropRich, tok); err != nil {
			t.Fatalf("expected exact drop rich-rule delete to succeed, got %v", err)
		}
		joined := strings.Join(srv.RecordedCmds(), "\n")
		if !strings.Contains(joined, "--remove-rich-rule='"+dropRich+"'") {
			t.Fatalf("expected exact drop rich-rule preserved in command, got:\n%s", joined)
		}
	})

	t.Run("ufw atomic pre-delete shell re-verify failure returns firewall_rule_changed", func(t *testing.T) {
		var sshPort int
		mgr, h, _, cleanup := setupSSHTestSystemHost(t, func(cmd string, _ string) (string, uint32) {
			if strings.Contains(cmd, "BACKEND=ufw") {
				return fmt.Sprintf("BACKEND=ufw\nStatus: active\n[ 1] 8080/tcp ALLOW IN Anywhere\n[ 2] %d/tcp ALLOW IN Anywhere\n", sshPort), 0
			}
			return "BERTH_UFW_CHANGED\n", 68
		})
		sshPort = h.Port
		defer cleanup()

		ov, err := mgr.InspectRemoteFirewall(ctx, h.ID)
		if err != nil || len(ov.Rules) < 2 {
			t.Fatalf("InspectRemoteFirewall failed: %+v err=%v", ov, err)
		}
		_, err = mgr.ApplyFirewallRule(ctx, h.ID, "delete", "8080/tcp", "tcp", "Anywhere", 1, "ALLOW", ov.Rules[0].RawRule, tok)
		assertFirewallRuleChangedError(t, err)
	})
}
