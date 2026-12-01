package supervisor

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func newReadinessTestManager(t *testing.T) (*Manager, *config.Store) {
	t.Helper()
	dataDir := runnerDataDir(t)
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tel.Shutdown(t.Context()) })
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cfg.Close() })
	mgr, err := NewManager(dataDir, cfg, tel, nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	return mgr, cfg
}

func importReadyHTTPProject(t *testing.T, cfg *config.Store, projDir, command, readyURL string) {
	t.Helper()
	projTOML := fmt.Sprintf("schema = 1\nid = \"ready-http-demo\"\nname = \"Ready HTTP Demo\"\nlocal_path = %q\n\n[services.dev]\ncommand = %q\nready_http = %q\nshutdown_timeout = 2\n",
		strings.ReplaceAll(projDir, `\`, `/`), command, readyURL)
	if _, _, err := cfg.ImportProject(t.Context(), config.LayerManaged, []byte(projTOML), safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatalf("import project: %v", err)
	}
}

// 回归：process-compose 的健康检查默认值逻辑会以字符串 port 为准；Berth 生成的 probe 不能丢掉 URL 里的端口。
func TestReadyHTTPProbeKeepsPortAfterProcessComposeDefaults(t *testing.T) {
	mgr, cfg := newReadinessTestManager(t)
	projDir := t.TempDir()
	command := "Start-Sleep -Seconds 30"
	if runtime.GOOS != "windows" {
		command = "sleep 30"
	}
	importReadyHTTPProject(t, cfg, projDir, command, "http://127.0.0.1:28741/health")
	snap, _ := cfg.Snapshot()
	rp := snap.Projects["ready-http-demo"]
	pc, _, err := mgr.buildPCProject(snap, rp)
	if err != nil {
		t.Fatalf("buildPCProject: %v", err)
	}
	probe := pc.Processes["dev"].ReadinessProbe
	if probe == nil || probe.HttpGet == nil {
		t.Fatal("expected readiness http probe")
	}
	probe.ValidateAndSetDefaults()
	if probe.HttpGet.NumPort != 28741 {
		t.Fatalf("probe NumPort after ValidateAndSetDefaults = %d, want 28741", probe.HttpGet.NumPort)
	}
}

// 回归：就绪地址返回 200 时服务必须进入 Ready 并继续运行，不能被误探到其它端口后按失败停掉。
func TestReadyHTTPServiceBecomesReadyAndStaysRunning(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	defer server.Close()
	u, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil || port < 1 {
		t.Fatalf("invalid httptest port: %s", server.URL)
	}

	mgr, cfg := newReadinessTestManager(t)
	projDir := t.TempDir()
	command := "Start-Sleep -Seconds 30"
	if runtime.GOOS != "windows" {
		command = "sleep 30"
	}
	importReadyHTTPProject(t, cfg, projDir, command, server.URL+"/")
	ctx := t.Context()
	if err := mgr.StartProject(ctx, "ready-http-demo", nil, safety.ConfirmToken{Confirmed: true, CommandApproved: true}); err != nil {
		t.Fatalf("start: %v", err)
	}
	pid := waitServicePid(t, mgr, "ready-http-demo", "dev")
	defer func() {
		_ = mgr.StopProject(context.Background(), "ready-http-demo", safety.ConfirmToken{Confirmed: true})
	}()

	deadline := time.Now().Add(7 * time.Second)
	ready := false
	for time.Now().Before(deadline) {
		mgr.mu.Lock()
		ar := mgr.runners["ready-http-demo"]
		mgr.mu.Unlock()
		if ar != nil {
			if ps, err := ar.runner.GetProcessesState(); err == nil && ps != nil {
				for _, st := range ps.States {
					if st.Name == "dev" && st.Health == "Ready" && st.IsRunning {
						ready = true
					}
				}
			}
		}
		if ready {
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	if !ready {
		t.Fatal("service did not become Ready against a 200 ready_http endpoint")
	}
	if !processAlive(pid) {
		t.Fatal("service process exited after readiness success")
	}
}
