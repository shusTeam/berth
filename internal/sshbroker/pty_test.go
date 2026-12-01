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
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

type mockPTYRecord struct {
	mu           sync.Mutex
	ptyTerm      string
	initCols     uint32
	initRows     uint32
	resizeCols   uint32
	resizeRows   uint32
	shellStarted bool
}

func startMockPTYSSHServer(t *testing.T, acceptPass string) (host string, port int, rec *mockPTYRecord, stop func()) {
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

	rec = &mockPTYRecord{}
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
						defer channel.Close()
						for req := range in {
							switch req.Type {
							case "pty-req":
								if len(req.Payload) >= 4 {
									termLen := binary.BigEndian.Uint32(req.Payload[:4])
									off := 4 + int(termLen)
									if len(req.Payload) >= off+8 {
										rec.mu.Lock()
										rec.ptyTerm = string(req.Payload[4:off])
										rec.initCols = binary.BigEndian.Uint32(req.Payload[off : off+4])
										rec.initRows = binary.BigEndian.Uint32(req.Payload[off+4 : off+8])
										rec.mu.Unlock()
									}
								}
								if req.WantReply {
									_ = req.Reply(true, nil)
								}
							case "window-change":
								if len(req.Payload) >= 8 {
									rec.mu.Lock()
									rec.resizeCols = binary.BigEndian.Uint32(req.Payload[0:4])
									rec.resizeRows = binary.BigEndian.Uint32(req.Payload[4:8])
									rec.mu.Unlock()
								}
								if req.WantReply {
									_ = req.Reply(true, nil)
								}
							case "shell":
								rec.mu.Lock()
								rec.shellStarted = true
								rec.mu.Unlock()
								if req.WantReply {
									_ = req.Reply(true, nil)
								}
								_, _ = channel.Write([]byte("ready> "))
								go func() {
									buf := make([]byte, 1024)
									for {
										n, rErr := channel.Read(buf)
										if n > 0 {
											_, _ = channel.Write([]byte("echo:" + string(buf[:n])))
										}
										if rErr != nil {
											return
										}
									}
								}()
							case "exec":
								if req.WantReply {
									_ = req.Reply(true, nil)
								}
								cmdText := ""
								if len(req.Payload) >= 4 {
									l := binary.BigEndian.Uint32(req.Payload[:4])
									if len(req.Payload) >= 4+int(l) {
										cmdText = string(req.Payload[4 : 4+int(l)])
									}
								}
								if strings.Contains(cmdText, "__BERTH_SERVICES__") {
									_, _ = channel.Write([]byte("__BERTH_SERVICES__\nnginx.service loaded active running Nginx HTTP Server\n__BERTH_DOCKER__\nabc123\tweb\tnginx:1.27\trunning\tUp 2 hours\t0.0.0.0:80->80/tcp\n__BERTH_PORTS__\ntcp LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:((\"nginx\",pid=42,fd=6))\n"))
								} else {
									_, _ = channel.Write([]byte("ran:" + cmdText + "\n"))
								}
								var status [4]byte
								binary.BigEndian.PutUint32(status[:], 0)
								_, _ = channel.SendRequest("exit-status", false, status[:])
								return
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

	tcpAddr := ln.Addr().(*net.TCPAddr)
	return "127.0.0.1", tcpAddr.Port, rec, func() {
		_ = ln.Close()
		wg.Wait()
	}
}

func startMockJumpSSHServer(t *testing.T, acceptPass string) (host string, port int, stop func()) {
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
					if newChan.ChannelType() != "direct-tcpip" {
						_ = newChan.Reject(gossh.UnknownChannelType, "unsupported")
						continue
					}
					var payload struct {
						DestHost string
						DestPort uint32
						OrigHost string
						OrigPort uint32
					}
					if err := gossh.Unmarshal(newChan.ExtraData(), &payload); err != nil {
						_ = newChan.Reject(gossh.ConnectionFailed, err.Error())
						continue
					}
					targetConn, dErr := net.DialTimeout("tcp", net.JoinHostPort(payload.DestHost, itoaPort(int(payload.DestPort))), 3*time.Second)
					if dErr != nil {
						_ = newChan.Reject(gossh.ConnectionFailed, dErr.Error())
						continue
					}
					ch, chReqs, aErr := newChan.Accept()
					if aErr != nil {
						_ = targetConn.Close()
						continue
					}
					go gossh.DiscardRequests(chReqs)
					go func() {
						defer ch.Close()
						defer targetConn.Close()
						_, _ = io.Copy(targetConn, ch)
					}()
					go func() {
						defer ch.Close()
						defer targetConn.Close()
						_, _ = io.Copy(ch, targetConn)
					}()
				}
			}(conn)
		}
	}()

	tcpAddr := ln.Addr().(*net.TCPAddr)
	return "127.0.0.1", tcpAddr.Port, func() {
		_ = ln.Close()
		wg.Wait()
	}
}

func itoaPort(p int) string {
	return strconv.Itoa(p)
}

func trustTwoHosts(t *testing.T, home, h1 string, p1 int, h2 string, p2 int) {
	t.Helper()
	kh := filepath.Join(home, ".ssh", "known_hosts")
	if err := os.MkdirAll(filepath.Dir(kh), 0o700); err != nil {
		t.Fatal(err)
	}
	var lines []string
	for _, hp := range []struct {
		h string
		p int
	}{{h1, p1}, {h2, p2}} {
		addr := net.JoinHostPort(hp.h, strconv.Itoa(hp.p))
		key, err := scanHostKey(context.Background(), addr, "ssh-ed25519")
		if err != nil {
			t.Fatalf("scanHostKey %s: %v", addr, err)
		}
		lines = append(lines, knownhosts.Line([]string{knownhosts.Normalize(addr)}, key))
	}
	if err := os.WriteFile(kh, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestOpenWriteResizeCloseTerminal(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	host, port, rec, stopSrv := startMockPTYSSHServer(t, "pty-secret")
	defer stopSrv()

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()
	trustMockHost(t, mgr, host, port)
	tok := safety.ConfirmToken{Confirmed: true}

	_, err = mgr.SaveHost(ctx, HostEntry{
		ID:       "prod-pty",
		Name:     "Prod PTY",
		Host:     host,
		Port:     port,
		User:     "ops",
		AuthMode: "password",
		EnvTag:   "prod",
	}, "pty-secret", tok)
	if err != nil {
		t.Fatal(err)
	}

	// Unconfirmed prod host terminal open must be rejected.
	if _, err := mgr.OpenTerminal(ctx, "prod-pty", 80, 24, safety.ConfirmToken{}, nil, nil); err == nil {
		t.Fatalf("expected unconfirmed OpenTerminal on prod host to fail")
	}

	dataCh := make(chan string, 16)
	exitCh := make(chan string, 1)

	info, err := mgr.OpenTerminal(
		ctx,
		"prod-pty",
		120,
		36,
		tok,
		func(sid, chunk string) {
			if sid != "" {
				dataCh <- chunk
			}
		},
		func(_ string, errStr string) {
			exitCh <- errStr
		},
	)
	if err != nil {
		t.Fatalf("OpenTerminal failed: %v", err)
	}
	if info.SessionID == "" || info.HostID != "prod-pty" || info.HostLabel != "Prod PTY" {
		t.Fatalf("unexpected TerminalSessionInfo: %+v", info)
	}

	if stats := mgr.Stats(); stats.ActiveChannels != 1 {
		t.Fatalf("expected 1 active channel while terminal is open, got %d", stats.ActiveChannels)
	}

	// Wait for prompt and echo after WriteTerminal.
	if err := mgr.WriteTerminal(info.SessionID, "pwd\n"); err != nil {
		t.Fatalf("WriteTerminal failed: %v", err)
	}
	var collected strings.Builder
	deadline := time.After(3 * time.Second)
	for !strings.Contains(collected.String(), "echo:pwd\n") {
		select {
		case chunk := <-dataCh:
			collected.WriteString(chunk)
		case <-deadline:
			t.Fatalf("timed out waiting for terminal echo, got %q", collected.String())
		}
	}

	if err := mgr.ResizeTerminal(info.SessionID, 0, 10); err == nil {
		t.Fatalf("expected invalid ResizeTerminal to fail")
	}
	if err := mgr.ResizeTerminal(info.SessionID, 132, 42); err != nil {
		t.Fatalf("ResizeTerminal failed: %v", err)
	}
	// Give mock server a brief moment to process window-change.
	time.Sleep(50 * time.Millisecond)

	rec.mu.Lock()
	if rec.ptyTerm != "xterm-256color" || rec.initCols != 120 || rec.initRows != 36 || !rec.shellStarted {
		rec.mu.Unlock()
		t.Fatalf("unexpected pty-req record: %+v", rec)
	}
	if rec.resizeCols != 132 || rec.resizeRows != 42 {
		rec.mu.Unlock()
		t.Fatalf("expected window-change 132x42, got %dx%d", rec.resizeCols, rec.resizeRows)
	}
	rec.mu.Unlock()

	if err := mgr.CloseTerminal(info.SessionID); err != nil {
		t.Fatalf("CloseTerminal failed: %v", err)
	}
	// Idempotent second close
	if err := mgr.CloseTerminal(info.SessionID); err != nil {
		t.Fatalf("second CloseTerminal failed: %v", err)
	}

	select {
	case exitErr := <-exitCh:
		if exitErr != "" {
			t.Fatalf("expected clean exit on CloseTerminal, got %q", exitErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for onExit")
	}

	if stats := mgr.Stats(); stats.ActiveChannels != 0 {
		t.Fatalf("expected 0 active channels after CloseTerminal, got %d", stats.ActiveChannels)
	}
}

func TestInspectHostOpsParserAndControlHostUnit(t *testing.T) {
	raw := `
__BERTH_SERVICES__
● nginx.service loaded active running A high performance web server
docker.service loaded active running Docker Application Container Engine

__BERTH_DOCKER__
c1a2b3	api-gw	ghcr.io/org/api:latest	running	Up 3 days	0.0.0.0:8080->8080/tcp
d4e5f6	worker	worker:v1	exited	Exited (0) 2 hours ago	

__BERTH_PORTS__
tcp   LISTEN 0      511          0.0.0.0:80        0.0.0.0:*    users:(("nginx",pid=1234,fd=6))
tcp   LISTEN 0      128             [::]:443          [::]:*    users:(("caddy",pid=2222,fd=8))
udp   UNCONN 0      0          127.0.0.53%lo:53    0.0.0.0:*
`
	snap := parseHostOpsOutput("h-1", raw)
	if snap.HostID != "h-1" || snap.SampledAt == "" {
		t.Fatalf("unexpected snapshot header: %+v", snap)
	}
	if len(snap.Services) != 2 || snap.Services[0].Unit != "nginx.service" || snap.Services[0].Description != "A high performance web server" {
		t.Fatalf("unexpected services parsed: %+v", snap.Services)
	}
	if len(snap.Containers) != 2 || snap.Containers[0].Name != "api-gw" || snap.Containers[0].Ports != "0.0.0.0:8080->8080/tcp" || snap.Containers[1].Ports != "" {
		t.Fatalf("unexpected containers parsed: %+v", snap.Containers)
	}
	if len(snap.Ports) != 3 || snap.Ports[0].Port != 80 || snap.Ports[0].Process != "nginx" || snap.Ports[1].LocalAddr != "::" || snap.Ports[1].Port != 443 || snap.Ports[2].Proto != "udp" || snap.Ports[2].Port != 53 {
		t.Fatalf("unexpected ports parsed: %+v", snap.Ports)
	}

	emptySnap := parseHostOpsOutput("empty", "")
	if emptySnap.Services == nil || emptySnap.Containers == nil || emptySnap.Ports == nil {
		t.Fatalf("expected non-nil empty slices in HostOpsSnapshot")
	}

	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	host, port, _, stopSrv := startMockPTYSSHServer(t, "ops-secret")
	defer stopSrv()

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()
	trustMockHost(t, mgr, host, port)
	tok := safety.ConfirmToken{Confirmed: true}

	_, err = mgr.SaveHost(ctx, HostEntry{
		ID:       "ops-box",
		Name:     "Ops Box",
		Host:     host,
		Port:     port,
		User:     "ops",
		AuthMode: "password",
	}, "ops-secret", tok)
	if err != nil {
		t.Fatal(err)
	}

	liveSnap, err := mgr.InspectHostOps(ctx, "ops-box")
	if err != nil {
		t.Fatalf("InspectHostOps failed: %v", err)
	}
	if len(liveSnap.Services) != 1 || len(liveSnap.Containers) != 1 || len(liveSnap.Ports) != 1 {
		t.Fatalf("unexpected live InspectHostOps result: %+v", liveSnap)
	}

	// Whitelist / injection checks
	badControlCases := []struct {
		kind, action, target string
	}{
		{"k8s", "restart", "nginx"},
		{"systemd", "kill", "nginx"},
		{"systemd", "restart", "-evil"},
		{"systemd", "restart", "nginx;whoami"},
		{"docker", "start", "api $(id)"},
		{"docker", "start", ""},
	}
	for _, tc := range badControlCases {
		if _, err := mgr.ControlHostUnit(ctx, "ops-box", tc.kind, tc.action, tc.target, tok); err == nil {
			t.Fatalf("expected ControlHostUnit to reject %+v", tc)
		}
	}

	// Requires confirmation when no session approval is active
	if _, err := mgr.ControlHostUnit(ctx, "ops-box", "systemd", "restart", "nginx.service", safety.ConfirmToken{}); err == nil {
		t.Fatalf("expected unconfirmed ControlHostUnit to fail")
	}

	res, err := mgr.ControlHostUnit(ctx, "ops-box", "docker", "reload", "api-gw", tok)
	if err != nil {
		t.Fatalf("ControlHostUnit docker reload failed: %v", err)
	}
	if !strings.Contains(res.Command, "docker restart -- api-gw") {
		t.Fatalf("expected docker reload to map to restart, got %q", res.Command)
	}
}

func TestParseOpenSSHConfigProxyJumpAndMultiHopDial(t *testing.T) {
	raw := `
Host *
  ProxyJump bastion-default

Host app-prod
  HostName 10.0.1.10
  User deploy
  ProxyJump none, jump-1.internal:2222

Host app-direct
  HostName 10.0.1.11
  ProxyJump none

Host app-inherit
  HostName 10.0.1.12

Host bad-jump
  HostName 10.0.1.13
  ProxyJump jump;whoami
`
	cands := ParseOpenSSHConfig(raw, "/fake/config", t.TempDir())
	byAlias := map[string]ConfigHostCandidate{}
	for _, c := range cands {
		byAlias[c.Alias] = c
	}
	if len(cands) != 3 {
		t.Fatalf("expected 3 valid candidates (bad-jump filtered), got %d: %+v", len(cands), cands)
	}
	if byAlias["app-prod"].ProxyJump != "jump-1.internal:2222" {
		t.Fatalf("expected first non-none ProxyJump, got %q", byAlias["app-prod"].ProxyJump)
	}
	if byAlias["app-direct"].ProxyJump != "" {
		t.Fatalf("expected ProxyJump none to override Host *, got %q", byAlias["app-direct"].ProxyJump)
	}
	if byAlias["app-inherit"].ProxyJump != "bastion-default" {
		t.Fatalf("expected Host * ProxyJump inheritance, got %q", byAlias["app-inherit"].ProxyJump)
	}

	// End-to-end ProxyJump via saved bastion host
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	jumpHost, jumpPort, stopJump := startMockJumpSSHServer(t, "jump-pw")
	defer stopJump()
	targetHost, targetPort, _, stopTarget := startMockPTYSSHServer(t, "target-pw")
	defer stopTarget()

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()

	// Trust both jump and target host keys in same home dir.
	home := t.TempDir()
	mgr.homeDirFn = func() (string, error) { return home, nil }
	trustTwoHosts(t, home, jumpHost, jumpPort, targetHost, targetPort)

	tok := safety.ConfirmToken{Confirmed: true}
	if _, err := mgr.SaveHost(ctx, HostEntry{
		ID:       "bastion",
		Name:     "Bastion",
		Host:     jumpHost,
		Port:     jumpPort,
		User:     "jumpuser",
		AuthMode: "password",
	}, "jump-pw", tok); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SaveHost(ctx, HostEntry{
		ID:        "internal-app",
		Name:      "Internal App",
		Host:      targetHost,
		Port:      targetPort,
		User:      "appuser",
		AuthMode:  "password",
		ProxyJump: "bastion",
	}, "target-pw", tok); err != nil {
		t.Fatal(err)
	}

	testRes, err := mgr.TestConnection(ctx, "internal-app")
	if err != nil || !testRes.Reachable {
		t.Fatalf("expected ProxyJump TestConnection to succeed, res=%+v err=%v", testRes, err)
	}

	execRes, err := mgr.Exec(ctx, "internal-app", "uname -a", tok)
	if err != nil || !strings.Contains(execRes.Output, "ran:uname -a") {
		t.Fatalf("expected ProxyJump Exec to succeed, res=%+v err=%v", execRes, err)
	}

	// Self-referencing ProxyJump must be rejected rather than recursing infinitely.
	if _, err := mgr.SaveHost(ctx, HostEntry{
		ID:        "self-loop",
		Name:      "Self Loop",
		Host:      targetHost,
		Port:      targetPort,
		User:      "appuser",
		AuthMode:  "password",
		ProxyJump: "self-loop",
	}, "target-pw", tok); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Exec(ctx, "self-loop", "whoami", tok); err == nil {
		t.Fatalf("expected self-referencing ProxyJump to fail")
	}
}
