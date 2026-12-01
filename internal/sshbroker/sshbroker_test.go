package sshbroker

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/pem"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
)

type memSecretStore struct {
	mu sync.Mutex
	m  map[string]string
}

func (s *memSecretStore) Set(name, value string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.m == nil {
		s.m = map[string]string{}
	}
	s.m[name] = value
	return nil
}

func (s *memSecretStore) Get(name string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.m[name], nil
}

func (s *memSecretStore) Delete(name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.m, name)
	return nil
}

type trackingCloser struct {
	closed atomic.Int32
}

func (tc *trackingCloser) Close() error {
	tc.closed.Add(1)
	return nil
}

// startMockSSHServer spins up an in-process loopback SSH server supporting password and public-key auth.
func startMockSSHServer(t *testing.T, acceptPass string, acceptPub gossh.PublicKey, failFirstExec bool) (host string, port int, stop func()) {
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
			if acceptPass != "" && string(pass) == acceptPass {
				return &gossh.Permissions{}, nil
			}
			return nil, io.EOF
		},
		PublicKeyCallback: func(_ gossh.ConnMetadata, key gossh.PublicKey) (*gossh.Permissions, error) {
			if acceptPub != nil && string(key.Marshal()) == string(acceptPub.Marshal()) {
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

	var execCount atomic.Int32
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
							case "exec":
								n := execCount.Add(1)
								if failFirstExec && n == 1 {
									// Drop underlying connection abruptly to simulate broken reused conn.
									_ = req.Reply(true, nil)
									_ = sc.Close()
									return
								}
								_ = req.Reply(true, nil)
								_, _ = channel.Write([]byte("ok\n"))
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
	return "127.0.0.1", tcpAddr.Port, func() {
		_ = ln.Close()
		wg.Wait()
	}
}

func TestEvictClientDoesNotCorruptActiveChansAndClosesAgent(t *testing.T) {
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()

	closer := &trackingCloser{}
	pc := &pooledConn{
		hostID:      "h1",
		agentCloser: closer,
		activeChans: 2,
		lastUsedAt:  time.Now(),
	}
	mgr.poolMu.Lock()
	mgr.pool["h1"] = pc
	mgr.poolMu.Unlock()

	// evictClient removes pc from pool and closes agentCloser WITHOUT altering activeChans of concurrent borrowers.
	mgr.evictClient(pc)
	if pc.activeChans != 2 {
		t.Fatalf("evictClient must not mutate activeChans of other borrowers, got %d", pc.activeChans)
	}
	if closer.closed.Load() != 1 {
		t.Fatalf("expected agentCloser to be closed exactly once, got %d", closer.closed.Load())
	}
	if stats := mgr.Stats(); stats.ActiveConnections != 0 {
		t.Fatalf("expected 0 active connections after eviction, got %d", stats.ActiveConnections)
	}

	// Subsequent releaseClient calls by those 2 borrowers decrement cleanly to 0 without double-closing agentCloser.
	mgr.releaseClient(pc, false)
	mgr.releaseClient(pc, false)
	if pc.activeChans != 0 {
		t.Fatalf("expected activeChans == 0 after releases, got %d", pc.activeChans)
	}
	if closer.closed.Load() != 1 {
		t.Fatalf("expected closeOnce to prevent double Close on agentCloser, got %d", closer.closed.Load())
	}
}

func TestSaveHostValidationAndPoolEviction(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()
	tok := safety.ConfirmToken{Confirmed: true}

	// Rejects Host/User with whitespace or leading '-' option injection
	badCases := []HostEntry{
		{Host: "-oProxyCommand=evil", User: "root"},
		{Host: "127.0.0.1 extra", User: "root"},
		{Host: "127.0.0.1", User: "-oStrictHostKeyChecking=no"},
		{Host: "127.0.0.1", User: "alice bob"},
		{Host: "127.0.0.1;whoami", User: "root"},
		{Host: "127.0.0.1", User: "root@jump"},
	}
	for _, bc := range badCases {
		if _, err := mgr.SaveHost(ctx, bc, "", tok); err == nil {
			t.Fatalf("expected SaveHost to reject invalid entry %+v", bc)
		}
	}

	// Valid save
	hv, err := mgr.SaveHost(ctx, HostEntry{
		ID:       "web-1",
		Name:     "Web 1",
		Host:     "127.0.0.1",
		Port:     2222,
		User:     "deploy",
		AuthMode: "password",
	}, "s3cr3t", tok)
	if err != nil {
		t.Fatalf("SaveHost valid failed: %v", err)
	}

	// Inject a pooled connection and verify SaveHost evicts & closes it
	c1 := &trackingCloser{}
	mgr.poolMu.Lock()
	mgr.pool[hv.ID] = &pooledConn{hostID: hv.ID, agentCloser: c1, lastUsedAt: time.Now()}
	mgr.poolMu.Unlock()

	if _, err := mgr.SaveHost(ctx, HostEntry{
		ID:       hv.ID,
		Name:     "Web 1 Updated",
		Host:     "127.0.0.1",
		Port:     2223,
		User:     "deploy",
		AuthMode: "password",
	}, "", tok); err != nil {
		t.Fatalf("SaveHost update failed: %v", err)
	}
	if c1.closed.Load() != 1 {
		t.Fatalf("expected SaveHost to evict and close old pooled connection, closed=%d", c1.closed.Load())
	}
	if mgr.Stats().ActiveConnections != 0 {
		t.Fatalf("expected pool empty after SaveHost eviction, got %d", mgr.Stats().ActiveConnections)
	}

	// Inject another pooled connection and verify DeleteHost evicts & closes it
	c2 := &trackingCloser{}
	mgr.poolMu.Lock()
	mgr.pool[hv.ID] = &pooledConn{hostID: hv.ID, agentCloser: c2, lastUsedAt: time.Now()}
	mgr.poolMu.Unlock()

	if err := mgr.DeleteHost(ctx, hv.ID, tok); err != nil {
		t.Fatalf("DeleteHost failed: %v", err)
	}
	if c2.closed.Load() != 1 {
		t.Fatalf("expected DeleteHost to evict and close pooled connection, closed=%d", c2.closed.Load())
	}
	if mgr.Stats().ActiveConnections != 0 {
		t.Fatalf("expected pool empty after DeleteHost eviction, got %d", mgr.Stats().ActiveConnections)
	}
}

func TestPoolAgentCloserLifecycleConcurrentAcquireAndRetry(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	clientSigner, err := gossh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	sshPub, err := gossh.NewPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}

	host, port, stopSrv := startMockSSHServer(t, "", sshPub, false)
	defer stopSrv()

	var openedCount atomic.Int32
	var closedCount atomic.Int32
	origOpen := openSSHAgent
	openSSHAgent = func() (gossh.AuthMethod, io.Closer) {
		openedCount.Add(1)
		tc := &trackingCloser{}
		return gossh.PublicKeysCallback(func() ([]gossh.Signer, error) {
			if tc.closed.Load() > 0 {
				return nil, io.ErrClosedPipe
			}
			return []gossh.Signer{clientSigner}, nil
		}), &callbackCloser{fn: func() {
			if tc.closed.Add(1) == 1 {
				closedCount.Add(1)
			}
		}}
	}
	defer func() { openSSHAgent = origOpen }()

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	trustMockHost(t, mgr, host, port)
	tok := safety.ConfirmToken{Confirmed: true}
	hv, err := mgr.SaveHost(ctx, HostEntry{
		ID:       "agent-host",
		Name:     "Agent Host",
		Host:     host,
		Port:     port,
		User:     "tester",
		AuthMode: "agent",
	}, "", tok)
	if err != nil {
		t.Fatal(err)
	}

	// Concurrent acquireClient must reuse a single pooled connection and close any losing dial's agentCloser.
	const workers = 6
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, err := mgr.Exec(ctx, hv.ID, "echo hi", tok)
			if err != nil {
				errs <- err
				return
			}
			if res.ExitCode != 0 || res.Output != "ok\n" {
				errs <- io.ErrUnexpectedEOF
			}
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent Exec failed: %v", e)
	}

	stats := mgr.Stats()
	if stats.ActiveConnections != 1 || stats.ActiveChannels != 0 {
		t.Fatalf("expected 1 pooled conn and 0 active channels, got %+v", stats)
	}
	// Every extra concurrent dial beyond the 1 pooled winner must have had its agentCloser closed.
	if gotOpen, gotClosed := openedCount.Load(), closedCount.Load(); gotOpen-gotClosed != 1 {
		t.Fatalf("expected exactly 1 live agentCloser for pooled conn, opened=%d closed=%d", gotOpen, gotClosed)
	}

	// Closing Manager must close the remaining pooled conn's agentCloser.
	mgr.Close()
	if gotOpen, gotClosed := openedCount.Load(), closedCount.Load(); gotOpen != gotClosed {
		t.Fatalf("expected all agentClosers released after Manager.Close(), opened=%d closed=%d", gotOpen, gotClosed)
	}
}

func TestExecViaPoolRetryRefCount(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	host, port, stopSrv := startMockSSHServer(t, "pw123", nil, true)
	defer stopSrv()

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()
	trustMockHost(t, mgr, host, port)
	tok := safety.ConfirmToken{Confirmed: true}

	hv, err := mgr.SaveHost(ctx, HostEntry{
		ID:       "retry-host",
		Name:     "Retry Host",
		Host:     host,
		Port:     port,
		User:     "tester",
		AuthMode: "password",
	}, "pw123", tok)
	if err != nil {
		t.Fatal(err)
	}

	// Pre-warm connection in pool so the next exec takes the `reused == true` path.
	pc, reused, err := mgr.acquireClient(ctx, hv.HostEntry)
	if err != nil || reused {
		t.Fatalf("pre-warm acquireClient failed: reused=%v err=%v", reused, err)
	}
	mgr.releaseClient(pc, false)

	// Server aborts first exec on the reused connection; execViaPool should evict, reconnect, succeed, and leave activeChans == 0.
	out, code, err := mgr.execViaPool(ctx, hv.HostEntry, "echo retry")
	if err != nil || code != 0 || string(out) != "ok\n" {
		t.Fatalf("expected retry to succeed, out=%q code=%d err=%v", string(out), code, err)
	}
	stats := mgr.Stats()
	if stats.ActiveConnections != 1 || stats.ActiveChannels != 0 || stats.Reconnects < 1 {
		t.Fatalf("unexpected pool stats after retry: %+v", stats)
	}
}

type callbackCloser struct {
	fn func()
}

func (c *callbackCloser) Close() error {
	if c.fn != nil {
		c.fn()
	}
	return nil
}

func TestParseOpenSSHConfig(t *testing.T) {
	homeDir := filepath.Join(t.TempDir(), "home-alice")
	raw := `
# Global comments and Host * defaults
Host *
  User = ops-default
  Port = 2200
  IdentityFile "~/keys/default_ed25519"

# Multi-alias with = syntax and quotes
Host web-a web-b
  HostName=10.10.0.11
  Port=2222
  User="deploy"
  IdentityFile "~/.ssh/my team key.pem" # inline comment

# Single quoted host inheriting Host * defaults
Host 'bare-node'
  HostName 192.168.1.50

# Mixed concrete and negated/wildcard aliases
Host edge-gw !blocked-gw *.internal db-?
  HostName 203.0.113.9
  User ubuntu
  Port 22
  IdentityFile '~/.ssh/edge_key'

# Match block must not leak directives into previous Host
Match host edge-gw
  Port 9999
  User hacked

# Illegal metacharacters and option injection must be filtered out
Host -oProxyCommand=evil
  HostName 10.0.0.2
  User root

Host bad;host
  HostName 10.0.0.3

Host bad-hostname
  HostName 10.0.0.4;whoami

Host bad-user
  HostName 10.0.0.5
  User root@jump

Host bad-dollar
  HostName 10.0.0.6
  User alice$bob
`

	cands := ParseOpenSSHConfig(raw, "/fake/config", homeDir)
	byAlias := make(map[string]ConfigHostCandidate, len(cands))
	for _, c := range cands {
		byAlias[c.Alias] = c
	}

	if len(cands) != 4 {
		t.Fatalf("expected 4 valid candidates (bare-node, edge-gw, web-a, web-b), got %d: %+v", len(cands), cands)
	}

	// Verify sorted order by lowercase alias
	wantOrder := []string{"bare-node", "edge-gw", "web-a", "web-b"}
	for i, want := range wantOrder {
		if cands[i].Alias != want {
			t.Fatalf("expected candidate[%d] alias=%q, got %q", i, want, cands[i].Alias)
		}
	}

	// Multi-alias + = syntax + quoted path + ~/ expansion
	wantTeamKey := filepath.Join(homeDir, ".ssh", "my team key.pem")
	for _, alias := range []string{"web-a", "web-b"} {
		got := byAlias[alias]
		if got.Host != "10.10.0.11" || got.Port != 2222 || got.User != "deploy" || got.IdentityFile != wantTeamKey || got.SourceFile != "/fake/config" {
			t.Fatalf("unexpected candidate for %s: %+v", alias, got)
		}
	}

	// Host * inheritance
	wantDefKey := filepath.Join(homeDir, "keys", "default_ed25519")
	bare := byAlias["bare-node"]
	if bare.Host != "192.168.1.50" || bare.Port != 2200 || bare.User != "ops-default" || bare.IdentityFile != wantDefKey {
		t.Fatalf("expected bare-node to inherit Host * defaults, got %+v", bare)
	}

	// Concrete alias kept while !/*/? skipped, and Match block did not overwrite Port/User
	wantEdgeKey := filepath.Join(homeDir, ".ssh", "edge_key")
	edge := byAlias["edge-gw"]
	if edge.Host != "203.0.113.9" || edge.Port != 22 || edge.User != "ubuntu" || edge.IdentityFile != wantEdgeKey {
		t.Fatalf("unexpected edge-gw candidate: %+v", edge)
	}
}

func TestDiscoverConfigHostsIncludesAndDedup(t *testing.T) {
	tmpHome := t.TempDir()
	t.Setenv("USERPROFILE", tmpHome)
	t.Setenv("HOME", tmpHome)

	sshDir := filepath.Join(tmpHome, ".ssh")
	confDir := filepath.Join(sshDir, "conf.d")
	extraDir := filepath.Join(tmpHome, "extra_ssh")
	if err := os.MkdirAll(confDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(extraDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Subdirectory matching glob should be ignored cleanly
	if err := os.MkdirAll(filepath.Join(confDir, "subdir.conf"), 0o700); err != nil {
		t.Fatal(err)
	}

	mainConfig := `
Include conf.d/*.conf
Include "~/extra_ssh/*.conf"

Host prod-main
  HostName 38.246.245.38
  Port 2222
  User deploy
  IdentityFile ~/.ssh/id_prod
`
	confA := `
Host staging-api
  HostName 10.20.0.8
  Port 2202
  User ubuntu

# Duplicate alias should not override main config
Host prod-main
  HostName 198.51.100.1
  User wronguser
`
	extraConf := `
Host caowo.fun
  HostName=caowo.fun
  User=root
  IdentityFile=~/.ssh/caowo_ed25519
`
	mainPath := filepath.Join(sshDir, "config")
	confAPath := filepath.Join(confDir, "10-staging.conf")
	extraPath := filepath.Join(extraDir, "caowo.conf")
	if err := os.WriteFile(mainPath, []byte(mainConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(confAPath, []byte(confA), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(extraPath, []byte(extraConf), 0o600); err != nil {
		t.Fatal(err)
	}

	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()

	cands, err := mgr.DiscoverConfigHosts()
	if err != nil {
		t.Fatalf("DiscoverConfigHosts failed: %v", err)
	}
	if len(cands) != 3 {
		t.Fatalf("expected 3 discovered hosts, got %d: %+v", len(cands), cands)
	}

	if cands[0].Alias != "caowo.fun" || cands[0].Host != "caowo.fun" || cands[0].Port != 22 || cands[0].User != "root" || cands[0].SourceFile != extraPath {
		t.Fatalf("unexpected caowo.fun candidate: %+v", cands[0])
	}
	wantCaowoKey := filepath.Join(tmpHome, ".ssh", "caowo_ed25519")
	if cands[0].IdentityFile != wantCaowoKey {
		t.Fatalf("expected expanded key %q, got %q", wantCaowoKey, cands[0].IdentityFile)
	}

	if cands[1].Alias != "prod-main" || cands[1].Host != "38.246.245.38" || cands[1].Port != 2222 || cands[1].User != "deploy" || cands[1].SourceFile != mainPath {
		t.Fatalf("expected main config prod-main to win dedup, got %+v", cands[1])
	}

	if cands[2].Alias != "staging-api" || cands[2].Host != "10.20.0.8" || cands[2].Port != 2202 || cands[2].User != "ubuntu" || cands[2].SourceFile != confAPath {
		t.Fatalf("unexpected staging-api candidate: %+v", cands[2])
	}
}

func TestDeleteHostCleansSecretAndManagedKeyAndJournalReplay(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	secrets := &memSecretStore{}
	mgr := NewManager(dataDir, tel, secrets)
	defer mgr.Close()
	tok := safety.ConfirmToken{Confirmed: true}

	// Generate a valid Ed25519 OpenSSH private key and import it into dataDir/keys/
	_, edPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pemBlk, err := gossh.MarshalPrivateKey(edPriv, "")
	if err != nil {
		t.Fatal(err)
	}
	imported, err := mgr.ImportKey(ctx, "prod_ed25519", pem.EncodeToMemory(pemBlk), "prod-web", tok)
	if err != nil {
		t.Fatalf("ImportKey: %v", err)
	}
	if _, err := os.Stat(imported.KeyPath); err != nil {
		t.Fatalf("expected managed key file to exist: %v", err)
	}

	// Save prod host: EnvTag="prod" must auto-enforce RequireConfirm=true
	hv, err := mgr.SaveHost(ctx, HostEntry{
		ID:       "prod-web",
		Name:     "Prod Web",
		Host:     "10.0.1.9",
		Port:     22,
		User:     "deploy",
		AuthMode: "key",
		KeyPath:  imported.KeyPath,
		PanelURL: "https://panel.example.com:8443",
		EnvTag:   "prod",
		Note:     "Nginx in /etc/nginx\nApp in /opt/api",
	}, "passphrase123", tok)
	if err != nil {
		t.Fatalf("SaveHost prod-web: %v", err)
	}
	if !hv.RequireConfirm {
		t.Fatalf("expected prod host to force RequireConfirm=true")
	}
	if got, _ := secrets.Get("ssh:" + hv.ID); got != "passphrase123" {
		t.Fatalf("expected secret stored in keyring, got %q", got)
	}

	// Scoped host approval works only for the granted host
	if _, err := mgr.GrantSessionApproval(10, "host:"+hv.ID, tok); err != nil {
		t.Fatalf("GrantSessionApproval: %v", err)
	}
	if !mgr.HasActiveApprovalFor(hv.ID) || mgr.HasActiveApprovalFor("other-host") {
		t.Fatalf("expected host-scoped approval only for %s", hv.ID)
	}
	mgr.RevokeSessionApproval("host:" + hv.ID)
	if mgr.HasActiveApprovalFor(hv.ID) {
		t.Fatalf("expected host-scoped approval to be revoked")
	}

	// UpdateNote updates note and supports Journal rollback
	updated, err := mgr.UpdateNote(ctx, "Prod Web", "Updated ops note", false, tok)
	if err != nil || updated.Note != "Updated ops note" {
		t.Fatalf("UpdateNote failed: %+v err=%v", updated, err)
	}

	// DeleteHost must delete keyring secret and trash exclusive managed key
	if err := mgr.DeleteHost(ctx, hv.ID, tok); err != nil {
		t.Fatalf("DeleteHost: %v", err)
	}
	if got, _ := secrets.Get("ssh:" + hv.ID); got != "" {
		t.Fatalf("expected keyring secret cleared on DeleteHost, got %q", got)
	}
	if _, err := os.Stat(imported.KeyPath); !os.IsNotExist(err) {
		t.Fatalf("expected exclusive managed key moved to trash, stat err=%v", err)
	}

	// Rollback latest journal (DeleteHost) restores hosts.toml entry and trashed key
	journals, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journals) == 0 {
		t.Fatalf("expected journal entries, got %d err=%v", len(journals), err)
	}
	if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
		t.Fatalf("Rollback DeleteHost journal failed: %v", err)
	}
	restored, findErr := mgr.FindHost(hv.ID)
	if findErr != nil || restored.Note != "Updated ops note" {
		t.Fatalf("expected host restored after journal rollback, err=%v host=%+v", findErr, restored)
	}
	if _, err := os.Stat(imported.KeyPath); err != nil {
		t.Fatalf("expected trashed managed key restored after journal rollback: %v", err)
	}
}
