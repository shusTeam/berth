//go:build berth_sandbox

package sandbox

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/safety"
	"berth/internal/sshbroker"
	"berth/internal/sync"
	"berth/internal/telemetry"
)

func TestSetupDaemonStartsDualSandboxSSHAndGitIsolation(t *testing.T) {
	useTestBinaryAsFixtureCLI(t)
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)

	if err := SetupDaemon(); err != nil {
		t.Fatalf("SetupDaemon: %v", err)
	}
	defer ShutdownSSHServers()

	p, err := PrepareEnvironment()
	if err != nil {
		t.Fatalf("PrepareEnvironment: %v", err)
	}
	t.Cleanup(func() {
		if st, sErr := loadFixtureState(p); sErr == nil && st.WildPID > 0 {
			killAndWait(t, int32(st.WildPID))
		}
	})

	if got := os.Getenv("GIT_CONFIG_NOSYSTEM"); got != "1" {
		t.Fatalf("expected GIT_CONFIG_NOSYSTEM=1, got %q", got)
	}
	if cfgPath := os.Getenv("GIT_CONFIG_GLOBAL"); !strings.HasPrefix(cfgPath, dataDir) {
		t.Fatalf("expected GIT_CONFIG_GLOBAL inside dataDir %s, got %q", dataDir, cfgPath)
	}

	st, err := loadFixtureState(p)
	if err != nil {
		t.Fatalf("loadFixtureState: %v", err)
	}
	if st.SSHProdPort <= 0 || st.SSHTargetPort <= 0 || st.SSHProdPort == st.SSHTargetPort {
		t.Fatalf("expected distinct sandbox ssh ports in fixtures.json, got %+v", st)
	}

	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatalf("telemetry.NewManager: %v", err)
	}
	defer tel.Shutdown(context.Background())

	mgr := sshbroker.NewManager(dataDir, tel, sync.NewMemorySecretStore())
	defer mgr.Close()

	hosts, err := mgr.List()
	if err != nil {
		t.Fatalf("mgr.List: %v", err)
	}
	if len(hosts) < 2 {
		t.Fatalf("expected 2 sandbox SSH hosts, got %+v", hosts)
	}

	snap, err := mgr.ProbeHost(context.Background(), "sandbox-vps-prod")
	if err != nil || !snap.Reachable {
		t.Fatalf("expected sandbox-vps-prod reachable over loopback SSH, snap=%+v err=%v", snap, err)
	}
	if _, err := mgr.Exec(context.Background(), "sandbox-vps-prod", "uname -a", safety.ConfirmToken{}); err == nil {
		t.Fatalf("expected unconfirmed Exec on sandbox-vps-prod (prod) to be blocked")
	}
	res, err := mgr.Exec(context.Background(), "sandbox-vps-target", "uname -a", safety.ConfirmToken{Confirmed: true})
	if err != nil || !strings.Contains(res.Output, "sandbox-vps-target") {
		t.Fatalf("expected confirmed Exec on sandbox-vps-target to succeed, res=%+v err=%v", res, err)
	}
	statefulRes, err := mgr.ExecStateful(context.Background(), "sandbox-vps-prod", "uname -a", safety.ConfirmToken{Confirmed: true})
	if err != nil || !strings.Contains(statefulRes.Output, "sandbox-vps-prod") {
		t.Fatalf("expected confirmed ExecStateful on sandbox-vps-prod to succeed, res=%+v err=%v", statefulRes, err)
	}

	khPath := filepath.Join(p.HomeDir, ".ssh", "known_hosts")
	khBytes, err := os.ReadFile(khPath)
	if err != nil || !strings.Contains(string(khBytes), "[127.0.0.1]:") {
		t.Fatalf("expected sandbox known_hosts at %s, err=%v", khPath, err)
	}
}
