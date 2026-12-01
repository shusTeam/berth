package sshbroker

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"

	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

// trustMockHost 给 mock 服务器登记主机密钥：先 keyscan 取得其密钥，再写入注入 home 的 known_hosts，
// 供不关心主机密钥流程的旧测试使用（主机密钥校验已不再对未知主机放行）。
func trustMockHost(t *testing.T, mgr *Manager, host string, port int) {
	t.Helper()
	home := t.TempDir()
	mgr.homeDirFn = func() (string, error) { return home, nil }
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	key, err := scanHostKey(context.Background(), addr, "ssh-ed25519")
	if err != nil {
		t.Fatalf("scan mock host key: %v", err)
	}
	kh := filepath.Join(home, ".ssh", "known_hosts")
	if err := os.MkdirAll(filepath.Dir(kh), 0o700); err != nil {
		t.Fatal(err)
	}
	line := knownhosts.Line([]string{knownhosts.Normalize(addr)}, key) + "\n"
	if err := os.WriteFile(kh, []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
}

func hkSigner(t *testing.T) gossh.Signer {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sg, err := gossh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	return sg
}

// hkServer 只完成密钥交换并拒绝一切认证，可在测试中途更换主机密钥。
type hkServer struct {
	mu     sync.Mutex
	signer gossh.Signer
	port   int
}

func (s *hkServer) set(sg gossh.Signer) {
	s.mu.Lock()
	s.signer = sg
	s.mu.Unlock()
}

func startHKServer(t *testing.T, sg gossh.Signer) *hkServer {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &hkServer{signer: sg, port: ln.Addr().(*net.TCPAddr).Port}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(nc net.Conn) {
				defer nc.Close()
				s.mu.Lock()
				cur := s.signer
				s.mu.Unlock()
				cfg := &gossh.ServerConfig{PasswordCallback: func(gossh.ConnMetadata, []byte) (*gossh.Permissions, error) {
					return nil, errors.New("denied")
				}}
				cfg.AddHostKey(cur)
				if sc, _, _, err := gossh.NewServerConn(nc, cfg); err == nil {
					_ = sc.Close()
				}
			}(c)
		}
	}()
	return s
}

type hkEnv struct {
	mgr  *Manager
	home string
	kh   string
	srv  *hkServer
	sg   gossh.Signer
	addr string
}

func newHKEnv(t *testing.T) *hkEnv {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tel.Shutdown(ctx) })
	mgr := NewManager(dataDir, tel, &memSecretStore{})
	t.Cleanup(func() { mgr.Close() })
	home := t.TempDir()
	mgr.homeDirFn = func() (string, error) { return home, nil }
	if err := os.MkdirAll(filepath.Join(home, ".ssh"), 0o700); err != nil {
		t.Fatal(err)
	}
	sg := hkSigner(t)
	srv := startHKServer(t, sg)
	if _, err := mgr.SaveHost(ctx, HostEntry{ID: "hk", Name: "HK", Host: "127.0.0.1", Port: srv.port, User: "deploy", AuthMode: "password"}, "pw", safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatal(err)
	}
	return &hkEnv{mgr: mgr, home: home, kh: filepath.Join(home, ".ssh", "known_hosts"), srv: srv, sg: sg, addr: net.JoinHostPort("127.0.0.1", strconv.Itoa(srv.port))}
}

func (e *hkEnv) line(sg gossh.Signer) string {
	return knownhosts.Line([]string{knownhosts.Normalize(e.addr)}, sg.PublicKey())
}

func (e *hkEnv) writeKH(t *testing.T, content string) {
	t.Helper()
	if err := os.WriteFile(e.kh, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func (e *hkEnv) readKH(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(e.kh)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func (e *hkEnv) tok(res TestResult) safety.ConfirmToken {
	return safety.ConfirmToken{Confirmed: true, PlanID: res.HostKey.PlanID, PlanDigest: res.HostKey.PlanDigest}
}

func reasonOf(err error) string {
	var ce *safety.CodedError
	if errors.As(err, &ce) {
		return ce.Reason
	}
	return ""
}

// 指纹变化：返回 host_key_changed，带新旧指纹和计划凭证。
func TestTestConnectionHostKeyChanged(t *testing.T) {
	e := newHKEnv(t)
	old := hkSigner(t)
	e.writeKH(t, "# my hosts\n"+e.line(old)+"\n")
	res, err := e.mgr.TestConnection(context.Background(), "hk")
	if err != nil {
		t.Fatal(err)
	}
	if res.Reachable || res.Failure != FailureHostKeyChanged || res.HostKey == nil {
		t.Fatalf("expected host_key_changed with detail, got %+v", res)
	}
	if res.HostKey.Fingerprint != gossh.FingerprintSHA256(e.sg.PublicKey()) {
		t.Fatalf("current fingerprint mismatch: %s", res.HostKey.Fingerprint)
	}
	if len(res.HostKey.Recorded) != 1 || res.HostKey.Recorded[0].Fingerprint != gossh.FingerprintSHA256(old.PublicKey()) {
		t.Fatalf("recorded fingerprint mismatch: %+v", res.HostKey.Recorded)
	}
	if res.HostKey.PlanID == "" || res.HostKey.PlanDigest == "" {
		t.Fatalf("missing plan credentials: %+v", res.HostKey)
	}
}

// 未知主机与 known_hosts 缺失都不再放行。
func TestTestConnectionHostKeyUnknownAndMissingFile(t *testing.T) {
	e := newHKEnv(t)
	other := hkSigner(t)
	e.writeKH(t, knownhosts.Line([]string{"example.com"}, other.PublicKey())+"\n")
	res, _ := e.mgr.TestConnection(context.Background(), "hk")
	if res.Reachable || res.Failure != FailureHostKeyUnknown || res.HostKey == nil || len(res.HostKey.Recorded) != 0 {
		t.Fatalf("unknown host must be rejected, got %+v", res)
	}
	if err := os.Remove(e.kh); err != nil {
		t.Fatal(err)
	}
	res, _ = e.mgr.TestConnection(context.Background(), "hk")
	if res.Reachable || res.Failure != FailureHostKeyUnknown {
		t.Fatalf("missing known_hosts must not fall back to insecure, got %+v", res)
	}
}

// known_hosts 解析失败直接拒绝，分类为 config。
func TestTestConnectionUnparsableKnownHosts(t *testing.T) {
	e := newHKEnv(t)
	e.writeKH(t, "127.0.0.1 ssh-ed25519 !!!not-base64!!!\n")
	res, _ := e.mgr.TestConnection(context.Background(), "hk")
	if res.Reachable || res.Failure != FailureConfig {
		t.Fatalf("unparsable known_hosts must fail as config, got %+v", res)
	}
}

// 已信任且指纹一致时，失败应归为认证失败（服务器拒绝密码）。
func TestTestConnectionAuthFailureAfterTrusted(t *testing.T) {
	e := newHKEnv(t)
	e.writeKH(t, e.line(e.sg)+"\n")
	res, _ := e.mgr.TestConnection(context.Background(), "hk")
	if res.Reachable || res.Failure != FailureAuth || res.HostKey != nil {
		t.Fatalf("expected auth failure, got %+v", res)
	}
}

// 连接池路径同样按主机密钥分类，不再标成认证失败。
func TestPoolPathClassifiesHostKeyError(t *testing.T) {
	e := newHKEnv(t)
	e.writeKH(t, e.line(hkSigner(t))+"\n")
	h, err := e.mgr.findHost("hk")
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = e.mgr.acquireClient(context.Background(), h)
	var hke *HostKeyError
	if !errors.As(err, &hke) || hke.Kind != FailureHostKeyChanged {
		t.Fatalf("pool path must surface HostKeyError, got %v", err)
	}
	if strings.Contains(err.Error(), "认证失败") {
		t.Fatalf("host key failure must not be labelled auth failure: %v", err)
	}
}

// 成功信任：只替换目标行，保留其他内容，之后测连不再是主机密钥失败。
func TestTrustHostKeyReplacesOnlyTargetLine(t *testing.T) {
	e := newHKEnv(t)
	old := hkSigner(t)
	other := knownhosts.Line([]string{"example.com"}, hkSigner(t).PublicKey())
	e.writeKH(t, "# keep me\n"+other+"\n"+e.line(old)+"\n")
	res, _ := e.mgr.TestConnection(context.Background(), "hk")
	if err := e.mgr.TrustHostKey(context.Background(), "hk", e.tok(res)); err != nil {
		t.Fatalf("TrustHostKey failed: %v", err)
	}
	got := e.readKH(t)
	if !strings.Contains(got, "# keep me") || !strings.Contains(got, other) {
		t.Fatalf("unrelated lines must be preserved:\n%s", got)
	}
	if strings.Contains(got, e.line(old)) || !strings.Contains(got, e.line(e.sg)) {
		t.Fatalf("target line must be replaced:\n%s", got)
	}
	if n := strings.Count(got, "[127.0.0.1]:"+strconv.Itoa(e.srv.port)); n != 1 {
		t.Fatalf("expected exactly one line for host, got %d", n)
	}
	res2, _ := e.mgr.TestConnection(context.Background(), "hk")
	if res2.Failure != FailureAuth {
		t.Fatalf("after trust expected auth failure, got %+v", res2)
	}
	// 计划只能用一次。
	if err := e.mgr.TrustHostKey(context.Background(), "hk", e.tok(res)); err == nil {
		t.Fatal("replayed plan must be rejected")
	}
}

// known_hosts 不存在时新建。
func TestTrustHostKeyCreatesMissingFile(t *testing.T) {
	e := newHKEnv(t)
	res, _ := e.mgr.TestConnection(context.Background(), "hk")
	if res.Failure != FailureHostKeyUnknown {
		t.Fatalf("expected unknown, got %+v", res)
	}
	if err := e.mgr.TrustHostKey(context.Background(), "hk", e.tok(res)); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(e.readKH(t), e.line(e.sg)) {
		t.Fatal("new known_hosts must contain the trusted key")
	}
}

// 摘要不符、缺少凭证都拒绝，且不改文件。
func TestTrustHostKeyRejectsBadCredentials(t *testing.T) {
	e := newHKEnv(t)
	e.writeKH(t, e.line(hkSigner(t))+"\n")
	before := e.readKH(t)
	res, _ := e.mgr.TestConnection(context.Background(), "hk")
	bad := e.tok(res)
	bad.PlanDigest = "deadbeef"
	if err := e.mgr.TrustHostKey(context.Background(), "hk", bad); reasonOf(err) != "plan_digest_mismatch" {
		t.Fatalf("digest mismatch must be rejected, got %v", err)
	}
	if err := e.mgr.TrustHostKey(context.Background(), "hk", safety.ConfirmToken{Confirmed: true}); reasonOf(err) != "missing_plan" {
		t.Fatalf("missing plan must be rejected, got %v", err)
	}
	if err := e.mgr.TrustHostKey(context.Background(), "hk", safety.ConfirmToken{PlanID: res.HostKey.PlanID, PlanDigest: res.HostKey.PlanDigest}); reasonOf(err) != "confirmation_required" {
		t.Fatalf("unconfirmed must be rejected, got %v", err)
	}
	if e.readKH(t) != before {
		t.Fatal("known_hosts must be untouched")
	}
}

// 确认后 known_hosts 被改动，旧计划失效。
func TestTrustHostKeyRejectsChangedKnownHosts(t *testing.T) {
	e := newHKEnv(t)
	e.writeKH(t, e.line(hkSigner(t))+"\n")
	res, _ := e.mgr.TestConnection(context.Background(), "hk")
	e.writeKH(t, e.line(hkSigner(t))+"\n")
	if err := e.mgr.TrustHostKey(context.Background(), "hk", e.tok(res)); reasonOf(err) != "snapshot_changed" {
		t.Fatalf("changed known_hosts must invalidate plan, got %v", err)
	}
}

// 确认后服务器又换了 key：重新 keyscan 指纹不符，拒绝信任。
func TestTrustHostKeyRejectsRescanMismatch(t *testing.T) {
	e := newHKEnv(t)
	e.writeKH(t, e.line(hkSigner(t))+"\n")
	before := e.readKH(t)
	res, _ := e.mgr.TestConnection(context.Background(), "hk")
	e.srv.set(hkSigner(t))
	if err := e.mgr.TrustHostKey(context.Background(), "hk", e.tok(res)); reasonOf(err) != "host_key_rescan_mismatch" {
		t.Fatalf("rescan mismatch must be rejected, got %v", err)
	}
	if e.readKH(t) != before {
		t.Fatal("known_hosts must be untouched")
	}
}

// 写入后失败：Journal 逆序回滚，known_hosts 还原。
func TestTrustHostKeyRollsBackOnWriteFailure(t *testing.T) {
	e := newHKEnv(t)
	e.writeKH(t, e.line(hkSigner(t))+"\n")
	before := e.readKH(t)
	res, _ := e.mgr.TestConnection(context.Background(), "hk")
	e.mgr.writeFileFn = func(path string, content []byte, perm os.FileMode) error {
		if err := safety.WriteFileAtomic(path, content, perm); err != nil {
			return err
		}
		return errors.New("simulated failure after write")
	}
	if err := e.mgr.TrustHostKey(context.Background(), "hk", e.tok(res)); err == nil {
		t.Fatal("expected failure")
	}
	if e.readKH(t) != before {
		t.Fatal("known_hosts must be restored after failure")
	}
}

// 目标行匹配：普通行被替换，@revoked 行与注释保留。
func TestRewriteKnownHostsKeepsRevokedAndComments(t *testing.T) {
	sg := hkSigner(t)
	cands := []string{"[10.0.0.1]:2200"}
	old := knownhosts.Line(cands, hkSigner(t).PublicKey())
	revoked := "@revoked " + knownhosts.Line(cands, hkSigner(t).PublicKey())
	raw := "# c\n" + old + "\n" + revoked + "\n"
	newLine := knownhosts.Line(cands, sg.PublicKey())
	got := string(rewriteKnownHosts([]byte(raw), cands, newLine))
	if strings.Contains(got, old) || !strings.Contains(got, revoked) || !strings.Contains(got, "# c") || !strings.Contains(got, newLine) {
		t.Fatalf("unexpected rewrite result:\n%s", got)
	}
}
