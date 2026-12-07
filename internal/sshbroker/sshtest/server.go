package sshtest

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	gossh "golang.org/x/crypto/ssh"
)

// PTYSnapshot captures PTY parameters negotiated over a test session.
type PTYSnapshot struct {
	Term         string
	InitCols     uint32
	InitRows     uint32
	ResizeCols   uint32
	ResizeRows   uint32
	ShellStarted bool
}

// Config configures an in-process loopback SSH/SFTP/PTY/Tunnel test server.
type Config struct {
	Addr                  string
	HostKeySigner         gossh.Signer
	AcceptPassword        string
	AcceptPubKey          gossh.PublicKey
	RootDir               string
	HostName              string
	HostTag               string
	PrimaryIP             string
	FailFirstExec         bool
	AllowTCPForwarding    bool
	AllowedForwardTargets []string
	ExecHandler           func(cmd string, stdin string) (stdout string, exitCode uint32)
}

// Server wraps a running loopback SSH test daemon.
type Server struct {
	Host       string
	Port       int
	HostPubKey gossh.PublicKey

	cfg                   Config
	ln                    net.Listener
	wg                    sync.WaitGroup
	sftp                  *sftpBackend
	allowTCPForwarding    bool
	allowedForwardTargets map[string]struct{}
	execCnt               atomic.Int32
	mu                    sync.Mutex
	conns                 map[net.Conn]struct{}
	cmds                  []string
	stdins                []string
	pty                   PTYSnapshot
	fwRules               []fwRuleState
	stacks                []stackState
	closed                atomic.Bool
}

type fwRuleState struct {
	Port   string
	Proto  string
	Action string
	From   string
}

type stackState struct {
	Name   string
	Dir    string
	Status string
	Ports  string
}

// Start launches a loopback SSH server and waits until its listener is bound.
func Start(cfg Config) (*Server, error) {
	signer := cfg.HostKeySigner
	if signer == nil {
		_, hostPriv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return nil, err
		}
		signer, err = gossh.NewSignerFromKey(hostPriv)
		if err != nil {
			return nil, err
		}
	}
	if cfg.Addr == "" {
		cfg.Addr = "127.0.0.1:0"
	}
	if cfg.HostName == "" {
		cfg.HostName = "sandbox-ssh"
	}
	if cfg.PrimaryIP == "" {
		cfg.PrimaryIP = "127.0.0.1"
	}

	sshCfg := &gossh.ServerConfig{
		ServerVersion: "SSH-2.0-OpenSSH_9.6p1 BerthSandbox",
	}
	if cfg.AcceptPassword != "" || cfg.AcceptPubKey == nil {
		sshCfg.PasswordCallback = func(_ gossh.ConnMetadata, pass []byte) (*gossh.Permissions, error) {
			if cfg.AcceptPassword != "" && string(pass) == cfg.AcceptPassword {
				return &gossh.Permissions{}, nil
			}
			return nil, io.EOF
		}
	}
	if cfg.AcceptPubKey != nil {
		want := string(cfg.AcceptPubKey.Marshal())
		sshCfg.PublicKeyCallback = func(_ gossh.ConnMetadata, key gossh.PublicKey) (*gossh.Permissions, error) {
			if string(key.Marshal()) == want {
				return &gossh.Permissions{}, nil
			}
			return nil, io.EOF
		}
	}
	sshCfg.AddHostKey(signer)

	allowedTargets := make(map[string]struct{}, len(cfg.AllowedForwardTargets))
	for _, rawTarget := range cfg.AllowedForwardTargets {
		if norm := normalizeForwardTarget(rawTarget); norm != "" {
			allowedTargets[norm] = struct{}{}
		}
	}

	ln, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		return nil, err
	}
	tcpAddr := ln.Addr().(*net.TCPAddr)
	srv := &Server{
		Host:                  "127.0.0.1",
		Port:                  tcpAddr.Port,
		HostPubKey:            signer.PublicKey(),
		cfg:                   cfg,
		ln:                    ln,
		sftp:                  newSFTPBackend(cfg.RootDir),
		allowTCPForwarding:    cfg.AllowTCPForwarding,
		allowedForwardTargets: allowedTargets,
		conns:                 make(map[net.Conn]struct{}),
		fwRules: []fwRuleState{
			{Port: "80", Proto: "tcp", Action: "ALLOW IN", From: "Anywhere"},
			{Port: "443", Proto: "tcp", Action: "ALLOW IN", From: "Anywhere"},
			{Port: strconv.Itoa(tcpAddr.Port), Proto: "tcp", Action: "ALLOW IN", From: "Anywhere"},
		},
		stacks: initStacksForTag(cfg.HostTag),
	}

	srv.wg.Add(1)
	go srv.acceptLoop(sshCfg)
	return srv, nil
}

func initStacksForTag(tag string) []stackState {
	if tag == "target" {
		return []stackState{
			{Name: "staging-web", Dir: "/srv/stacks/staging-web", Status: "running", Ports: "127.0.0.1:8088->8080/tcp"},
		}
	}
	return []stackState{
		{Name: "web", Dir: "/srv/stacks/web", Status: "running", Ports: "127.0.0.1:8080->8080/tcp"},
		{Name: "api", Dir: "/srv/stacks/api", Status: "running", Ports: "127.0.0.1:3000->3000/tcp"},
	}
}

// KnownHostsLine returns a known_hosts line pinning this server's loopback endpoint.
func (s *Server) KnownHostsLine() string {
	return fmt.Sprintf("[127.0.0.1]:%d %s", s.Port, strings.TrimSpace(string(gossh.MarshalAuthorizedKey(s.HostPubKey))))
}

// Close shuts down the listener, closes active client connections, and waits for goroutines to exit.
func (s *Server) Close() error {
	if !s.closed.CompareAndSwap(false, true) {
		return nil
	}
	err := s.ln.Close()
	s.mu.Lock()
	conns := make([]net.Conn, 0, len(s.conns))
	for c := range s.conns {
		conns = append(conns, c)
	}
	s.mu.Unlock()
	for _, c := range conns {
		_ = c.Close()
	}
	s.wg.Wait()
	if s.sftp != nil {
		_ = s.sftp.close()
	}
	return err
}

// RecordedCmds returns a copy of all non-stateful exec commands received.
func (s *Server) RecordedCmds() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.cmds...)
}

// RecordedStdins returns a copy of stdin lines captured during sudo-wrapped execs.
func (s *Server) RecordedStdins() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.stdins...)
}

// PTYRecord returns a snapshot of the most recent PTY negotiation.
func (s *Server) PTYRecord() PTYSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pty
}

func (s *Server) acceptLoop(sshCfg *gossh.ServerConfig) {
	defer s.wg.Done()
	for {
		conn, err := s.ln.Accept()
		if err != nil {
			return
		}
		s.mu.Lock()
		if s.closed.Load() {
			s.mu.Unlock()
			_ = conn.Close()
			return
		}
		if s.conns == nil {
			s.conns = make(map[net.Conn]struct{})
		}
		s.conns[conn] = struct{}{}
		s.mu.Unlock()
		s.wg.Add(1)
		go s.serveConn(conn, sshCfg)
	}
}

func (s *Server) serveConn(nc net.Conn, sshCfg *gossh.ServerConfig) {
	defer s.wg.Done()
	defer func() {
		s.mu.Lock()
		delete(s.conns, nc)
		s.mu.Unlock()
		_ = nc.Close()
	}()
	sc, chans, reqs, err := gossh.NewServerConn(nc, sshCfg)
	if err != nil {
		return
	}
	defer sc.Close()
	go gossh.DiscardRequests(reqs)

	for newChan := range chans {
		switch newChan.ChannelType() {
		case "direct-tcpip":
			s.handleDirectTCPIP(newChan)
		case "session":
			ch, chReqs, err := newChan.Accept()
			if err != nil {
				continue
			}
			s.wg.Add(1)
			go func(channel gossh.Channel, in <-chan *gossh.Request) {
				defer s.wg.Done()
				s.serveSession(sc, channel, in)
			}(ch, chReqs)
		default:
			_ = newChan.Reject(gossh.UnknownChannelType, "unsupported")
		}
	}
}

func normalizeForwardTarget(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	host, port, err := net.SplitHostPort(trimmed)
	if err != nil {
		return strings.ToLower(trimmed)
	}
	host = strings.TrimSpace(host)
	port = strings.TrimSpace(port)
	if ip := net.ParseIP(host); ip != nil {
		host = ip.String()
	} else {
		host = strings.ToLower(host)
	}
	return net.JoinHostPort(host, port)
}

func (s *Server) handleDirectTCPIP(newChan gossh.NewChannel) {
	if !s.allowTCPForwarding {
		_ = newChan.Reject(gossh.Prohibited, "tcp forwarding disabled")
		return
	}
	payload := newChan.ExtraData()
	off := 0
	destAddr, ok1 := readPacketString(payload, &off)
	destPort, ok2 := readPacketUint32(payload, &off)
	if !ok1 || !ok2 {
		_ = newChan.Reject(gossh.ConnectionFailed, "bad payload")
		return
	}
	target := normalizeForwardTarget(net.JoinHostPort(destAddr, strconv.Itoa(int(destPort))))
	if len(s.allowedForwardTargets) > 0 {
		if _, allowed := s.allowedForwardTargets[target]; !allowed {
			_ = newChan.Reject(gossh.Prohibited, "forward target not allowed")
			return
		}
	}
	targetConn, dialErr := net.DialTimeout("tcp", target, 3*time.Second)
	if dialErr != nil {
		_ = newChan.Reject(gossh.ConnectionFailed, dialErr.Error())
		return
	}
	ch, chReqs, acceptErr := newChan.Accept()
	if acceptErr != nil {
		_ = targetConn.Close()
		return
	}
	go gossh.DiscardRequests(chReqs)
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer ch.Close()
		defer targetConn.Close()
		var fwd sync.WaitGroup
		fwd.Add(2)
		go func() {
			defer fwd.Done()
			_, _ = io.Copy(targetConn, ch)
			if s.closed.Load() {
				_ = targetConn.Close()
			} else if tc, ok := targetConn.(*net.TCPConn); ok {
				_ = tc.CloseWrite()
			}
		}()
		go func() {
			defer fwd.Done()
			_, _ = io.Copy(ch, targetConn)
			_ = ch.CloseWrite()
		}()
		fwd.Wait()
	}()
}

func (s *Server) serveSession(sc *gossh.ServerConn, channel gossh.Channel, in <-chan *gossh.Request) {
	defer channel.Close()
	for req := range in {
		switch req.Type {
		case "pty-req":
			s.recordPTY(req.Payload)
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		case "window-change":
			s.recordPTYResize(req.Payload)
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		case "shell":
			s.mu.Lock()
			s.pty.ShellStarted = true
			s.mu.Unlock()
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
			_, _ = channel.Write([]byte("berth-pty-ready# \r\n"))
			s.runShellLoop(channel)
			return
		case "subsystem":
			off := 0
			sub, ok := readPacketString(req.Payload, &off)
			if ok && sub == "sftp" {
				if req.WantReply {
					_ = req.Reply(true, nil)
				}
				s.sftp.serveChannel(channel)
				return
			}
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		case "exec":
			n := s.execCnt.Add(1)
			if s.cfg.FailFirstExec && n == 1 {
				if req.WantReply {
					_ = req.Reply(true, nil)
				}
				_ = sc.Close()
				return
			}
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
			off := 0
			cmdText, _ := readPacketString(req.Payload, &off)
			if cmdText == "sh -s 2>&1" {
				s.serveStatefulShell(channel)
				return
			}
			if s.handleStreamingTarExec(cmdText, channel) {
				return
			}
			stdinLine := ""
			if strings.Contains(cmdText, "__berth_pw") {
				stdinLine, _ = bufio.NewReader(channel).ReadString('\n')
			}
			s.mu.Lock()
			s.cmds = append(s.cmds, cmdText)
			s.stdins = append(s.stdins, stdinLine)
			s.mu.Unlock()

			var out string
			var exitCode uint32
			if s.cfg.ExecHandler != nil {
				out, exitCode = s.cfg.ExecHandler(cmdText, stdinLine)
			} else {
				out, exitCode = s.defaultExec(cmdText)
			}
			if out != "" {
				_, _ = channel.Write([]byte(out))
			}
			var status [4]byte
			binary.BigEndian.PutUint32(status[:], exitCode)
			_, _ = channel.SendRequest("exit-status", false, status[:])
			return
		default:
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}
}

func (s *Server) recordPTY(payload []byte) {
	if len(payload) < 4 {
		return
	}
	termLen := binary.BigEndian.Uint32(payload[:4])
	off := 4 + int(termLen)
	if len(payload) < off+8 {
		return
	}
	s.mu.Lock()
	s.pty.Term = string(payload[4:off])
	s.pty.InitCols = binary.BigEndian.Uint32(payload[off : off+4])
	s.pty.InitRows = binary.BigEndian.Uint32(payload[off+4 : off+8])
	s.mu.Unlock()
}

func (s *Server) recordPTYResize(payload []byte) {
	if len(payload) < 8 {
		return
	}
	s.mu.Lock()
	s.pty.ResizeCols = binary.BigEndian.Uint32(payload[0:4])
	s.pty.ResizeRows = binary.BigEndian.Uint32(payload[4:8])
	s.mu.Unlock()
}

func (s *Server) runShellLoop(channel gossh.Channel) {
	buf := make([]byte, 1024)
	for {
		n, err := channel.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			_, _ = channel.Write(chunk)
			if bytes.Contains(chunk, []byte("exit")) {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (s *Server) serveStatefulShell(channel gossh.Channel) {
	cwd := "/root"
	envVars := map[string]string{}
	sc := bufio.NewScanner(channel)
	var block []string
	for sc.Scan() {
		line := sc.Text()
		if idx := strings.Index(line, "__BERTH_READY_"); idx >= 0 {
			end := strings.Index(line[idx+14:], "__")
			if end >= 0 {
				tok := line[idx : idx+14+end+2]
				_, _ = channel.Write([]byte(tok + "\n"))
			}
			block = nil
			continue
		}
		if idx := strings.Index(line, "__BERTH_DONE_"); idx >= 0 {
			end := strings.Index(line[idx+13:], "__")
			if end >= 0 {
				marker := line[idx : idx+13+end+2]
				joined := strings.Join(block, "\n")
				handled := false
				if strings.Contains(joined, "cd /var/log") {
					cwd = "/var/log"
					handled = true
				} else if mIdx := strings.Index(joined, "cd "); mIdx >= 0 {
					target := strings.Fields(joined[mIdx+3:])
					if len(target) > 0 && strings.HasPrefix(target[0], "/") {
						cwd = target[0]
					}
					handled = true
				}
				if strings.Contains(joined, "export APP_ENV=staging") {
					envVars["APP_ENV"] = "staging"
					handled = true
				}
				if strings.Contains(joined, "echo $APP_ENV") {
					_, _ = channel.Write([]byte(envVars["APP_ENV"] + "\n"))
					handled = true
				}
				if strings.Contains(joined, "pwd") && !strings.Contains(joined, "$(pwd") {
					_, _ = channel.Write([]byte(cwd + "\n"))
					handled = true
				}
				var exitCode uint32
				if !handled {
					var out string
					if s.cfg.ExecHandler != nil {
						out, exitCode = s.cfg.ExecHandler(joined, "")
					} else {
						out, exitCode = s.defaultExec(joined)
					}
					if out != "" {
						_, _ = channel.Write([]byte(out))
					}
				}
				_, _ = channel.Write([]byte(fmt.Sprintf("%s:%d:%s\n", marker, exitCode, cwd)))
			}
			block = nil
			continue
		}
		block = append(block, line)
	}
}

func (s *Server) handleStreamingTarExec(cmd string, ch gossh.Channel) bool {
	if s.cfg.RootDir == "" || s.sftp == nil {
		return false
	}
	const maxTarEntryBytes int64 = 16 << 20
	if strings.Contains(cmd, "tar -czf -") {
		srcDir := extractTarCDir(cmd)
		rt, rErr := s.sftp.activeRoot()
		srcRel, err := s.sftp.resolveRootRel(srcDir)
		if rErr != nil || err != nil {
			sendExitStatus(ch, 1)
			return true
		}
		subRoot, subErr := rt.OpenRoot(srcRel)
		if subErr != nil {
			sendExitStatus(ch, 1)
			return true
		}
		defer func() { _ = subRoot.Close() }()

		var buf bytes.Buffer
		gw := gzip.NewWriter(&buf)
		tw := tar.NewWriter(gw)
		var walkTar func(curRel string) error
		walkTar = func(curRel string) error {
			d, oErr := subRoot.Open(curRel)
			if oErr != nil {
				return oErr
			}
			entries, rdErr := d.ReadDir(-1)
			_ = d.Close()
			if rdErr != nil {
				return rdErr
			}
			sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
			for _, ent := range entries {
				name := ent.Name()
				if name == "." || name == ".." {
					continue
				}
				relSlash := name
				if curRel != "." {
					relSlash = path.Join(curRel, name)
				}
				info, lErr := subRoot.Lstat(relSlash)
				if lErr != nil || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
					continue
				}
				if !info.IsDir() && !info.Mode().IsRegular() {
					continue
				}
				hdr, hErr := tar.FileInfoHeader(info, "")
				if hErr != nil {
					continue
				}
				hdr.Name = relSlash
				if hErr := tw.WriteHeader(hdr); hErr != nil {
					return hErr
				}
				if info.IsDir() {
					if err := walkTar(relSlash); err != nil {
						return err
					}
					continue
				}
				rf, fErr := subRoot.Open(relSlash)
				if fErr != nil {
					continue
				}
				_, _ = io.CopyN(tw, rf, info.Size())
				_ = rf.Close()
			}
			return nil
		}
		_ = walkTar(".")
		_ = tw.Close()
		_ = gw.Close()
		_, _ = ch.Write(buf.Bytes())
		sendExitStatus(ch, 0)
		return true
	}
	if strings.Contains(cmd, "tar -xzf -") {
		dstDir := extractTarCDir(cmd)
		rt, rErr := s.sftp.activeRoot()
		dstRel, err := s.sftp.resolveRootRel(dstDir)
		if rErr != nil || err != nil {
			sendExitStatus(ch, 1)
			return true
		}
		if dstRel != "." {
			if mkErr := rt.MkdirAll(dstRel, 0o755); mkErr != nil {
				sendExitStatus(ch, 1)
				return true
			}
		}
		dstRoot, subErr := rt.OpenRoot(dstRel)
		if subErr != nil {
			sendExitStatus(ch, 1)
			return true
		}
		defer func() { _ = dstRoot.Close() }()

		gr, gErr := gzip.NewReader(ch)
		if gErr != nil {
			sendExitStatus(ch, 1)
			return true
		}
		tr := tar.NewReader(gr)
		for {
			hdr, nErr := tr.Next()
			if errors.Is(nErr, io.EOF) {
				break
			}
			if nErr != nil {
				_ = gr.Close()
				sendExitStatus(ch, 1)
				return true
			}
			if hdr.Typeflag == tar.TypeSymlink || hdr.Typeflag == tar.TypeLink {
				_ = gr.Close()
				sendExitStatus(ch, 1)
				return true
			}
			if hdr.Typeflag != tar.TypeDir && hdr.Typeflag != tar.TypeReg && hdr.Typeflag != tar.TypeRegA {
				_ = gr.Close()
				sendExitStatus(ch, 1)
				return true
			}
			slashName := strings.ReplaceAll(hdr.Name, "\\", "/")
			if strings.HasPrefix(slashName, "/") || filepath.VolumeName(hdr.Name) != "" || strings.ContainsRune(hdr.Name, 0) {
				_ = gr.Close()
				sendExitStatus(ch, 1)
				return true
			}
			hasDotDot := false
			for _, seg := range strings.Split(slashName, "/") {
				if seg == ".." {
					hasDotDot = true
					break
				}
			}
			if hasDotDot {
				_ = gr.Close()
				sendExitStatus(ch, 1)
				return true
			}
			cleanRel := path.Clean(slashName)
			if cleanRel == "." || cleanRel == "" {
				continue
			}
			if cleanRel == ".." || strings.HasPrefix(cleanRel, "../") || strings.HasPrefix(cleanRel, "/") {
				_ = gr.Close()
				sendExitStatus(ch, 1)
				return true
			}
			if err := validateNoSymlinksUnderRoot(dstRoot, cleanRel); err != nil {
				_ = gr.Close()
				sendExitStatus(ch, 1)
				return true
			}
			if hdr.Typeflag == tar.TypeDir {
				if err := dstRoot.MkdirAll(cleanRel, 0o755); err != nil {
					_ = gr.Close()
					sendExitStatus(ch, 1)
					return true
				}
				continue
			}
			if hdr.Size < 0 || hdr.Size > maxTarEntryBytes {
				_ = gr.Close()
				sendExitStatus(ch, 1)
				return true
			}
			if parent := path.Dir(cleanRel); parent != "." {
				if err := dstRoot.MkdirAll(parent, 0o755); err != nil {
					_ = gr.Close()
					sendExitStatus(ch, 1)
					return true
				}
			}
			f, fErr := dstRoot.OpenFile(cleanRel, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
			if fErr != nil {
				_ = gr.Close()
				sendExitStatus(ch, 1)
				return true
			}
			n, cpErr := io.Copy(f, io.LimitReader(tr, maxTarEntryBytes+1))
			cErr := f.Close()
			if cpErr != nil || cErr != nil || n > maxTarEntryBytes || n != hdr.Size {
				_ = dstRoot.Remove(cleanRel)
				_ = gr.Close()
				sendExitStatus(ch, 1)
				return true
			}
		}
		_ = gr.Close()
		sendExitStatus(ch, 0)
		return true
	}
	return false
}

var tarCDirPattern = regexp.MustCompile(`-C\s+'([^']+)'|-C\s+(\S+)`)

func extractTarCDir(cmd string) string {
	m := tarCDirPattern.FindStringSubmatch(cmd)
	if len(m) >= 2 && m[1] != "" {
		return m[1]
	}
	if len(m) >= 3 && m[2] != "" {
		return m[2]
	}
	return "/"
}

func sendExitStatus(ch gossh.Channel, code uint32) {
	var status [4]byte
	binary.BigEndian.PutUint32(status[:], code)
	_, _ = ch.SendRequest("exit-status", false, status[:])
}

func (s *Server) defaultExec(cmd string) (string, uint32) {
	switch {
	case strings.Contains(cmd, "__BERTH_PROBE_OK__"):
		return s.probeOutput(), 0
	case strings.Contains(cmd, "SSH_CLIENT"):
		return "127.0.0.1\n", 0
	case strings.Contains(cmd, "BERTH_KILL_STATUS="):
		return s.handleFakeKillCmd(cmd)
	case strings.Contains(cmd, "ps -eo"):
		if strings.Contains(cmd, "__BERTH_PROC__") {
			return strings.Join([]string{
				"__BERTH_PROC__\t100\t1 root 0.1 0.2 12288 12-04:00:00 systemd /sbin/init",
				"__BERTH_PROC__\t101\t42 root 0.2 0.3 16384 12-04:00:00 sshd sshd: /usr/sbin/sshd -D",
				"__BERTH_PROC__\t42100\t1234 app 6.4 4.1 65536 02:15:10 node node /srv/app/server.js",
				"__BERTH_PROC__\t42101\t1235 www-data 2.1 1.5 24576 04:02:11 nginx nginx: worker process",
				"",
			}, "\n"), 0
		}
		return strings.Join([]string{
			"1 root 0.1 0.2 12288 12-04:00:00 systemd /sbin/init",
			"42 root 0.2 0.3 16384 12-04:00:00 sshd sshd: /usr/sbin/sshd -D",
			"1234 app 6.4 4.1 65536 02:15:10 node node /srv/app/server.js",
			"1235 www-data 2.1 1.5 24576 04:02:11 nginx nginx: worker process",
			"",
		}, "\n"), 0
	case strings.Contains(cmd, "ps -p "):
		return "node\n", 0
	case strings.Contains(cmd, "BACKEND=ufw"):
		return s.renderUFW(), 0
	case strings.Contains(cmd, "ufw "):
		return s.applyUFWCmd(cmd), 0
	case strings.Contains(cmd, "docker ps -a --format"):
		return s.renderStacksOutput(), 0
	case strings.Contains(cmd, "docker compose") || strings.Contains(cmd, "docker-compose"):
		return "sandbox compose ok\n", 0
	case strings.Contains(cmd, "GWS\t") || strings.Contains(cmd, "listSites"):
		return s.renderSitesOutput(), 0
	case strings.Contains(cmd, "__BERTH_BT_MAP__"):
		return "__BERTH_BT_MAP__\n__BERTH_CRON__\n15 3 * * * /usr/local/bin/berth-nightly-backup\n", 0
	case strings.Contains(cmd, "BERTH_SNAP_DONE"):
		ts := time.Now().UTC().Format("20060102-150405")
		return fmt.Sprintf("BERTH_SNAP_DONE|%s|4096\n", ts), 0
	case strings.Contains(cmd, "uname"):
		return fmt.Sprintf("Linux %s 6.8.0-45-generic x86_64 GNU/Linux\n", s.cfg.HostName), 0
	default:
		return "ok\n", 0
	}
}

func (s *Server) probeOutput() string {
	cpuPct := 14
	memPct := 42
	runCnt := len(s.stacks)
	if s.cfg.HostTag == "target" {
		cpuPct = 7
		memPct = 29
	}
	return strings.Join([]string{
		"OS=Linux",
		"DISTRO=ubuntu",
		"HN=" + s.cfg.HostName,
		"KRN=6.8.0-45-generic",
		"ARCH=x86_64",
		"CPUMODEL=Sandbox Virtual CPU 4C",
		"IP=" + s.cfg.PrimaryIP,
		"TZ=UTC",
		"TCPCC=bbr",
		"UP=12d 04:15",
		"CORES=4",
		"LOAD=0.35",
		"LOAD5=0.28",
		"LOAD15=0.22",
		fmt.Sprintf("CPU=%d", cpuPct),
		fmt.Sprintf("CPUF=%d.20", cpuPct),
		fmt.Sprintf("MEM=%d", memPct),
		fmt.Sprintf("MEMF=%d.50", memPct),
		"MEM_USED=3481",
		"MEM_TOT=8192",
		"SWAP_USED=0",
		"SWAP_TOT=2048",
		"DSK=31",
		"DSKF=31.20",
		"DSK_U=25.0",
		"DSK_T=80.0",
		"MOUNTS=/|83886080|26214400|31|31.20",
		"NET_RX=1048576",
		"NET_TX=524288",
		"CNT_SVC=12",
		fmt.Sprintf("CNT_DK_RUN=%d", runCnt),
		fmt.Sprintf("CNT_DK_ALL=%d", runCnt),
		"CNT_PORTS=4",
		"PANEL_KIND=",
		"PANEL_DIR=",
		"PANEL_PORT=",
		"PANEL_ACT=0",
		"PANEL_VER=",
		"SSHD_PW=no",
		"CAPS=docker,ufw,systemd",
		"__BERTH_PROBE_OK__=1",
		"",
	}, "\n")
}

func (s *Server) renderUFW() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var b strings.Builder
	b.WriteString("BACKEND=ufw\nStatus: active\n")
	for i, r := range s.fwRules {
		from := r.From
		if from == "" {
			from = "Anywhere"
		}
		target := r.Port
		if r.Proto != "" && !strings.Contains(target, "/") {
			target += "/" + r.Proto
		}
		b.WriteString(fmt.Sprintf("[ %d] %s %s %s\n", i+1, target, r.Action, from))
	}
	return b.String()
}

func (s *Server) applyUFWCmd(cmd string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if idx := strings.Index(cmd, "--force delete "); idx >= 0 {
		numStr := strings.Fields(cmd[idx+len("--force delete "):])
		if len(numStr) > 0 {
			if n, err := strconv.Atoi(numStr[0]); err == nil && n >= 1 && n <= len(s.fwRules) {
				s.fwRules = append(s.fwRules[:n-1], s.fwRules[n:]...)
				return "Rule deleted\n"
			}
		}
	}
	action := "ALLOW IN"
	if strings.Contains(cmd, "ufw deny") {
		action = "DENY IN"
	}
	proto := "tcp"
	if strings.Contains(cmd, "/udp") || strings.Contains(cmd, "proto udp") {
		proto = "udp"
	}
	from := "Anywhere"
	if idx := strings.Index(cmd, "from '"); idx >= 0 {
		rest := cmd[idx+6:]
		if end := strings.IndexByte(rest, '\''); end > 0 {
			from = rest[:end]
		}
	}
	port := "8080"
	if idx := strings.Index(cmd, "port '"); idx >= 0 {
		rest := cmd[idx+6:]
		if end := strings.IndexByte(rest, '\''); end > 0 {
			port = rest[:end]
		}
	} else {
		for _, tok := range strings.Fields(cmd) {
			trimmed := strings.Trim(tok, "'\"")
			p := strings.Split(trimmed, "/")[0]
			if _, err := strconv.Atoi(strings.Split(p, ":")[0]); err == nil {
				port = p
			}
		}
	}
	s.fwRules = append(s.fwRules, fwRuleState{Port: port, Proto: proto, Action: action, From: from})
	return "Rule updated\n"
}

func (s *Server) renderStacksOutput() string {
	s.mu.Lock()
	stacks := append([]stackState(nil), s.stacks...)
	s.mu.Unlock()
	var b strings.Builder
	b.WriteString("META\t1\t1\n")
	for _, st := range stacks {
		b.WriteString(fmt.Sprintf("CONT\t%s\t%s\t%s/docker-compose.yml\t%s-app-1\t%s\t%s\n",
			st.Name, st.Dir, st.Dir, st.Name, st.Status, st.Ports))
		b.WriteString(fmt.Sprintf("DIR\t%s\t%s/docker-compose.yml\t1\n", st.Dir, st.Dir))
	}
	return b.String()
}

func (s *Server) renderSitesOutput() string {
	if s.cfg.HostTag == "target" {
		return "GWS\t caddy nginx\n"
	}
	return "GWS\t caddy nginx\n"
}

var (
	fakeKillPIDRe     = regexp.MustCompile(`pid=(\d+)`)
	fakeKillExpCommRe = regexp.MustCompile(`exp_comm=([^;]+)`)
	fakeKillExpSIDRe  = regexp.MustCompile(`exp_sid=([^;]+)`)
)

func unquoteShellArg(raw string) string {
	t := strings.TrimSpace(raw)
	if len(t) >= 2 && t[0] == '\'' && t[len(t)-1] == '\'' {
		return strings.ReplaceAll(t[1:len(t)-1], `'\''`, `'`)
	}
	if len(t) >= 2 && t[0] == '"' && t[len(t)-1] == '"' {
		return t[1 : len(t)-1]
	}
	return t
}

func (s *Server) handleFakeKillCmd(cmd string) (string, uint32) {
	type fakeProc struct {
		comm    string
		startID string
		args    string
	}
	procs := map[int]fakeProc{
		1:    {comm: "systemd", startID: "100", args: "/sbin/init"},
		42:   {comm: "sshd", startID: "101", args: "sshd: /usr/sbin/sshd -D"},
		1234: {comm: "node", startID: "42100", args: "node /srv/app/server.js"},
		1235: {comm: "nginx", startID: "42101", args: "nginx: worker process"},
	}
	pid := 0
	if m := fakeKillPIDRe.FindStringSubmatch(cmd); len(m) == 2 {
		pid, _ = strconv.Atoi(m[1])
	}
	p, exists := procs[pid]
	if !exists {
		return "BERTH_KILL_STATUS=missing\n", 65
	}
	switch strings.ToLower(p.comm) {
	case "systemd", "init", "sshd", "kthreadd", "journald", "systemd-journald", "systemd-udevd", "dockerd", "containerd":
		return fmt.Sprintf("BERTH_KILL_STATUS=protected\t%s\t%s\n", p.comm, p.args), 66
	}
	if m := fakeKillExpCommRe.FindStringSubmatch(cmd); len(m) == 2 {
		expComm := unquoteShellArg(m[1])
		if expComm != "" && p.comm != expComm {
			return fmt.Sprintf("BERTH_KILL_STATUS=mismatch\tcomm\t%s\n", p.comm), 67
		}
	}
	if m := fakeKillExpSIDRe.FindStringSubmatch(cmd); len(m) == 2 {
		expSID := unquoteShellArg(m[1])
		if expSID != "" && p.startID != expSID {
			return fmt.Sprintf("BERTH_KILL_STATUS=mismatch\tstart_id\t%s\n", p.startID), 67
		}
	}
	return "", 0
}
