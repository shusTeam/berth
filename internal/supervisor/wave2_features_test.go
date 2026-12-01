package supervisor

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"berth/internal/config"
	"berth/internal/projects"
	"berth/internal/safety"
	"github.com/f1bonacc1/process-compose/src/health"
	"github.com/f1bonacc1/process-compose/src/types"
)

func TestBuildPCProjectWiresSetupReadyTCPNoActivateAndPortOverrides(t *testing.T) {
	mgr, cfg := newReadinessTestManager(t)
	projDir := t.TempDir()
	sleepCmd := "Start-Sleep -Seconds 30"
	setupEcho := "Write-Output setup"
	if runtime.GOOS != "windows" {
		sleepCmd = "sleep 30"
		setupEcho = "echo setup"
	}
	projTOML := fmt.Sprintf(`schema = 1
id = "wave2-pc"
name = "Wave2 PC"
local_path = %q

[services.api]
command = %q
setup_command = [%q]
port = 19001
port_env = "API_PORT"
ready_tcp = true
no_activate = true
`, strings.ReplaceAll(projDir, `\`, `/`), sleepCmd, setupEcho)

	if _, _, err := cfg.ImportProject(t.Context(), config.LayerManaged, []byte(projTOML), safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatalf("import project: %v", err)
	}
	snap, _ := cfg.Snapshot()
	rp := snap.Projects["wave2-pc"]

	// 验证 approvalScopeFor 纳入 SetupCommand
	if scope := approvalScopeFor(rp, rp.Project.Services["api"]); scope != "setup" {
		t.Fatalf("expected approval scope 'setup', got %q", scope)
	}

	pc, ports, err := mgr.buildPCProjectWithOverrides(snap, rp, map[string]int{"api": 19099})
	if err != nil {
		t.Fatalf("buildPCProjectWithOverrides: %v", err)
	}
	if ports["api"] != 19099 {
		t.Fatalf("expected overridden port 19099, got %d", ports["api"])
	}
	setupPC, ok := pc.Processes["api:setup"]
	if !ok {
		t.Fatal("expected api:setup process to be generated")
	}
	if setupPC.RestartPolicy.Restart != types.RestartPolicyNo {
		t.Fatalf("expected setup RestartPolicyNo, got %q", setupPC.RestartPolicy.Restart)
	}
	if !setupPC.NoActivate {
		t.Fatal("expected setup process to inherit NoActivate")
	}

	apiPC := pc.Processes["api"]
	if !apiPC.NoActivate {
		t.Fatal("expected api process to set NoActivate = true")
	}
	dep, hasDep := apiPC.DependsOn["api:setup"]
	if !hasDep || dep.Condition != types.ProcessConditionCompletedSuccessfully {
		t.Fatalf("expected api DependsOn api:setup CompletedSuccessfully, got %+v", apiPC.DependsOn)
	}
	if apiPC.ReadinessProbe == nil || apiPC.ReadinessProbe.Tcp == nil || apiPC.ReadinessProbe.Tcp.Port != 19099 {
		t.Fatalf("expected TcpProbe on overridden port 19099, got %+v", apiPC.ReadinessProbe)
	}
	foundPortEnv := false
	for _, env := range apiPC.Environment {
		if env == "API_PORT=19099" {
			foundPortEnv = true
		}
	}
	if !foundPortEnv {
		t.Fatalf("expected API_PORT=19099 in environment, got %+v", apiPC.Environment)
	}

	// expandProcsToRun 在指定子集时应自动附带对应 :setup
	expanded := expandProcsToRun([]string{"api"}, rp.Project.Services)
	if len(expanded) != 2 || expanded[0] != "api:setup" || expanded[1] != "api" {
		t.Fatalf("unexpected expandProcsToRun result: %+v", expanded)
	}
}

func TestReadyTCPProbeAgainstLiveListener(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port

	mgr, cfg := newReadinessTestManager(t)
	projDir := t.TempDir()
	cmd := "Start-Sleep -Seconds 30"
	if runtime.GOOS != "windows" {
		cmd = "sleep 30"
	}
	projTOML := fmt.Sprintf("schema = 1\nid = \"ready-tcp-demo\"\nname = \"Ready TCP Demo\"\nlocal_path = %q\n\n[services.dev]\ncommand = %q\nport = %d\nready_tcp = true\nshutdown_timeout = 2\n",
		strings.ReplaceAll(projDir, `\`, `/`), cmd, port)
	if _, _, err := cfg.ImportProject(t.Context(), config.LayerManaged, []byte(projTOML), safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatalf("import: %v", err)
	}
	snap, _ := cfg.Snapshot()
	pc, _, err := mgr.buildPCProject(snap, snap.Projects["ready-tcp-demo"])
	if err != nil {
		t.Fatalf("buildPCProject: %v", err)
	}
	probe := pc.Processes["dev"].ReadinessProbe
	if probe == nil || probe.Tcp == nil || probe.Tcp.Port != port {
		t.Fatalf("expected Tcp probe on port %d, got %+v", port, probe)
	}

	statusCh := make(chan bool, 4)
	prober, err := health.New("tcp-test", *probe, nil, *defaultShell(), func(ok, _ bool, _ string, _ any) {
		select {
		case statusCh <- ok:
		default:
		}
	})
	if err != nil {
		t.Fatalf("health.New: %v", err)
	}
	prober.Start()
	defer prober.Stop()

	select {
	case ok := <-statusCh:
		if !ok {
			t.Fatal("expected TcpProbe to report ok against open listener")
		}
	case <-time.After(4 * time.Second):
		t.Fatal("timed out waiting for TcpProbe check")
	}
}

func TestSuggestFreePortAndGateResolverForUnregisteredProject(t *testing.T) {
	ranges := []ReservedPortRange{{Start: 50000, End: 50050}}
	suggested := SuggestFreePort(50000, ranges, func(p int) bool {
		return p > 50050
	})
	if suggested != 50051 {
		t.Fatalf("SuggestFreePort = %d, want 50051", suggested)
	}

	// GateCheck 与 AdoptGateContract 对未导入项目通过 SetProjectDirResolver 解析本地目录
	mgr, cfg := newReadinessTestManager(t)
	pm := projects.NewManager(mgr.dataDir, cfg, mgr.tel)
	mgr.SetProjectsManager(pm)
	mgr.SetProjectDirResolver(pm.ResolveLocalPathByID)

	wsRoot := t.TempDir()
	projDir := filepath.Join(wsRoot, "unimported-gate")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "go.mod"), []byte("module example.com/ug\n\ngo 1.22\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.UpdateScanRoots(t.Context(), wsRoot, "", safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatal(err)
	}
	pm.RefreshIndex(t.Context())
	projID := config.ProjectIDFor("", projDir)

	resp, err := mgr.GateCheck(t.Context(), projID, false)
	if err != nil {
		t.Fatalf("GateCheck on unimported projectID failed: %v", err)
	}
	if len(resp.Reports) != 1 || filepath.Clean(resp.Reports[0].LocalPath) != filepath.Clean(projDir) || resp.Reports[0].Imported {
		t.Fatalf("unexpected gate report for unimported project: %+v", resp.Reports)
	}

	adopted, err := mgr.AdoptGateContract(t.Context(), AdoptGateInput{
		ProjectID:  projID,
		PreviewURL: "http://127.0.0.1:28799/",
	}, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("AdoptGateContract by projectID failed: %v", err)
	}
	if adopted.ID != projID || adopted.Gate.PreviewURL != "http://127.0.0.1:28799/" {
		t.Fatalf("unexpected adopted gate contract: %+v", adopted)
	}
}
