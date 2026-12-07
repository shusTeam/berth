package sshtest

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	gossh "golang.org/x/crypto/ssh"
)

func createTestDirLink(t *testing.T, linkPath, targetDir string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		// mklink /J creates an NTFS directory junction without requiring administrator privileges.
		out, err := exec.Command("cmd", "/c", "mklink", "/J", linkPath, targetDir).CombinedOutput()
		if err != nil {
			t.Fatalf("mklink /J %s -> %s failed: %v (%s)", linkPath, targetDir, err, string(out))
		}
		return
	}
	if err := os.Symlink(targetDir, linkPath); err != nil {
		t.Fatalf("os.Symlink %s -> %s failed: %v", linkPath, targetDir, err)
	}
}

func dialTestSSH(t *testing.T, srv *Server, pass string) *gossh.Client {
	t.Helper()
	cfg := &gossh.ClientConfig{
		User:            "root",
		Auth:            []gossh.AuthMethod{gossh.Password(pass)},
		HostKeyCallback: gossh.FixedHostKey(srv.HostPubKey),
		Timeout:         3 * time.Second,
	}
	client, err := gossh.Dial("tcp", fmt.Sprintf("%s:%d", srv.Host, srv.Port), cfg)
	if err != nil {
		t.Fatalf("gossh.Dial: %v", err)
	}
	return client
}

func openTestSFTP(t *testing.T, client *gossh.Client) (*gossh.Session, io.WriteCloser, io.Reader) {
	t.Helper()
	sess, err := client.NewSession()
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}
	in, err := sess.StdinPipe()
	if err != nil {
		t.Fatalf("StdinPipe: %v", err)
	}
	out, err := sess.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe: %v", err)
	}
	if err := sess.RequestSubsystem("sftp"); err != nil {
		t.Fatalf("RequestSubsystem(sftp): %v", err)
	}
	var initBody bytes.Buffer
	putPacketUint32(&initBody, 3)
	if err := writeSFTPPacket(in, sftpInit, initBody.Bytes()); err != nil {
		t.Fatalf("write sftpInit: %v", err)
	}
	typ, _ := readSFTPTestPacket(t, out)
	if typ != sftpVersion {
		t.Fatalf("expected sftpVersion, got %d", typ)
	}
	return sess, in, out
}

func readSFTPTestPacket(t *testing.T, r io.Reader) (byte, []byte) {
	t.Helper()
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		t.Fatalf("read sftp len: %v", err)
	}
	n := binary.BigEndian.Uint32(hdr[:])
	buf := make([]byte, n)
	if _, err := io.ReadFull(r, buf); err != nil {
		t.Fatalf("read sftp body: %v", err)
	}
	return buf[0], buf[1:]
}

func sendSFTPOpenPacket(t *testing.T, w io.Writer, r io.Reader, reqID uint32, p string, pflags uint32) (byte, uint32) {
	t.Helper()
	var body bytes.Buffer
	putPacketUint32(&body, reqID)
	putPacketString(&body, p)
	putPacketUint32(&body, pflags)
	putPacketUint32(&body, 0)
	if err := writeSFTPPacket(w, sftpOpen, body.Bytes()); err != nil {
		t.Fatalf("write sftpOpen: %v", err)
	}
	typ, rest := readSFTPTestPacket(t, r)
	if typ == sftpStatus {
		off := 0
		_, _ = readPacketUint32(rest, &off)
		code, _ := readPacketUint32(rest, &off)
		return typ, code
	}
	return typ, 0
}

func buildTestTarGz(t *testing.T, entries []struct {
	hdr  *tar.Header
	body string
}) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	for _, ent := range entries {
		if ent.hdr.Typeflag == tar.TypeReg && ent.hdr.Size == 0 {
			ent.hdr.Size = int64(len(ent.body))
		}
		if err := tw.WriteHeader(ent.hdr); err != nil {
			t.Fatalf("WriteHeader(%s): %v", ent.hdr.Name, err)
		}
		if len(ent.body) > 0 {
			if _, err := tw.Write([]byte(ent.body)); err != nil {
				t.Fatalf("Write(%s): %v", ent.hdr.Name, err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("tar Close: %v", err)
	}
	if err := gw.Close(); err != nil {
		t.Fatalf("gzip Close: %v", err)
	}
	return buf.Bytes()
}

func runTarExtractCmd(t *testing.T, client *gossh.Client, cmd string, payload []byte) error {
	t.Helper()
	sess, err := client.NewSession()
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}
	defer sess.Close()
	sess.Stdin = bytes.NewReader(payload)
	return sess.Run(cmd)
}

func TestResolveContainedDiskPathAndSandboxContainment(t *testing.T) {
	rootDir := filepath.Join(t.TempDir(), "root")
	outsideDir := filepath.Join(t.TempDir(), "outside")
	if err := os.MkdirAll(filepath.Join(rootDir, "srv"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}
	secretPath := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(secretPath, []byte("top-secret\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	linkPath := filepath.Join(rootDir, "escape")
	createTestDirLink(t, linkPath, outsideDir)

	if got, err := resolveContainedDiskPath(rootDir, "/srv/app.txt"); err != nil || !strings.HasSuffix(got, filepath.Join("srv", "app.txt")) {
		t.Fatalf("expected valid contained path, got=%q err=%v", got, err)
	}
	if _, err := resolveContainedDiskPath(rootDir, "../../outside/secret.txt"); err == nil {
		t.Fatalf("expected traversal path to be rejected")
	}
	if _, err := resolveContainedDiskPath(rootDir, "/escape/secret.txt"); err == nil {
		t.Fatalf("expected link traversal path to be rejected")
	}

	srv, err := Start(Config{
		AcceptPassword: "pw",
		RootDir:        rootDir,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Close() }()

	client := dialTestSSH(t, srv, "pw")
	defer client.Close()

	// SFTP write/open through symlink/junction must be rejected and never touch outsideDir.
	sftpSess, sftpIn, sftpOut := openTestSFTP(t, client)
	defer sftpSess.Close()
	defer sftpIn.Close()

	// Valid path succeeds.
	if typ, code := sendSFTPOpenPacket(t, sftpIn, sftpOut, 1, "/srv/good.txt", sftpFlagCreat|sftpFlagTrunc); typ != sftpHandle {
		t.Fatalf("expected valid SFTP open to return handle, got typ=%d code=%d", typ, code)
	}
	// Read escape via junction fails.
	if typ, code := sendSFTPOpenPacket(t, sftpIn, sftpOut, 2, "/escape/secret.txt", 1); typ != sftpStatus || code == sftpStatusOK {
		t.Fatalf("expected SFTP open read via junction to fail, got typ=%d code=%d", typ, code)
	}
	// Write escape via junction fails and does not create file outside root.
	if typ, code := sendSFTPOpenPacket(t, sftpIn, sftpOut, 3, "/escape/pwned.txt", sftpFlagCreat|sftpFlagTrunc); typ != sftpStatus || code == sftpStatusOK {
		t.Fatalf("expected SFTP open write via junction to fail, got typ=%d code=%d", typ, code)
	}
	if _, err := os.Stat(filepath.Join(outsideDir, "pwned.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected outsideDir/pwned.txt not to exist, stat err=%v", err)
	}

	// Valid tar -xzf - succeeds.
	goodTar := buildTestTarGz(t, []struct {
		hdr  *tar.Header
		body string
	}{
		{hdr: &tar.Header{Name: "nested/hello.txt", Mode: 0o644, Typeflag: tar.TypeReg}, body: "hello"},
	})
	if err := runTarExtractCmd(t, client, "tar -xzf - -C '/srv/extract'", goodTar); err != nil {
		t.Fatalf("expected valid tar extract to succeed, got %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(rootDir, "srv", "extract", "nested", "hello.txt")); err != nil || string(got) != "hello" {
		t.Fatalf("expected extracted file content 'hello', got=%q err=%v", string(got), err)
	}

	// tar -xzf - with symlink entry must fail.
	symlinkTar := buildTestTarGz(t, []struct {
		hdr  *tar.Header
		body string
	}{
		{hdr: &tar.Header{Name: "badlink", Mode: 0o777, Typeflag: tar.TypeSymlink, Linkname: outsideDir}},
	})
	if err := runTarExtractCmd(t, client, "tar -xzf - -C '/srv/extract'", symlinkTar); err == nil {
		t.Fatalf("expected tar with symlink entry to fail")
	}

	// tar -xzf - with hardlink entry must fail.
	hardlinkTar := buildTestTarGz(t, []struct {
		hdr  *tar.Header
		body string
	}{
		{hdr: &tar.Header{Name: "badhard", Mode: 0o644, Typeflag: tar.TypeLink, Linkname: "/etc/passwd"}},
	})
	if err := runTarExtractCmd(t, client, "tar -xzf - -C '/srv/extract'", hardlinkTar); err == nil {
		t.Fatalf("expected tar with hardlink entry to fail")
	}

	// tar -xzf - with traversal entry must fail.
	traversalTar := buildTestTarGz(t, []struct {
		hdr  *tar.Header
		body string
	}{
		{hdr: &tar.Header{Name: "../../../escape_rel.txt", Mode: 0o644, Typeflag: tar.TypeReg}, body: "evil"},
	})
	if err := runTarExtractCmd(t, client, "tar -xzf - -C '/srv/extract'", traversalTar); err == nil {
		t.Fatalf("expected tar with traversal path to fail")
	}
	if _, err := os.Stat(filepath.Join(rootDir, "escape_rel.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("traversal entry must not write outside -C dir, stat err=%v", err)
	}

	// tar -xzf - targeting pre-existing junction inside rootDir must fail and never write outside.
	junctionTar := buildTestTarGz(t, []struct {
		hdr  *tar.Header
		body string
	}{
		{hdr: &tar.Header{Name: "escape/tar_pwn.txt", Mode: 0o644, Typeflag: tar.TypeReg}, body: "evil"},
	})
	if err := runTarExtractCmd(t, client, "tar -xzf - -C '/'", junctionTar); err == nil {
		t.Fatalf("expected tar write through junction to fail")
	}
	if _, err := os.Stat(filepath.Join(outsideDir, "tar_pwn.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("tar write through junction must not create file outside root, stat err=%v", err)
	}

	// tar -czf - must skip symlinks/junctions during walk so outsideDir secret is never included.
	packSess, err := client.NewSession()
	if err != nil {
		t.Fatalf("NewSession(tar -czf): %v", err)
	}
	packedBytes, err := packSess.Output("tar -czf - -C '/' .")
	_ = packSess.Close()
	if err != nil {
		t.Fatalf("tar -czf failed: %v", err)
	}
	gr, err := gzip.NewReader(bytes.NewReader(packedBytes))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	tr := tar.NewReader(gr)
	for {
		hdr, nErr := tr.Next()
		if errors.Is(nErr, io.EOF) {
			break
		}
		if nErr != nil {
			t.Fatalf("tar.Next: %v", nErr)
		}
		if strings.Contains(hdr.Name, "secret.txt") || strings.Contains(hdr.Name, "escape") {
			t.Fatalf("tar -czf leaked symlink/junction entry %q", hdr.Name)
		}
	}
	_ = gr.Close()
}

func TestTCPForwardingDefaultDisabledAllowlistAndClose(t *testing.T) {
	lnAllowed, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer lnAllowed.Close()
	go func() {
		for {
			c, aErr := lnAllowed.Accept()
			if aErr != nil {
				return
			}
			_, _ = c.Write([]byte("pong"))
			_ = c.Close()
		}
	}()

	lnBlocked, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer lnBlocked.Close()

	// 1. Default server rejects direct-tcpip with gossh.Prohibited.
	defaultSrv, err := Start(Config{AcceptPassword: "pw"})
	if err != nil {
		t.Fatal(err)
	}
	client1 := dialTestSSH(t, defaultSrv, "pw")
	if _, dErr := client1.Dial("tcp", lnAllowed.Addr().String()); dErr == nil {
		t.Fatalf("expected direct-tcpip on default server to be prohibited")
	} else {
		var openErr *gossh.OpenChannelError
		if !errors.As(dErr, &openErr) || openErr.Reason != gossh.Prohibited {
			t.Fatalf("expected gossh.Prohibited, got %T: %v", dErr, dErr)
		}
	}

	// Closing defaultSrv while client1 is still connected must return promptly without hanging.
	closedCh := make(chan error, 1)
	go func() {
		closedCh <- defaultSrv.Close()
	}()
	select {
	case cErr := <-closedCh:
		if cErr != nil {
			t.Fatalf("defaultSrv.Close: %v", cErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("defaultSrv.Close hung while active client connection remained open")
	}
	_ = client1.Close()

	// 2. Allowlisted forwarding allows configured target and prohibits others.
	fwdSrv, err := Start(Config{
		AcceptPassword:        "pw",
		AllowTCPForwarding:    true,
		AllowedForwardTargets: []string{lnAllowed.Addr().String()},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = fwdSrv.Close() }()

	client2 := dialTestSSH(t, fwdSrv, "pw")
	defer client2.Close()

	c, err := client2.Dial("tcp", lnAllowed.Addr().String())
	if err != nil {
		t.Fatalf("expected allowlisted forward target to succeed, got %v", err)
	}
	msg, _ := io.ReadAll(c)
	_ = c.Close()
	if string(msg) != "pong" {
		t.Fatalf("expected forwarded payload 'pong', got %q", string(msg))
	}

	if _, dErr := client2.Dial("tcp", lnBlocked.Addr().String()); dErr == nil {
		t.Fatalf("expected non-allowlisted forward target to be prohibited")
	} else {
		var openErr *gossh.OpenChannelError
		if !errors.As(dErr, &openErr) || openErr.Reason != gossh.Prohibited {
			t.Fatalf("expected gossh.Prohibited for non-allowlisted target, got %T: %v", dErr, dErr)
		}
	}
}

func sendSFTPWritePacket(t *testing.T, w io.Writer, r io.Reader, reqID uint32, hid string, offset uint64, data []byte) uint32 {
	t.Helper()
	var body bytes.Buffer
	putPacketUint32(&body, reqID)
	putPacketString(&body, hid)
	putPacketUint64(&body, offset)
	putPacketUint32(&body, uint32(len(data)))
	body.Write(data)
	if err := writeSFTPPacket(w, sftpWrite, body.Bytes()); err != nil {
		t.Fatalf("write sftpWrite: %v", err)
	}
	typ, rest := readSFTPTestPacket(t, r)
	if typ != sftpStatus {
		t.Fatalf("expected sftpStatus for write, got typ=%d", typ)
	}
	off := 0
	_, _ = readPacketUint32(rest, &off)
	code, _ := readPacketUint32(rest, &off)
	return code
}

func TestSFTPWriteBoundsAndTarEntryLimitsUnderOSRoot(t *testing.T) {
	rootDir := t.TempDir()
	outsideDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(outsideDir, "secret.txt"), []byte("nope"), 0o644)

	srv, err := Start(Config{AcceptPassword: "pw", RootDir: rootDir})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Close() }()

	client := dialTestSSH(t, srv, "pw")
	defer client.Close()

	// 1. SFTP open & huge uint64 offset (math.MaxUint64 - 4) must reject without panic/OOM.
	sess, sftpIn, sftpOut := openTestSFTP(t, client)
	defer sess.Close()
	defer sftpIn.Close()

	if typ, _ := sendSFTPOpenPacket(t, sftpIn, sftpOut, 1, "/srv/bounds.bin", sftpFlagCreat|sftpFlagTrunc); typ != sftpHandle {
		t.Fatalf("expected valid handle for /srv/bounds.bin, got typ=%d", typ)
	}
	// First write succeeds normally under os.Root.
	if code := sendSFTPWritePacket(t, sftpIn, sftpOut, 2, "f1", 0, []byte("ok")); code != sftpStatusOK {
		t.Fatalf("expected normal SFTP write to succeed, got code=%d", code)
	}
	// Overflow / wrap-around uint64 offset fails cleanly with non-OK status.
	if code := sendSFTPWritePacket(t, sftpIn, sftpOut, 3, "f1", math.MaxUint64-4, []byte("overflow")); code == sftpStatusOK {
		t.Fatalf("expected huge uint64 SFTP write offset to be rejected")
	}
	// Offset just past 64 MiB limit fails cleanly.
	if code := sendSFTPWritePacket(t, sftpIn, sftpOut, 4, "f1", maxSFTPFileBytes, []byte("x")); code == sftpStatusOK {
		t.Fatalf("expected SFTP write past 64 MiB limit to be rejected")
	}
	// Escape relative path on SFTP Open/Stat rejects cleanly.
	if typ, code := sendSFTPOpenPacket(t, sftpIn, sftpOut, 5, "/srv/../../outside/secret.txt", 1); typ != sftpStatus || code == sftpStatusOK {
		t.Fatalf("expected traversal SFTP open to fail, got typ=%d code=%d", typ, code)
	}

	// 2. Oversized tar header (>16 MiB) must fail exit 1 and must not create file under root.
	var bigTarBuf bytes.Buffer
	gw := gzip.NewWriter(&bigTarBuf)
	tw := tar.NewWriter(gw)
	oversizeBytes := int64(16<<20) + 1
	if err := tw.WriteHeader(&tar.Header{
		Name:     "too-big.bin",
		Mode:     0o644,
		Size:     oversizeBytes,
		Typeflag: tar.TypeReg,
	}); err != nil {
		t.Fatalf("WriteHeader: %v", err)
	}
	// Note: don't call tw.Close() with missing body because tar.Writer errors on incomplete body; just close gzip to transmit valid gzip stream with huge header.
	_ = gw.Close()
	if err := runTarExtractCmd(t, client, "tar -xzf - -C '/srv/extract'", bigTarBuf.Bytes()); err == nil {
		t.Fatalf("expected oversized (>16 MiB) tar entry to fail")
	}
	if _, err := os.Stat(filepath.Join(rootDir, "srv", "extract", "too-big.bin")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected oversized entry not written to disk, stat err=%v", err)
	}

	// 3. Truncated tar entry (claims 1024 bytes, stream ends early) must remove partial file and exit 1.
	var truncTarBuf bytes.Buffer
	gw2 := gzip.NewWriter(&truncTarBuf)
	tw2 := tar.NewWriter(gw2)
	if err := tw2.WriteHeader(&tar.Header{
		Name:     "partial.bin",
		Mode:     0o644,
		Size:     1024,
		Typeflag: tar.TypeReg,
	}); err != nil {
		t.Fatalf("WriteHeader partial: %v", err)
	}
	_, _ = tw2.Write([]byte("short-data"))
	_ = gw2.Close()
	if err := runTarExtractCmd(t, client, "tar -xzf - -C '/srv/extract'", truncTarBuf.Bytes()); err == nil {
		t.Fatalf("expected truncated tar entry to fail")
	}
	if _, err := os.Stat(filepath.Join(rootDir, "srv", "extract", "partial.bin")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected partial tar file deleted via os.Root on error, stat err=%v", err)
	}
}
