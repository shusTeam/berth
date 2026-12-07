package docker

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

type fakeDockerRunner struct {
	exe         string
	imageTags   map[string][]string
	retagOnNext bool
	commandsRun []string
}

func (f *fakeDockerRunner) LookPath() (string, error) { return f.exe, nil }

func (f *fakeDockerRunner) Exec(_ context.Context, _ string, args []string, _ time.Duration) (string, error) {
	key := strings.Join(args, " ")
	f.commandsRun = append(f.commandsRun, key)

	if args[0] == "context" && args[1] == "show" {
		return "default\n", nil
	}
	if args[0] == "context" && args[1] == "inspect" {
		return `{"Host":"npipe:////./pipe/docker_engine"}`, nil
	}
	if len(args) >= 3 && args[0] == "--context" {
		sub := args[2:]
		switch {
		case sub[0] == "info":
			return `{"id":"daemon-xyz","root":"/var/lib/docker","os":"linux"}`, nil
		case sub[0] == "ps":
			return "1111111111111111111111111111111111111111111111111111111111111111\n", nil
		case sub[0] == "container" && sub[1] == "inspect":
			c := []map[string]any{{
				"Id":      "1111111111111111111111111111111111111111111111111111111111111111",
				"Name":    "/stopped-dev",
				"Image":   "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				"Created": "2026-11-01T00:00:00Z",
				"Config": map[string]any{
					"Image":  "postgres:16",
					"Env":    []string{"POSTGRES_PASSWORD=supersecret"},
					"Labels": map[string]any{"com.docker.compose.project": "demo"},
				},
				"State":  map[string]any{"Status": "exited", "Running": false},
				"Mounts": []any{},
			}}
			b, _ := json.Marshal(c)
			return string(b), nil
		case sub[0] == "image" && sub[1] == "ls":
			return "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nsha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\nsha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\n", nil
		case sub[0] == "image" && sub[1] == "inspect":
			var out []map[string]any
			for _, id := range sub[2:] {
				tags := f.imageTags[id]
				out = append(out, map[string]any{
					"Id":          id,
					"RepoTags":    tags,
					"RepoDigests": []string{},
					"Created":     "2026-11-01T00:00:00Z",
					"Size":        120000000,
					"RootFS":      map[string]any{"Layers": []string{"sha256:sharedlayer1"}},
				})
			}
			b, _ := json.Marshal(out)
			return string(b), nil
		case sub[0] == "volume" && sub[1] == "ls":
			return "orphan_vol\n", nil
		case sub[0] == "volume" && sub[1] == "inspect":
			v := []map[string]any{{
				"Name":       "orphan_vol",
				"Driver":     "local",
				"Mountpoint": "/var/lib/docker/volumes/orphan_vol/_data",
				"Labels":     map[string]any{"dev-environment.disposable": "true"},
			}}
			b, _ := json.Marshal(v)
			return string(b), nil
		case sub[0] == "buildx" && sub[1] == "ls":
			return `{"Name":"default","Driver":"docker","Nodes":[{"Endpoint":"default","IDs":["w1"]}]}
{"Name":"desktop-linux","Driver":"docker","Nodes":[{"Endpoint":"default","IDs":["w1"]}]}`, nil
		case sub[0] == "buildx" && sub[1] == "du":
			return `{"ID":"bc1","Reclaimable":true,"Shared":false,"Size":"25.5MB"}`, nil
		case sub[0] == "image" && sub[1] == "rm":
			if f.retagOnNext {
				f.imageTags["sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"] = []string{"app:prod-retagged"}
			}
			return "Untagged\n", nil
		}
	}
	return "", nil
}

func TestDockerInventorySecretStrippingAndPlanSafety(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	fakeExe := filepath.Join(dataDir, "fake-docker.exe")
	_ = os.WriteFile(fakeExe, []byte("bin"), 0o600)

	tel, _ := telemetry.NewManager(dataDir)
	defer tel.Shutdown(ctx)

	runner := &fakeDockerRunner{
		exe: fakeExe,
		imageTags: map[string][]string{
			"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": {"postgres:16"},
			"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb": {"demo:v1"},
			"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc": {"demo:v2"},
		},
	}
	mgr := NewManager(dataDir, tel, nil, runner)

	inv, err := mgr.Inspect(ctx, "", "")
	if err != nil || !inv.Available {
		t.Fatalf("Inspect failed: %v", err)
	}
	rawInv, _ := json.Marshal(inv)
	if strings.Contains(string(rawInv), "supersecret") {
		t.Fatal("inventory leaked container secret env")
	}
	if len(inv.Builders) != 1 || len(inv.Builders[0].Aliases) != 2 {
		t.Fatalf("expected deduplicated builder worker with 2 aliases, got %+v", inv.Builders)
	}
	if !inv.Images[0].SharedHint {
		t.Fatal("expected SharedHint=true when images share RootFS layer")
	}

	// 即使标签含 dev-environment.disposable=true，未传 disposable_confirmed 仍必须拦截
	if _, err := mgr.PlanCleanup(ctx, "", "volume", []string{"orphan_vol"}, 0, false); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected volume disposal without explicit flag to be blocked, got %v", err)
	}

	// 被容器引用的镜像必须拦截
	if _, err := mgr.PlanCleanup(ctx, "", "image", []string{"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, 0, false); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected referenced image to be blocked, got %v", err)
	}

	// 执行中途第 2 个镜像被重新打标时，立即停止剩余删除
	plan, err := mgr.PlanCleanup(ctx, "", "image", []string{
		"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
	}, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	runner.retagOnNext = true
	_, applyErr := mgr.ApplyCleanup(ctx, "", plan, safety.ConfirmToken{
		Confirmed:     true,
		IdleConfirmed: true,
		PlanID:        plan.PlanID,
		PlanDigest:    plan.Digest,
	})
	if safety.ExitCodeOf(applyErr) != safety.ExitBlocked {
		t.Fatalf("expected mid-run retag to stop remaining deletions with ExitBlocked, got %v", applyErr)
	}
}

type gateDockerRunner struct {
	exe     string
	running map[string]bool
	started map[string]string
	calls   []string
}

func (g *gateDockerRunner) LookPath() (string, error) { return g.exe, nil }

func (g *gateDockerRunner) Exec(_ context.Context, _ string, args []string, _ time.Duration) (string, error) {
	g.calls = append(g.calls, strings.Join(args, " "))
	if args[0] == "context" && args[1] == "show" {
		return "default\n", nil
	}
	if args[0] == "context" && args[1] == "inspect" {
		return `{"Host":"npipe:////./pipe/docker_engine"}`, nil
	}
	sub := args[2:]
	const previewID = "2222222222222222222222222222222222222222222222222222222222222222"
	const pgID = "3333333333333333333333333333333333333333333333333333333333333333"
	switch {
	case sub[0] == "info":
		return `{"id":"daemon-gate","root":"/var/lib/docker","os":"linux"}`, nil
	case sub[0] == "ps":
		return previewID + "\n" + pgID + "\n", nil
	case sub[0] == "container" && sub[1] == "inspect":
		var out []map[string]any
		for _, id := range sub[2:] {
			if id == previewID {
				run := g.running[previewID]
				st := "exited"
				if run {
					st = "running"
				}
				out = append(out, map[string]any{
					"Id":      previewID,
					"Name":    "/sub2api-panel-preview-interactions",
					"Image":   "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					"Created": "2026-11-22T10:00:00Z",
					"Config": map[string]any{
						"Image": "sub2api-panel:dev",
						"Labels": map[string]any{
							"com.docker.compose.project":             "sub2api-panel",
							"com.docker.compose.service":             "panel",
							"com.docker.compose.project.working_dir": `C:\workspace\sub2api-panel`,
						},
					},
					"State": map[string]any{
						"Status":    st,
						"Running":   run,
						"StartedAt": g.started[previewID],
					},
					"NetworkSettings": map[string]any{
						"Ports": map[string]any{
							"8080/tcp": []any{
								map[string]any{"HostIp": "127.0.0.1", "HostPort": "28741"},
							},
						},
					},
					"Mounts": []any{},
				})
			} else if id == pgID {
				run := g.running[pgID]
				st := "exited"
				if run {
					st = "running"
				}
				out = append(out, map[string]any{
					"Id":      pgID,
					"Name":    "/sub2api-panel-takeover-pg",
					"Image":   "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					"Created": "2026-11-20T00:00:00Z",
					"Config":  map[string]any{"Image": "postgres:16", "Labels": map[string]any{}},
					"State":   map[string]any{"Status": st, "Running": run, "StartedAt": g.started[pgID]},
					"HostConfig": map[string]any{
						"PortBindings": map[string]any{
							"5432/tcp": []any{map[string]any{"HostIp": "127.0.0.1", "HostPort": "5432"}},
						},
					},
					"Mounts": []any{},
				})
			}
		}
		b, _ := json.Marshal(out)
		return string(b), nil
	case sub[0] == "container" && sub[1] == "stop":
		g.running[sub[2]] = false
		return sub[2] + "\n", nil
	case sub[0] == "container" && (sub[1] == "start" || sub[1] == "restart"):
		g.running[sub[2]] = true
		g.started[sub[2]] = "2026-11-22T12:05:00Z"
		return sub[2] + "\n", nil
	case sub[0] == "logs":
		return "loaded 89995 real-models-v1 samples\nlistening on 127.0.0.1:28741\n", nil
	}
	return "", nil
}

type staticGuard struct{}

func (staticGuard) CheckProtectedContainer(c ContainerView) (string, bool) {
	if c.Name == "sub2api-panel-takeover-pg" {
		return "常驻数据库受门禁锁保", true
	}
	return "", false
}

func TestContainerPortExtractionGuardAndStepwiseControl(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	fakeExe := filepath.Join(dataDir, "fake-docker.exe")
	_ = os.WriteFile(fakeExe, []byte("bin"), 0o600)
	tel, _ := telemetry.NewManager(dataDir)
	defer tel.Shutdown(ctx)

	const previewID = "2222222222222222222222222222222222222222222222222222222222222222"
	const pgID = "3333333333333333333333333333333333333333333333333333333333333333"
	runner := &gateDockerRunner{
		exe:     fakeExe,
		running: map[string]bool{previewID: true, pgID: false},
		started: map[string]string{previewID: "2026-11-22T10:01:00Z", pgID: "2026-11-20T00:01:00Z"},
	}
	mgr := NewManager(dataDir, tel, nil, runner)
	mgr.SetContainerGuard(staticGuard{})

	list, _, err := mgr.InspectContainers(ctx, "")
	if err != nil || len(list) != 2 {
		t.Fatalf("InspectContainers failed: %v (%+v)", err, list)
	}
	if len(list[0].Ports) != 1 || list[0].Ports[0].HostPort != 28741 || list[0].WorkingDir != `C:\workspace\sub2api-panel` {
		t.Fatalf("unexpected parsed container metadata: %+v", list[0])
	}

	// 常驻数据库容器无论是停止还是清理计划，一律在库函数层硬拦截 (ExitBlocked)
	runner.running[pgID] = true
	if _, err := mgr.ControlContainer(ctx, "", "sub2api-panel-takeover-pg", "stop", safety.ConfirmToken{Confirmed: true}); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected protected DB stop to return ExitBlocked, got %v", err)
	}
	runner.running[pgID] = false
	if _, err := mgr.PlanCleanup(ctx, "", "container", []string{pgID}, 0, true); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected protected DB cleanup plan to return ExitBlocked, got %v", err)
	}

	// 绑定预览容器支持单步 stop -> start -> logs --since-start
	stopRes, err := mgr.ControlContainer(ctx, "", "sub2api-panel-preview-interactions", "stop", safety.ConfirmToken{Confirmed: true})
	if err != nil || stopRes["running"] != false {
		t.Fatalf("expected preview stop ok, got %+v err=%v", stopRes, err)
	}
	startRes, err := mgr.ControlContainer(ctx, "", "sub2api-panel-preview-interactions", "start", safety.ConfirmToken{Confirmed: true})
	if err != nil || startRes["running"] != true {
		t.Fatalf("expected preview start ok, got %+v err=%v", startRes, err)
	}
	logRes, err := mgr.ContainerLogs(ctx, "", "sub2api-panel-preview-interactions", 50, true)
	if err != nil || logRes["since_start"] != true {
		t.Fatalf("expected since_start logs ok, got %+v err=%v", logRes, err)
	}
}

func TestResolveIdentityCachedAcrossContainers(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	fakeExe := filepath.Join(dataDir, "fake-docker.exe")
	_ = os.WriteFile(fakeExe, []byte("bin"), 0o600)
	tel, _ := telemetry.NewManager(dataDir)
	defer tel.Shutdown(ctx)

	runner := &fakeDockerRunner{
		exe:       fakeExe,
		imageTags: map[string][]string{},
	}
	mgr := NewManager(dataDir, tel, nil, runner)

	for i := 0; i < 3; i++ {
		inv, err := mgr.Containers(ctx, "")
		if err != nil || !inv.Available {
			t.Fatalf("Containers run %d failed: err=%v inv=%+v", i, err, inv)
		}
	}

	ctxShowCmds := 0
	inspectInfoCmds := 0
	psCmds := 0
	for _, cmd := range runner.commandsRun {
		if strings.HasPrefix(cmd, "context show") {
			ctxShowCmds++
		}
		if strings.HasPrefix(cmd, "context inspect") || strings.Contains(cmd, " info ") {
			inspectInfoCmds++
		}
		if strings.Contains(cmd, " ps ") {
			psCmds++
		}
	}
	if ctxShowCmds != 3 {
		t.Fatalf("expected 3 context show checks to detect context switches, got %d (%v)", ctxShowCmds, runner.commandsRun)
	}
	if inspectInfoCmds != 2 {
		t.Fatalf("expected inspect/info identity commands only on first miss (2), got %d (%v)", inspectInfoCmds, runner.commandsRun)
	}
	if psCmds != 3 {
		t.Fatalf("expected 3 ps calls across 3 Containers calls, got %d", psCmds)
	}
}

type switchingContextRunner struct {
	exe       string
	curCtx    string
	commands  []string
}

func (s *switchingContextRunner) LookPath() (string, error) { return s.exe, nil }

func (s *switchingContextRunner) Exec(_ context.Context, _ string, args []string, _ time.Duration) (string, error) {
	cmd := strings.Join(args, " ")
	s.commands = append(s.commands, cmd)
	if len(args) >= 2 && args[0] == "context" && args[1] == "show" {
		return s.curCtx + "\n", nil
	}
	if len(args) >= 3 && args[0] == "context" && args[1] == "inspect" {
		return `{"Host":"npipe:////./pipe/` + args[2] + `"}`, nil
	}
	if len(args) >= 3 && args[0] == "--context" && args[2] == "info" {
		return `{"id":"daemon-` + args[1] + `","root":"/var/lib/docker-` + args[1] + `","os":"linux"}`, nil
	}
	if len(args) >= 3 && args[0] == "--context" && args[2] == "ps" {
		return "", nil
	}
	return "", nil
}

func TestInspectContainersDetectsDefaultContextSwitchImmediately(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	fakeExe := filepath.Join(dataDir, "fake-docker.exe")
	_ = os.WriteFile(fakeExe, []byte("bin"), 0o600)
	tel, _ := telemetry.NewManager(dataDir)
	defer tel.Shutdown(ctx)

	runner := &switchingContextRunner{exe: fakeExe, curCtx: "ctx-a"}
	mgr := NewManager(dataDir, tel, nil, runner)

	_, id1, err := mgr.InspectContainers(ctx, "")
	if err != nil {
		t.Fatalf("InspectContainers #1 failed: %v", err)
	}
	if id1.Context != "ctx-a" || id1.DaemonID != "daemon-ctx-a" {
		t.Fatalf("unexpected identity #1: %+v", id1)
	}

	// 未切换上下文时复查应复用 ctx-a 的 inspect/info 缓存
	beforeSame := len(runner.commands)
	_, id2, err := mgr.InspectContainers(ctx, "")
	if err != nil {
		t.Fatalf("InspectContainers #2 failed: %v", err)
	}
	if id2.DaemonID != "daemon-ctx-a" {
		t.Fatalf("unexpected identity #2: %+v", id2)
	}
	for _, c := range runner.commands[beforeSame:] {
		if strings.HasPrefix(c, "context inspect") || strings.Contains(c, " info ") {
			t.Fatalf("expected inspect/info cache hit when active context unchanged, got %v", runner.commands[beforeSame:])
		}
	}

	// 用户切换 Docker context 后，实时门禁 InspectContainers("") 与 Containers("") 均须立即切换到新守护进程 ctx-b
	runner.curCtx = "ctx-b"
	_, id3, err := mgr.InspectContainers(ctx, "")
	if err != nil {
		t.Fatalf("InspectContainers #3 after switch failed: %v", err)
	}
	if id3.Context != "ctx-b" || id3.DaemonID != "daemon-ctx-b" {
		t.Fatalf("expected immediate switch to ctx-b, got %+v", id3)
	}
	invB, err := mgr.Containers(ctx, "")
	if err != nil || !invB.Available || invB.Identity.Context != "ctx-b" || invB.Identity.DaemonID != "daemon-ctx-b" {
		t.Fatalf("expected Containers after switch to resolve ctx-b, got err=%v inv=%+v", err, invB)
	}
}

func TestResolveIdentityCacheIsolatedAndBypassedByWrites(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	fakeExe := filepath.Join(dataDir, "fake-docker.exe")
	_ = os.WriteFile(fakeExe, []byte("bin"), 0o600)
	tel, _ := telemetry.NewManager(dataDir)
	defer tel.Shutdown(ctx)

	const cid = "4444444444444444444444444444444444444444444444444444444444444444"
	runner := &gateDockerRunner{
		exe:     fakeExe,
		running: map[string]bool{"2222222222222222222222222222222222222222222222222222222222222222": true},
		started: map[string]string{},
	}
	_ = cid
	mgr := NewManager(dataDir, tel, nil, runner)

	// 1. 显式查询 alt-ctx 不能覆盖默认 "" 的身份缓存
	if _, _, err := mgr.InspectContainers(ctx, "alt-ctx"); err != nil {
		t.Fatalf("InspectContainers(alt-ctx) failed: %v", err)
	}
	if _, _, err := mgr.InspectContainers(ctx, ""); err != nil {
		t.Fatalf("InspectContainers(\"\") failed: %v", err)
	}
	ctxShowCalls := 0
	for _, c := range runner.calls {
		if c == "context show" {
			ctxShowCalls++
		}
	}
	if ctxShowCalls != 1 {
		t.Fatalf("expected default \"\" lookup after explicit context to call `context show` once, got %d (%v)", ctxShowCalls, runner.calls)
	}

	// 2. ControlContainer 写操作绕过只读身份缓存，始终实时核验目标引擎身份
	beforeCalls := len(runner.calls)
	tok := safety.ConfirmToken{Confirmed: true}
	if _, err := mgr.ControlContainer(ctx, "alt-ctx", "sub2api-panel-preview-interactions", "stop", tok); err != nil {
		t.Fatalf("ControlContainer(alt-ctx) failed: %v", err)
	}
	liveInspects := 0
	for _, c := range runner.calls[beforeCalls:] {
		if c == "context inspect alt-ctx --format {{json .Endpoints.docker}}" {
			liveInspects++
		}
	}
	if liveInspects < 1 {
		t.Fatalf("expected ControlContainer write path to bypass identity cache and query live engine identity, calls=%v", runner.calls[beforeCalls:])
	}
}
