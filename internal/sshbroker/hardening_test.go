package sshbroker

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"net"
	"strings"
	"sync"
	"testing"

	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
)

type mockHardeningServer struct {
	mu             sync.Mutex
	hostSigner     gossh.Signer
	acceptPass     string
	passwordOpen   bool
	authorizedKeys []gossh.PublicKey
	scriptsRun     []string
	listeners      []net.Listener
	wg             sync.WaitGroup
}

func newMockHardeningServer(t *testing.T, acceptPass string) (*mockHardeningServer, int) {
	t.Helper()
	_, hostPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := gossh.NewSignerFromKey(hostPriv)
	if err != nil {
		t.Fatal(err)
	}
	s := &mockHardeningServer{
		hostSigner:   signer,
		acceptPass:   acceptPass,
		passwordOpen: true,
	}
	port := s.openListener(t, 0)
	return s, port
}

func (s *mockHardeningServer) serverConfig() *gossh.ServerConfig {
	cfg := &gossh.ServerConfig{
		PasswordCallback: func(_ gossh.ConnMetadata, pass []byte) (*gossh.Permissions, error) {
			s.mu.Lock()
			open := s.passwordOpen
			expected := s.acceptPass
			s.mu.Unlock()
			if open && string(pass) == expected {
				return &gossh.Permissions{}, nil
			}
			return nil, fmt.Errorf("password rejected")
		},
		PublicKeyCallback: func(_ gossh.ConnMetadata, key gossh.PublicKey) (*gossh.Permissions, error) {
			s.mu.Lock()
			defer s.mu.Unlock()
			cand := key.Marshal()
			for _, ak := range s.authorizedKeys {
				if bytes.Equal(ak.Marshal(), cand) {
					return &gossh.Permissions{}, nil
				}
			}
			return nil, fmt.Errorf("public key not authorized")
		},
	}
	cfg.AddHostKey(s.hostSigner)
	return cfg
}

func (s *mockHardeningServer) openListener(t *testing.T, port int) int {
	t.Helper()
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	s.listeners = append(s.listeners, ln)
	s.mu.Unlock()

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			s.wg.Add(1)
			go s.serveConn(conn)
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port
}

func (s *mockHardeningServer) serveConn(nc net.Conn) {
	defer s.wg.Done()
	defer nc.Close()
	sc, chans, reqs, err := gossh.NewServerConn(nc, s.serverConfig())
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
			continue
		}
		go func(channel gossh.Channel, in <-chan *gossh.Request) {
			defer channel.Close()
			for req := range in {
				if req.Type != "exec" {
					if req.WantReply {
						_ = req.Reply(false, nil)
					}
					continue
				}
				if req.WantReply {
					_ = req.Reply(true, nil)
				}
				cmd := ""
				if len(req.Payload) >= 4 {
					l := binary.BigEndian.Uint32(req.Payload[:4])
					if len(req.Payload) >= 4+int(l) {
						cmd = string(req.Payload[4 : 4+int(l)])
					}
				}
				s.mu.Lock()
				s.scriptsRun = append(s.scriptsRun, cmd)
				// Simulate GenerateAndDeployEd25519 appending authorized_keys
				if strings.Contains(cmd, "authorized_keys") && strings.Contains(cmd, "ssh-ed25519 ") {
					idx := strings.Index(cmd, "ssh-ed25519 ")
					sub := cmd[idx:]
					endQuote := strings.IndexByte(sub, '\'')
					if endQuote > 0 {
						sub = sub[:endQuote]
					}
					if pub, _, _, _, pErr := gossh.ParseAuthorizedKey([]byte(sub)); pErr == nil {
						s.authorizedKeys = append(s.authorizedKeys, pub)
					}
				}
				if strings.Contains(cmd, "PasswordAuthentication no") {
					s.passwordOpen = false
				}
				if strings.Contains(cmd, "BERTH_REVERT_OK") {
					s.passwordOpen = true
				}
				pwAuth := "yes"
				if !s.passwordOpen {
					pwAuth = "no"
				}
				s.mu.Unlock()

				switch {
				case strings.Contains(cmd, "berth-key-ok"):
					_, _ = channel.Write([]byte("berth-key-ok"))
				case strings.Contains(cmd, "BERTH_HARDEN_OK"):
					_, _ = channel.Write([]byte("BERTH_HARDEN_OK\n"))
				case strings.Contains(cmd, "BERTH_REVERT_OK"):
					_, _ = channel.Write([]byte("BERTH_REVERT_OK\n"))
				case strings.Contains(cmd, "__BERTH_NET__"):
					_, _ = channel.Write([]byte("Ubuntu 24.04 LTS|ubuntu|up 3 days|0.10 0.05|4|8|2048 8192|22\n__BERTH_DISKS__\n/ 22% 11G 50G\n__BERTH_NET__\n102400 51200\n__BERTH_SSHD__\n" + pwAuth + "|22\n__BERTH_CAPS__\nsystemd sftp\n"))
				default:
					_, _ = channel.Write([]byte("ok\n"))
				}
				var status [4]byte
				binary.BigEndian.PutUint32(status[:], 0)
				_, _ = channel.SendRequest("exit-status", false, status[:])
				return
			}
		}(ch, chReqs)
	}
}

func (s *mockHardeningServer) close() {
	s.mu.Lock()
	lns := append([]net.Listener(nil), s.listeners...)
	s.mu.Unlock()
	for _, ln := range lns {
		_ = ln.Close()
	}
	s.wg.Wait()
}

func reserveClosedLocalPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return p
}

func TestSSHHardeningLockoutProofKeyDeployDualPortAndKnownHosts(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	homeDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)

	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	srv, initPort := newMockHardeningServer(t, "cloudPass123")
	defer srv.close()

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	mgr.homeDirFn = func() (string, error) { return homeDir, nil }
	defer mgr.Close()

	tok := safety.ConfirmToken{Confirmed: true}
	hv, err := mgr.SaveHost(ctx, HostEntry{
		ID:       "tencent-cvm",
		Name:     "Tencent CVM",
		Host:     "127.0.0.1",
		Port:     initPort,
		User:     "root",
		AuthMode: "password",
		EnvTag:   "prod",
	}, "cloudPass123", tok)
	if err != nil {
		t.Fatal(err)
	}

	// Trust initial host key via TestConnection -> TrustHostKey
	tr, err := mgr.TestConnection(ctx, hv.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tr.Failure != FailureHostKeyUnknown || tr.HostKey == nil {
		t.Fatalf("expected unknown host key prompt, got %+v", tr)
	}
	if err := mgr.TrustHostKey(ctx, hv.ID, safety.ConfirmToken{
		Confirmed:  true,
		PlanID:     tr.HostKey.PlanID,
		PlanDigest: tr.HostKey.PlanDigest,
	}); err != nil {
		t.Fatalf("TrustHostKey failed: %v", err)
	}

	// Step A: Password-mode host -> Key-only hardening (no cloud security group change needed)
	resA, err := mgr.ApplySSHHardening(ctx, SSHHardeningOptions{
		HostID:          hv.ID,
		DisablePassword: true,
	}, tok)
	if err != nil {
		t.Fatalf("ApplySSHHardening key-only failed: %v", err)
	}
	if resA.Stage != "completed" || !resA.KeyDeployed || !resA.KeyVerified || !resA.PasswordDisabled {
		t.Fatalf("unexpected key-only hardening result: %+v", resA)
	}
	updatedHost, err := mgr.FindHost(hv.ID)
	if err != nil || updatedHost.AuthMode != "key" {
		t.Fatalf("expected host switched to key auth, got %+v err=%v", updatedHost, err)
	}

	// Step B: Dual-port migration when cloud security group initially blocks high port -> waiting_firewall (NO lockout!)
	closedHighPort := reserveClosedLocalPort(t)
	resB, err := mgr.ApplySSHHardening(ctx, SSHHardeningOptions{
		HostID:          hv.ID,
		DisablePassword: true,
		NewPort:         closedHighPort,
	}, tok)
	if err != nil {
		t.Fatalf("ApplySSHHardening dual-port stage failed: %v", err)
	}
	if resB.Stage != "waiting_firewall" || resB.PendingPort != closedHighPort || resB.ActivePort != initPort {
		t.Fatalf("expected waiting_firewall while keeping old port %d alive, got %+v", initPort, resB)
	}

	// Step C: Simulate opening cloud security group on a reachable high port, then FinalizeSSHHardening cuts over!
	openHighPort := srv.openListener(t, 0)
	resC, err := mgr.FinalizeSSHHardening(ctx, hv.ID, openHighPort, true, tok)
	if err != nil {
		t.Fatalf("FinalizeSSHHardening failed: %v", err)
	}
	if resC.Stage != "completed" || resC.ActivePort != openHighPort {
		t.Fatalf("expected cutover to high port %d completed, got %+v", openHighPort, resC)
	}
	cutoverHost, err := mgr.FindHost(hv.ID)
	if err != nil || cutoverHost.Port != openHighPort {
		t.Fatalf("expected ssh.toml updated to port %d, got %+v", openHighPort, cutoverHost)
	}

	// Step D: Managed keys & known_hosts inspection + Journaled removal + RevertSSHHardening
	keys, err := mgr.ListManagedKeys()
	if err != nil || len(keys) == 0 || !keys[0].Managed || keys[0].Fingerprint == "" {
		t.Fatalf("expected managed Ed25519 key listed with fingerprint, got %+v err=%v", keys, err)
	}
	khList, err := mgr.ListKnownHostsEntries()
	if err != nil || len(khList) < 2 {
		t.Fatalf("expected both old and new port host keys in known_hosts, got %+v err=%v", khList, err)
	}
	if err := mgr.RemoveKnownHostEntry(ctx, khList[0].LineNumber, khList[0].Fingerprint, tok); err != nil {
		t.Fatalf("RemoveKnownHostEntry failed: %v", err)
	}
	khAfter, _ := mgr.ListKnownHostsEntries()
	if len(khAfter) != len(khList)-1 {
		t.Fatalf("expected 1 known_host line removed, before=%d after=%d", len(khList), len(khAfter))
	}

	revRes, err := mgr.RevertSSHHardening(ctx, hv.ID, tok)
	if err != nil || revRes.Stage != "reverted" {
		t.Fatalf("RevertSSHHardening failed: %+v err=%v", revRes, err)
	}
}
