package supervisor

import (
	"context"
	"fmt"
	"net"
	"path/filepath"
	"testing"

	"berth/internal/config"
	"berth/internal/docker"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func TestListenerOwnershipAndOverlap(t *testing.T) {
	ports := map[int][]PortSlot{5173: {
		{Port: 5173, Kind: "managed", PID: 55, ProjectID: "a", ServiceName: "web", Addresses: []string{"0.0.0.0", "::"}, ListenerPIDs: []int32{55}},
		{Port: 5173, Kind: "managed", PID: 55, ProjectID: "a", ServiceName: "web", Addresses: []string{"127.0.0.1"}, ListenerPIDs: []int32{79}},
		{Port: 5173, Kind: "external", PID: 99, Addresses: []string{"192.168.1.5"}},
	}}
	slots := collapsePortListeners(ports)[5173]
	if len(slots) != 2 || len(slots[0].Addresses) != 3 || len(slots[0].ListenerPIDs) != 2 {
		t.Fatalf("listeners did not collapse: %+v", slots)
	}
	if !hasPortOverlap(slots) {
		t.Fatal("wildcard should overlap same-family address")
	}
	if hasPortOverlap([]PortSlot{{Addresses: []string{"127.0.0.1"}}, {Addresses: []string{"192.168.1.5"}}, {Kind: "reserved"}}) {
		t.Fatal("independent addresses or reservations should not conflict")
	}
}

func TestDockerPortAttributionReplacesForwarderAndMarksDrift(t *testing.T) {
	snap := &config.Snapshot{
		Projects: map[string]config.ResolvedProject{
			"sub2api-panel": {
				Project: config.ProjectFile{
					Schema:    1,
					ID:        "sub2api-panel",
					Name:      "Sub2API Panel",
					LocalPath: `C:\workspace\sub2api-panel`,
					Gate: config.ProjectGateSpec{
						PreviewURL:        "http://127.0.0.1:28741/",
						DisallowPortDrift: true,
						BoundContainers: []config.BoundContainerSpec{
							{Name: "sub2api-panel-preview-interactions", Role: "preview", Port: 28741},
							{Name: "sub2api-panel-takeover-pg", Role: "database", Port: 5432, Protected: true},
						},
					},
				},
			},
		},
	}
	portOwners := map[int][]PortSlot{
		28741: {{
			Port:         28741,
			Kind:         "external",
			OwnerLabel:   "com.docker.backend.exe",
			GroupKey:     `app:c:\program files\docker\docker\resources\com.docker.backend.exe`,
			Addresses:    []string{"127.0.0.1"},
			ListenerPIDs: []int32{4242},
			PID:          4242,
		}},
	}
	containers := []docker.ContainerView{
		{
			ID:      "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
			Name:    "sub2api-panel-preview-interactions",
			Running: true,
			Ports:   []docker.ContainerPortBinding{{HostIP: "127.0.0.1", HostPort: 28741, ContainerPort: 8080, Protocol: "tcp"}},
		},
		{
			ID:      "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
			Name:    "sub2api-panel-official-test",
			Running: true,
			Ports:   []docker.ContainerPortBinding{{HostIP: "127.0.0.1", HostPort: 28750, ContainerPort: 8080, Protocol: "tcp"}},
		},
	}

	mergeDockerPortsIntoOwners(snap, containers, portOwners)

	if len(portOwners[28741]) != 1 {
		t.Fatalf("expected forwarder slot on 28741 to be replaced by single bound container slot, got %+v", portOwners[28741])
	}
	if portOwners[28741][0].Kind != "managed" || portOwners[28741][0].ProjectID != "sub2api-panel" || len(portOwners[28741][0].ListenerPIDs) != 1 {
		t.Fatalf("unexpected attributed 28741 slot: %+v", portOwners[28741][0])
	}
	if len(portOwners[28750]) != 1 || portOwners[28750][0].Kind != "unregistered" || portOwners[28750][0].ProjectID != "sub2api-panel" {
		t.Fatalf("expected unbound test container on 28750 to be unregistered under sub2api-panel, got %+v", portOwners[28750])
	}
}

func TestOpenContractPortPromotesToStartingBeforeContainerScanCatchesUp(t *testing.T) {
	snap := &config.Snapshot{
		Projects: map[string]config.ResolvedProject{
			"sub2api-panel": {
				Project: config.ProjectFile{
					Schema:    1,
					ID:        "sub2api-panel",
					Name:      "Sub2API Panel",
					LocalPath: `C:\workspace\sub2api-panel`,
					Gate: config.ProjectGateSpec{
						PreviewURL: "http://127.0.0.1:28741/",
						BoundContainers: []config.BoundContainerSpec{
							{Name: "sub2api-panel-preview-interactions", Role: "preview", Port: 28741},
						},
					},
				},
			},
		},
	}
	portOwners := map[int][]PortSlot{
		28741: {{
			Port:         28741,
			Kind:         "external",
			OwnerLabel:   "com.docker.backend.exe",
			GroupKey:     `app:c:\program files\docker\docker\resources\com.docker.backend.exe`,
			Addresses:    []string{"127.0.0.1"},
			ListenerPIDs: []int32{4242},
			PID:          4242,
		}},
	}
	if !hasUnmatchedDockerForwarder(portOwners, nil) {
		t.Fatal("expected unmatched docker forwarder to request fresh container scan")
	}
	// Simulate container scan still lagging behind while TCP port 28741 is already open:
	promoteContractListeningPorts(snap, portOwners)
	got := portOwners[28741]
	if len(got) != 1 || got[0].Kind != "starting" || got[0].ProjectID != "sub2api-panel" || got[0].ContainerName != "sub2api-panel-preview-interactions" {
		t.Fatalf("expected open contract port 28741 to promote to starting under sub2api-panel, got %+v", got)
	}
}

func TestAllocatePortRefusesSilentAutoIncrementWhenOccupied(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	occupiedPort := ln.Addr().(*net.TCPAddr).Port

	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(t.Context())
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer cfg.Close()
	mgr, err := NewManager(dataDir, cfg, tel, nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	allocPath := filepath.Join(dataDir, "state", "ports.json")
	_ = safety.WriteJSONAtomic(allocPath, &PortAllocFile{
		Allocations: map[string]int{"demo:web": occupiedPort},
	})
	bands := []config.PortBand{{ID: "custom", Label: "Custom", Start: occupiedPort, End: occupiedPort + 10}}

	got, allocErr := mgr.allocatePort(bands, "demo", "web", "custom")
	if safety.ExitCodeOf(allocErr) != safety.ExitBlocked {
		t.Fatalf("expected occupied historical port %d to block instead of auto-incrementing, got port=%d err=%v", occupiedPort, got, allocErr)
	}
	var after PortAllocFile
	_ = safety.ReadJSON(allocPath, &after)
	if after.Allocations["demo:web"] != occupiedPort {
		t.Fatalf("ports.json was overwritten on conflict: %s", fmt.Sprintf("%+v", after))
	}
}

type mockDockerContainerSource struct {
	fail bool
	list []docker.ContainerView
}

func (m *mockDockerContainerSource) InspectContainers(_ context.Context, _ string) ([]docker.ContainerView, docker.DaemonIdentity, error) {
	if m.fail {
		return nil, docker.DaemonIdentity{}, fmt.Errorf("docker unavailable")
	}
	return m.list, docker.DaemonIdentity{Context: "default", DaemonID: "d-1"}, nil
}

func TestFetchDockerContainersFreshBypassesErrorBackoff(t *testing.T) {
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(t.Context())
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer cfg.Close()
	src := &mockDockerContainerSource{fail: true}
	mgr, err := NewManager(dataDir, cfg, tel, nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	mgr.SetDockerInspector(src)

	// 1. 后台采样失败，进入 dockerErrorBackoff 窗口
	if got := mgr.fetchDockerContainers(t.Context(), false); len(got) != 0 {
		t.Fatalf("expected empty list on initial error, got %+v", got)
	}

	// 2. Docker 恢复或切换 context 后：后台非 fresh 读取仍在退避内返回空，而实时门禁 fresh=true 立即查得新容器
	src.fail = false
	src.list = []docker.ContainerView{{ID: "c-live-1", Name: "live-svc", Running: true}}
	if gotBg := mgr.fetchDockerContainers(t.Context(), false); len(gotBg) != 0 {
		t.Fatalf("expected background read within error backoff to stay empty, got %+v", gotBg)
	}
	gotFresh := mgr.fetchDockerContainers(t.Context(), true)
	if len(gotFresh) != 1 || gotFresh[0].ID != "c-live-1" {
		t.Fatalf("expected fresh gate read to bypass error backoff and return c-live-1, got %+v", gotFresh)
	}
}
