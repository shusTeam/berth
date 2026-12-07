package sshbroker

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/sshbroker/sshtest"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
)

func startScriptedSSHServer(t *testing.T, acceptPass string, replyFn func(cmd string) (string, uint32)) (string, int, func()) {
	t.Helper()
	_, hostPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostSigner, err := gossh.NewSignerFromKey(hostPriv)
	if err != nil {
		t.Fatal(err)
	}
	cfg := &gossh.ServerConfig{
		PasswordCallback: func(_ gossh.ConnMetadata, pass []byte) (*gossh.Permissions, error) {
			if string(pass) == acceptPass {
				return &gossh.Permissions{}, nil
			}
			return nil, io.EOF
		},
	}
	cfg.AddHostKey(hostSigner)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func(nc net.Conn) {
				defer wg.Done()
				defer nc.Close()
				sc, chans, reqs, err := gossh.NewServerConn(nc, cfg)
				if err != nil {
					return
				}
				defer sc.Close()
				go gossh.DiscardRequests(reqs)
				for newChan := range chans {
					if newChan.ChannelType() != "session" {
						_ = newChan.Reject(gossh.UnknownChannelType, "unsupported")
						continue
					}
					ch, chReqs, err := newChan.Accept()
					if err != nil {
						return
					}
					go func(channel gossh.Channel, in <-chan *gossh.Request) {
						for req := range in {
							switch req.Type {
							case "exec":
								var cmdStr string
								if len(req.Payload) >= 4 {
									n := binary.BigEndian.Uint32(req.Payload[:4])
									if int(4+n) <= len(req.Payload) {
										cmdStr = string(req.Payload[4 : 4+n])
									}
								}
								_ = req.Reply(true, nil)
								out, code := replyFn(cmdStr)
								_, _ = channel.Write([]byte(out))
								var st [4]byte
								binary.BigEndian.PutUint32(st[:], code)
								_, _ = channel.SendRequest("exit-status", false, st[:])
								_ = channel.Close()
								return
							case "pty-req", "window-change":
								if req.WantReply {
									_ = req.Reply(true, nil)
								}
							case "shell":
								if req.WantReply {
									_ = req.Reply(true, nil)
								}
								_, _ = channel.Write([]byte("berth-pty-ready\r\n"))
								buf := make([]byte, 256)
								for {
									n, rErr := channel.Read(buf)
									if n > 0 {
										_, _ = channel.Write(buf[:n])
									}
									if rErr != nil {
										_ = channel.Close()
										return
									}
								}
							default:
								if req.WantReply {
									_ = req.Reply(false, nil)
								}
							}
						}
					}(ch, chReqs)
				}
			}(conn)
		}
	}()
	addr := ln.Addr().(*net.TCPAddr)
	return "127.0.0.1", addr.Port, func() {
		_ = ln.Close()
		wg.Wait()
	}
}

func TestProbeScriptDashSafeAnd1PanelMetrics(t *testing.T) {
	if strings.Contains(probeScript, "$((sshd") || strings.Contains(probeScript, "$((( ") {
		t.Fatalf("probeScript must not contain dash-incompatible $((subshell)) syntax")
	}
	if !strings.Contains(probeScript, "/usr/sbin") || !strings.Contains(probeScript, "/www/server") {
		t.Fatalf("probeScript must augment PATH with /usr/sbin and panel bin paths")
	}

	host, port, stop := startScriptedSSHServer(t, "pass123", func(_ string) (string, uint32) {
		out := strings.Join([]string{
			"OS=Debian GNU/Linux 12 (bookworm)",
			"DISTRO=debian",
			"HN=prod-hk-01",
			"KRN=6.1.0-26-amd64",
			"ARCH=x86_64",
			"CPUMODEL=AMD EPYC 7B13",
			"IP=203.0.113.10",
			"TZ=Asia/Shanghai",
			"TCPCC=bbr",
			"UP=18 days, 4 hours",
			"CORES=4",
			"LOAD=0.42",
			"LOAD5=0.38",
			"LOAD15=0.31",
			"CPU=17",
			"CPUF=17.4",
			"MEM=43",
			"MEMF=42.8",
			"MEM_USED=3506",
			"MEM_TOT=8192",
			"SWAP_USED=128",
			"SWAP_TOT=2048",
			"DSK=32",
			"DSKF=31.5",
			"DSK_U=12.6",
			"DSK_T=40.0",
			"MOUNTS=/|13212057|41943040|32|31.5;/data|136734310|209715200|65|65.2",
			"NET_RX=104857600",
			"NET_TX=52428800",
			"CNT_SVC=19",
			"CNT_DK_RUN=6",
			"CNT_DK_ALL=7",
			"CNT_PORTS=11",
			"PANEL_KIND=1panel",
			"PANEL_DIR=/opt/1panel",
			"PANEL_PORT=28080",
			"PANEL_ACT=1",
			"PANEL_VER=v1.10.20-lts",
			"SSHD_PW=no",
			"CAPS=caddy cron docker systemd ufw",
			"__BERTH_PROBE_OK__=1",
		}, "\n") + "\n"
		return out, 0
	})
	defer stop()

	dataDir := t.TempDir()
	secrets := &memSecretStore{}
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())
	mgr := NewManager(dataDir, tel, secrets)
	defer mgr.Close()

	saved, err := mgr.SaveHost(context.Background(), HostEntry{
		Name:     "prod-hk",
		Host:     host,
		Port:     port,
		User:     "root",
		AuthMode: "password",
		EnvTag:   "prod",
	}, "pass123", safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("SaveHost: %v", err)
	}
	res, err := mgr.TestConnection(context.Background(), saved.ID)
	if err != nil {
		t.Fatalf("TestConnection: %v", err)
	}
	if res.HostKey == nil {
		t.Fatalf("expected TOFU host_key challenge on first connect")
	}
	if err := mgr.TrustHostKey(context.Background(), saved.ID, safety.ConfirmToken{
		Confirmed:  true,
		PlanID:     res.HostKey.PlanID,
		PlanDigest: res.HostKey.PlanDigest,
	}); err != nil {
		t.Fatalf("TrustHostKey: %v", err)
	}

	snap, err := mgr.ProbeHost(context.Background(), saved.ID)
	if err != nil {
		t.Fatalf("ProbeHost: %v", err)
	}
	if !snap.Reachable || snap.CPUPercentFloat != 17.4 || snap.MemPercentFloat != 42.8 {
		t.Fatalf("unexpected probe floats: %+v", snap)
	}
	if snap.Hostname != "prod-hk-01" || snap.TCPCongestion != "bbr" || snap.RunningContainers != 6 {
		t.Fatalf("unexpected system metadata: %+v", snap)
	}
	if len(snap.Disks) != 2 || snap.Disks[1].Mount != "/data" || snap.Disks[1].Percent != 65 {
		t.Fatalf("unexpected parsed mounts: %+v", snap.Disks)
	}
	if snap.Panel == nil || snap.Panel.Kind != "1panel" || snap.Panel.Port != 28080 || !snap.Panel.Active {
		t.Fatalf("expected detected 1Panel info, got %+v", snap.Panel)
	}
}

func TestVPSExpiryLifecycleAndGroupRenameRollback(t *testing.T) {
	in5Days := time.Now().AddDate(0, 0, 5).Format("2006-01-02")
	days := computeDaysUntilExpiry(in5Days)
	if days == nil || *days != 5 {
		t.Fatalf("expected 5 days until expiry, got %v", days)
	}

	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())
	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()

	tok := safety.ConfirmToken{Confirmed: true}
	h1, err := mgr.SaveHost(context.Background(), HostEntry{
		Name:         "hk-edge-1",
		Group:        "亚太节点",
		Starred:      true,
		Host:         "198.51.100.11",
		Port:         22,
		User:         "root",
		AuthMode:     "agent",
		Provider:     "Bandwagon",
		ExpiresAt:    in5Days,
		BillingCycle: "yearly",
		RenewURL:     "https://bwh81.net/clientarea.php",
	}, "", tok)
	if err != nil {
		t.Fatalf("SaveHost h1: %v", err)
	}
	if h1.DaysUntilExpiry == nil || *h1.DaysUntilExpiry != 5 || !h1.Starred || h1.Group != "亚太节点" {
		t.Fatalf("unexpected saved host lifecycle fields: %+v", h1)
	}

	updatedCount, err := mgr.RenameGroup(context.Background(), "亚太节点", "香港精品网", tok)
	if err != nil || updatedCount != 1 {
		t.Fatalf("RenameGroup: count=%d err=%v", updatedCount, err)
	}
	hosts, err := mgr.List()
	if err != nil || len(hosts) != 1 || hosts[0].Group != "香港精品网" {
		t.Fatalf("expected renamed group, got %+v", hosts)
	}

	journals, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journals) == 0 {
		t.Fatalf("expected journal entry for RenameGroup: %v", err)
	}
	if _, err := safety.RollbackJournal(context.Background(), dataDir, journals[0].OperationID, tok); err != nil {
		t.Fatalf("Rollback RenameGroup: %v", err)
	}
	afterRollback, _ := mgr.List()
	if len(afterRollback) != 1 || afterRollback[0].Group != "亚太节点" {
		t.Fatalf("expected group restored to 亚太节点 after rollback, got %+v", afterRollback)
	}
}

func TestPTY64KBRingBufferUTF8BoundaryAndReattach(t *testing.T) {
	ts := &terminalSession{}
	unit := "部署进度正常喵！🚀\r\n"
	repeats := (ptyRingBufferCap / len(unit)) + 300
	bigPayload := strings.Repeat(unit, repeats)
	ts.appendRing([]byte(bigPayload))

	replay := ts.snapshotReplay()
	if len(replay) > ptyRingBufferCap {
		t.Fatalf("ring buffer exceeded cap: %d > %d", len(replay), ptyRingBufferCap)
	}
	if !utf8.ValidString(replay) {
		t.Fatalf("ring buffer sliced mid-UTF-8 rune; replay is invalid UTF-8")
	}

	// End-to-end StartTerminal -> AttachTerminal -> CloseTerminal over live mock SSH
	host, port, stop := startScriptedSSHServer(t, "secret", func(_ string) (string, uint32) {
		return "ok\n", 0
	})
	defer stop()

	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())
	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()

	var receivedMu sync.Mutex
	var received strings.Builder
	onData := func(_, data string) {
		receivedMu.Lock()
		received.WriteString(data)
		receivedMu.Unlock()
	}

	saved, err := mgr.SaveHost(context.Background(), HostEntry{
		Name:     "pty-box",
		Host:     host,
		Port:     port,
		User:     "root",
		AuthMode: "password",
	}, "secret", safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatal(err)
	}
	testRes, err := mgr.TestConnection(context.Background(), saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	_ = mgr.TrustHostKey(context.Background(), saved.ID, safety.ConfirmToken{
		Confirmed:  true,
		PlanID:     testRes.HostKey.PlanID,
		PlanDigest: testRes.HostKey.PlanDigest,
	})

	sess, err := mgr.OpenTerminal(context.Background(), saved.ID, 100, 30, safety.ConfirmToken{Confirmed: true}, onData, nil)
	if err != nil {
		t.Fatalf("OpenTerminal: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		att, aErr := mgr.AttachTerminal(sess.SessionID, 120, 36, onData, nil)
		if aErr == nil && strings.Contains(att.Replay, "berth-pty-ready") {
			if att.Session.Cols != 120 || att.Session.Rows != 36 {
				t.Fatalf("expected updated dimensions on AttachTerminal, got %+v", att.Session)
			}
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	activeList := mgr.ListTerminals()
	if len(activeList) != 1 || activeList[0].SessionID != sess.SessionID {
		t.Fatalf("expected 1 active daemon PTY session, got %+v", activeList)
	}
	if err := mgr.CloseTerminal(sess.SessionID); err != nil {
		t.Fatalf("CloseTerminal: %v", err)
	}
	if len(mgr.ListTerminals()) != 0 {
		t.Fatalf("expected PTY session closed after explicit CloseTerminal")
	}
}

func TestParseCronBaoTaJoinAndProtectedProcessGuard(t *testing.T) {
	raw := strings.Join([]string{
		"__BERTH_BT_MAP__",
		"abc123def\t备份网站[example.com]",
		"__BERTH_CRON__",
		"30 2 * * * /www/server/cron/abc123def >> /www/server/cron/abc123def.log 2>&1",
		"# __BERTH_PAUSED__ 0 4 * * * /usr/local/bin/cleanup.sh",
	}, "\n")
	items := parseRemoteCronOutput(raw)
	if len(items) != 2 {
		t.Fatalf("expected 2 cron items, got %+v", items)
	}
	if items[0].Source != "bt-panel" || items[0].Title != "备份网站[example.com]" || !items[0].Enabled {
		t.Fatalf("unexpected BaoTa cron item: %+v", items[0])
	}
	if items[1].Enabled || items[1].Command != "/usr/local/bin/cleanup.sh" {
		t.Fatalf("unexpected paused cron item: %+v", items[1])
	}
	if !isProtectedRemoteProcess(1, "systemd") || !isProtectedRemoteProcess(842, "sshd") {
		t.Fatalf("expected PID 1 and sshd to be protected from kill")
	}
	if isProtectedRemoteProcess(2345, "node") {
		t.Fatalf("expected regular app process node not to be protected")
	}
}

func TestBackupPolicyValidationAndLocalVaultPrune(t *testing.T) {
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())
	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()

	tok := safety.ConfirmToken{Confirmed: true}
	src, err := mgr.SaveHost(context.Background(), HostEntry{
		Name:     "prod-a",
		Host:     "198.51.100.21",
		Port:     22,
		User:     "root",
		AuthMode: "agent",
	}, "", tok)
	if err != nil {
		t.Fatal(err)
	}

	vaultDir := filepath.Join(dataDir, "test-vault")
	policy, err := mgr.SaveBackupPolicy(context.Background(), BackupPolicy{
		Title:         "每日增量归档到本机",
		SourceHostID:  src.ID,
		TargetKind:    "local_vault",
		TargetDir:     vaultDir,
		Schedule:      "20 3 * * *",
		KeepCount:     2,
		DumpDatabases: true,
		ExtraPaths:    []string{"/etc/caddy"},
		Enabled:       true,
	}, tok)
	if err != nil {
		t.Fatalf("SaveBackupPolicy: %v", err)
	}
	if policy.ID == "" {
		t.Fatalf("expected generated policy ID")
	}

	// Save workspace & asset TOML files and verify config.Store strict schema=1 check passes with zero diagnostics!
	if _, err := mgr.SaveWorkspaceState(context.Background(), SSHWorkspaceState{
		Schema:   1,
		SideOpen: true,
		SideTab:  "ops",
		Tabs:     []WorkspaceTabSpec{{TabID: "t1", HostID: src.ID, SplitMode: "none"}},
	}, tok); err != nil {
		t.Fatalf("SaveWorkspaceState: %v", err)
	}
	if _, err := mgr.SaveHostAssets(context.Background(), src.ID, HostAssetProfile{
		ExtraStackDirs: []string{"/data/compose"},
	}, tok); err != nil {
		t.Fatalf("SaveHostAssets: %v", err)
	}

	store, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatalf("config.NewStore: %v", err)
	}
	snap, diags := store.Snapshot()
	if len(diags) > 0 {
		t.Fatalf("unexpected config diagnostics: %+v", diags)
	}
	if len(snap.HostAdapters) == 0 || len(snap.StackTemplates) == 0 || len(snap.DBDumpHooks) == 0 {
		t.Fatalf("expected builtin/host-adapters.toml loaded into config snapshot, got adapters=%d templates=%d hooks=%d",
			len(snap.HostAdapters), len(snap.StackTemplates), len(snap.DBDumpHooks))
	}

	// Verify content-addressed local vault pruning keeps newest 2 snapshots & GCs orphaned blobs while keeping shared blobs
	shaOld := strings.Repeat("a", 64)
	shaShared := strings.Repeat("b", 64)
	shaNew := strings.Repeat("c", 64)
	for _, sha := range []string{shaOld, shaShared, shaNew} {
		blobDir := filepath.Join(vaultDir, "_blobs", sha[:2])
		if err := os.MkdirAll(blobDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(blobDir, sha), []byte("data-"+sha[:4]), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeSnap := func(ts string, hashes ...string) {
		sDir := filepath.Join(vaultDir, "snapshots", ts)
		_ = os.MkdirAll(sDir, 0o700)
		var entries []VaultFileEntry
		for i, h := range hashes {
			entries = append(entries, VaultFileEntry{RemotePath: "/etc/f" + string(rune('0'+i)), SHA256: h, Size: 9})
		}
		_ = safety.WriteJSONAtomic(filepath.Join(sDir, "manifest.json"), BackupVaultManifest{
			Schema:     1,
			SnapshotID: ts,
			PolicyID:   policy.ID,
			Entries:    entries,
		})
	}
	writeSnap("20261128-032000", shaOld, shaShared)
	writeSnap("20261129-032000", shaShared)
	writeSnap("20261130-032000", shaShared, shaNew)

	pruneLocalVault(vaultDir, 2)

	if _, err := os.Stat(filepath.Join(vaultDir, "snapshots", "20261128-032000")); !os.IsNotExist(err) {
		t.Fatalf("expected oldest snapshot 20261128-032000 pruned")
	}
	if _, err := os.Stat(filepath.Join(vaultDir, "_blobs", shaOld[:2], shaOld)); !os.IsNotExist(err) {
		t.Fatalf("expected unreferenced blob shaOld garbage-collected")
	}
	if _, err := os.Stat(filepath.Join(vaultDir, "_blobs", shaShared[:2], shaShared)); err != nil {
		t.Fatalf("expected shared blob preserved: %v", err)
	}
	if _, err := os.Stat(filepath.Join(vaultDir, "_blobs", shaNew[:2], shaNew)); err != nil {
		t.Fatalf("expected newest blob preserved: %v", err)
	}
}

func TestHostScopedConfirmationMultiHostAndSFTPTunnel(t *testing.T) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}
	unconfirmed := safety.ConfirmToken{}

	srcSrv, err := sshtest.Start(sshtest.Config{
		AcceptPassword: "srcpw",
		HostName:       "src-node",
	})
	if err != nil {
		t.Fatalf("start src sshtest: %v", err)
	}
	defer func() { _ = srcSrv.Close() }()

	dstSrv, err := sshtest.Start(sshtest.Config{
		AcceptPassword: "dstpw",
		HostName:       "dst-node",
		HostTag:        "target",
		ExecHandler: func(cmd string, _ string) (string, uint32) {
			switch {
			case strings.Contains(cmd, ".pub"):
				return "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockBackupPullKeyData mock@dst\n", 0
			case strings.Contains(cmd, "/etc/berth-backup/jobs/"):
				return "BERTH_SNAP_DONE|20261203-010203|4096\n", 0
			default:
				return "ok\n", 0
			}
		},
	})
	if err != nil {
		t.Fatalf("start dst sshtest: %v", err)
	}
	defer func() { _ = dstSrv.Close() }()

	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tel.Shutdown(ctx) }()

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()

	home := t.TempDir()
	mgr.homeDirFn = func() (string, error) { return home, nil }
	khPath := filepath.Join(home, ".ssh", "known_hosts")
	if err := os.MkdirAll(filepath.Dir(khPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(khPath, []byte(srcSrv.KnownHostsLine()+"\n"+dstSrv.KnownHostsLine()+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	srcHost, err := mgr.SaveHost(ctx, HostEntry{
		Name: "src-prod", Host: srcSrv.Host, Port: srcSrv.Port, User: "root", AuthMode: "password", EnvTag: "prod",
	}, "srcpw", tok)
	if err != nil {
		t.Fatalf("SaveHost src: %v", err)
	}
	dstHost, err := mgr.SaveHost(ctx, HostEntry{
		Name: "dst-prod", Host: dstSrv.Host, Port: dstSrv.Port, User: "root", AuthMode: "password", EnvTag: "prod",
	}, "dstpw", tok)
	if err != nil {
		t.Fatalf("SaveHost dst: %v", err)
	}

	// 1. GrantSessionApproval("hosts:...") validation & scoping.
	for _, badScope := range []string{"hosts:", "hosts: ", "hosts:" + srcHost.ID + ",missing-host", "host:", "host:missing"} {
		if _, gErr := mgr.GrantSessionApproval(15, badScope, tok); gErr == nil {
			t.Fatalf("expected GrantSessionApproval(%q) to fail", badScope)
		}
		if mgr.HasActiveSessionApproval() || mgr.HasActiveApprovalFor(srcHost.ID) || mgr.HasActiveApprovalFor(dstHost.ID) {
			t.Fatalf("invalid GrantSessionApproval(%q) leaked grant", badScope)
		}
	}

	// 2. Grant source-only approval: local_vault works, cross-host backup/restore/migration MUST fail!
	if _, gErr := mgr.GrantSessionApproval(15, "hosts:"+srcHost.ID, tok); gErr != nil {
		t.Fatalf("GrantSessionApproval source only: %v", gErr)
	}
	if !mgr.HasActiveApprovalFor(srcHost.ID) || mgr.HasActiveApprovalFor(dstHost.ID) || mgr.HasActiveSessionApproval() {
		t.Fatalf("expected source-only host grant without global grant")
	}

	// local_vault backup save & SFTP on approved srcHost succeed without Confirmed=true.
	localPolicy, err := mgr.SaveBackupPolicy(ctx, BackupPolicy{
		ID:           "local-src",
		Title:        "Local Src",
		SourceHostID: srcHost.ID,
		TargetKind:   "local_vault",
		TargetDir:    "@vault",
		ExtraPaths:   []string{"/etc/nginx"},
	}, unconfirmed)
	if err != nil {
		t.Fatalf("expected source-approved local_vault SaveBackupPolicy to succeed, got %v", err)
	}
	_ = localPolicy

	if _, err := mgr.WriteRemoteFile(ctx, srcHost.ID, "/tmp/approved.txt", []byte("hi"), false, unconfirmed); err != nil {
		t.Fatalf("expected host-approved WriteRemoteFile to succeed, got %v", err)
	}
	uploadSrc := filepath.Join(t.TempDir(), "up.txt")
	_ = os.WriteFile(uploadSrc, []byte("upload-body"), 0o600)
	if _, err := mgr.UploadFile(ctx, srcHost.ID, uploadSrc, "/tmp/up.txt", false, unconfirmed); err != nil {
		t.Fatalf("expected host-approved UploadFile to succeed, got %v", err)
	}
	if _, err := mgr.MkdirRemote(ctx, srcHost.ID, "/tmp/sub", unconfirmed); err != nil {
		t.Fatalf("expected host-approved MkdirRemote to succeed, got %v", err)
	}
	if _, err := mgr.RenameRemote(ctx, srcHost.ID, "/tmp/up.txt", "up2.txt", unconfirmed); err != nil {
		t.Fatalf("expected host-approved RenameRemote to succeed, got %v", err)
	}
	if err := mgr.ChmodRemote(ctx, srcHost.ID, "/tmp/up2.txt", "0640", unconfirmed); err != nil {
		t.Fatalf("expected host-approved ChmodRemote to succeed, got %v", err)
	}
	dlPath := filepath.Join(t.TempDir(), "approved.txt")
	if _, err := mgr.DownloadFile(ctx, srcHost.ID, "/tmp/approved.txt", dlPath, unconfirmed); err != nil {
		t.Fatalf("expected host-approved DownloadFile to succeed, got %v", err)
	}
	if err := mgr.RemoveRemote(ctx, srcHost.ID, "/tmp/approved.txt", unconfirmed); err != nil {
		t.Fatalf("expected host-approved RemoveRemote to succeed, got %v", err)
	}
	// Unapproved dstHost MUST reject unconfirmed SFTP mutations.
	if _, err := mgr.WriteRemoteFile(ctx, dstHost.ID, "/tmp/blocked.txt", []byte("no"), false, unconfirmed); err == nil {
		t.Fatalf("expected unapproved WriteRemoteFile on dstHost to reject")
	}
	if _, err := mgr.DownloadFile(ctx, dstHost.ID, "/etc/nginx/nginx.conf", filepath.Join(t.TempDir(), "x"), unconfirmed); err == nil {
		t.Fatalf("expected unapproved DownloadFile on dstHost to reject")
	}
	if err := mgr.RemoveRemote(ctx, dstHost.ID, "/etc/nginx/nginx.conf", unconfirmed); err == nil {
		t.Fatalf("expected unapproved RemoveRemote on dstHost to reject")
	}

	// StartTunnel rejects unapproved dstHost, allows approved srcHost.
	if _, err := mgr.StartTunnel(ctx, TunnelSpec{HostID: dstHost.ID, RemotePort: 80}, unconfirmed); err == nil {
		t.Fatalf("expected StartTunnel on unapproved dstHost without Confirmed to fail")
	}
	tun, err := mgr.StartTunnel(ctx, TunnelSpec{HostID: srcHost.ID, RemotePort: 80}, unconfirmed)
	if err != nil {
		t.Fatalf("expected host-approved StartTunnel to succeed, got %v", err)
	}
	_ = mgr.StopTunnel(tun.ID)

	// Cross-host backup policy save / run / restore / migration MUST reject source-only approval when confirmed=false!
	crossSpec := BackupPolicy{
		ID:           "cross-src-dst",
		Title:        "Cross Src Dst",
		SourceHostID: srcHost.ID,
		TargetKind:   "remote_host",
		TargetHostID: dstHost.ID,
		TargetDir:    "/var/backups/berth/cross-src-dst",
		ExtraPaths:   []string{"/etc/nginx"},
	}
	if err := mgr.CheckBackupPolicyConfirm(crossSpec, unconfirmed); err == nil {
		t.Fatalf("expected CheckBackupPolicyConfirm to reject source-only approval")
	}
	if _, err := mgr.SaveBackupPolicy(ctx, crossSpec, unconfirmed); err == nil {
		t.Fatalf("expected SaveBackupPolicy remote_host to reject source-only approval")
	}

	// Save cross-host policy explicitly with Confirmed=true, then verify source-only run/restore/migrate still reject unconfirmed!
	if _, err := mgr.SaveBackupPolicy(ctx, crossSpec, tok); err != nil {
		t.Fatalf("SaveBackupPolicy with Confirmed=true failed: %v", err)
	}
	if err := mgr.CheckBackupRunConfirm(crossSpec.ID, unconfirmed); err == nil {
		t.Fatalf("expected CheckBackupRunConfirm to reject source-only approval")
	}
	if _, err := mgr.RunBackupNow(ctx, crossSpec.ID, unconfirmed, nil); err == nil {
		t.Fatalf("expected RunBackupNow to reject source-only approval")
	}
	if err := mgr.CheckBackupRestoreConfirm(crossSpec.ID, dstHost.ID, unconfirmed); err == nil {
		t.Fatalf("expected CheckBackupRestoreConfirm to reject source-only approval")
	}
	if err := mgr.RestoreBackupSnapshot(ctx, crossSpec.ID, "20261201-010203", dstHost.ID, unconfirmed, nil); err == nil {
		t.Fatalf("expected RestoreBackupSnapshot to reject source-only approval")
	}
	migSpec := MigrationSpec{SourceHostID: srcHost.ID, TargetHostID: dstHost.ID, Mode: "site"}
	if err := mgr.CheckMigrationConfirm(migSpec, unconfirmed); err == nil {
		t.Fatalf("expected CheckMigrationConfirm to reject source-only approval")
	}
	if _, err := mgr.RunHostMigration(ctx, migSpec, unconfirmed, nil); err == nil {
		t.Fatalf("expected RunHostMigration to reject source-only approval")
	}

	// 3. Grant dual-host approval via hosts:<src>,<dst>: confirm checks pass without touching global grant!
	if _, gErr := mgr.GrantSessionApproval(15, "hosts:"+srcHost.ID+", "+dstHost.ID, tok); gErr != nil {
		t.Fatalf("GrantSessionApproval dual hosts: %v", gErr)
	}
	if mgr.HasActiveSessionApproval() {
		t.Fatalf("hosts: grant must NOT enable global session approval")
	}
	if err := mgr.CheckBackupPolicyConfirm(crossSpec, unconfirmed); err != nil {
		t.Fatalf("expected dual-host CheckBackupPolicyConfirm to pass: %v", err)
	}
	if err := mgr.CheckBackupRunConfirm(crossSpec.ID, unconfirmed); err != nil {
		t.Fatalf("expected dual-host CheckBackupRunConfirm to pass: %v", err)
	}
	if err := mgr.CheckBackupRestoreConfirm(crossSpec.ID, dstHost.ID, unconfirmed); err != nil {
		t.Fatalf("expected dual-host CheckBackupRestoreConfirm to pass: %v", err)
	}
	if err := mgr.CheckMigrationConfirm(migSpec, unconfirmed); err != nil {
		t.Fatalf("expected dual-host CheckMigrationConfirm to pass: %v", err)
	}
	if _, err := mgr.RunBackupNow(ctx, crossSpec.ID, unconfirmed, nil); err != nil {
		t.Fatalf("expected dual-host RunBackupNow to pass over sshtest, got %v", err)
	}

	// Revoke one host via hosts: and confirm dual-host operations fail again.
	mgr.RevokeSessionApproval("hosts:" + dstHost.ID)
	if !mgr.HasActiveApprovalFor(srcHost.ID) || mgr.HasActiveApprovalFor(dstHost.ID) {
		t.Fatalf("expected RevokeSessionApproval(hosts:dst) to keep src approved and revoke dst")
	}
	if err := mgr.CheckBackupRunConfirm(crossSpec.ID, unconfirmed); err == nil {
		t.Fatalf("expected CheckBackupRunConfirm to reject after revoking dstHost")
	}
	if err := mgr.DeleteBackupPolicy(ctx, crossSpec.ID, unconfirmed); err == nil {
		t.Fatalf("expected DeleteBackupPolicy to reject after revoking dstHost")
	}
	mgr.RevokeSessionApproval("hosts:" + srcHost.ID + "," + dstHost.ID)
	if mgr.HasActiveApprovalFor(srcHost.ID) || mgr.HasActiveApprovalFor(dstHost.ID) {
		t.Fatalf("expected both host grants cleared")
	}
}
