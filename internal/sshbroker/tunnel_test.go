package sshbroker

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
)

type directTCPIPPayload struct {
	DestAddr   string
	DestPort   uint32
	OriginAddr string
	OriginPort uint32
}

func startMockTunnelAndShellServer(t *testing.T, acceptPass string) (host string, port int, recordedCmds *[]string, recordedStdin *[]string, stop func()) {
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

	var recMu sync.Mutex
	cmds := []string{}
	stdins := []string{}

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
					switch newChan.ChannelType() {
					case "direct-tcpip":
						var p directTCPIPPayload
						if err := gossh.Unmarshal(newChan.ExtraData(), &p); err != nil {
							_ = newChan.Reject(gossh.Prohibited, err.Error())
							continue
						}
						targetConn, dErr := net.DialTimeout("tcp", fmt.Sprintf("%s:%d", p.DestAddr, p.DestPort), 3*time.Second)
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
							var fwdWg sync.WaitGroup
							fwdWg.Add(2)
							go func() {
								defer fwdWg.Done()
								_, _ = io.Copy(targetConn, ch)
								if tc, ok := targetConn.(*net.TCPConn); ok {
									_ = tc.CloseWrite()
								}
							}()
							go func() {
								defer fwdWg.Done()
								_, _ = io.Copy(ch, targetConn)
								_ = ch.CloseWrite()
							}()
							fwdWg.Wait()
						}()

					case "session":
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
								cmdText := ""
								if len(req.Payload) >= 4 {
									l := binary.BigEndian.Uint32(req.Payload[:4])
									if len(req.Payload) >= 4+int(l) {
										cmdText = string(req.Payload[4 : 4+int(l)])
									}
								}
								// Persistent stateful shell mode (`sh -s 2>&1`)
								if cmdText == "sh -s 2>&1" {
									cwd := "/root"
									envVars := map[string]string{}
									sc := bufio.NewScanner(channel)
									var block []string
									for sc.Scan() {
										line := sc.Text()
										if strings.Contains(line, "__BERTH_READY_") {
											// extract ready token
											idx := strings.Index(line, "__BERTH_READY_")
											end := strings.Index(line[idx+14:], "__")
											if idx >= 0 && end >= 0 {
												tok := line[idx : idx+14+end+2]
												_, _ = channel.Write([]byte(tok + "\n"))
											}
											block = nil
											continue
										}
										if strings.Contains(line, "__BERTH_DONE_") {
											idx := strings.Index(line, "__BERTH_DONE_")
											end := strings.Index(line[idx+13:], "__")
											marker := line[idx : idx+13+end+2]
											joined := strings.Join(block, "\n")
											if strings.Contains(joined, "cd /var/log") {
												cwd = "/var/log"
											}
											if strings.Contains(joined, "export APP_ENV=staging") {
												envVars["APP_ENV"] = "staging"
											}
											if strings.Contains(joined, "echo $APP_ENV") {
												_, _ = channel.Write([]byte(envVars["APP_ENV"] + "\n"))
											}
											if strings.Contains(joined, "pwd") && !strings.Contains(joined, "$(pwd") {
												_, _ = channel.Write([]byte(cwd + "\n"))
											}
											_, _ = channel.Write([]byte(fmt.Sprintf("%s:0:%s\n", marker, cwd)))
											block = nil
											continue
										}
										block = append(block, line)
									}
									return
								}

								// Regular or sudo command
								stdinLine := ""
								if strings.Contains(cmdText, "__berth_pw") {
									stdinLine, _ = bufio.NewReader(channel).ReadString('\n')
								}
								recMu.Lock()
								cmds = append(cmds, cmdText)
								stdins = append(stdins, stdinLine)
								recMu.Unlock()
								_, _ = channel.Write([]byte("sudo-ok\n"))
								var status [4]byte
								binary.BigEndian.PutUint32(status[:], 0)
								_, _ = channel.SendRequest("exit-status", false, status[:])
								return
							}
						}(ch, chReqs)
					default:
						_ = newChan.Reject(gossh.UnknownChannelType, "unsupported")
					}
				}
			}(conn)
		}
	}()

	addr := ln.Addr().(*net.TCPAddr)
	return "127.0.0.1", addr.Port, &cmds, &stdins, func() {
		_ = ln.Close()
		wg.Wait()
	}
}

func TestLoopbackTunnelStatefulShellAndKeyringSudo(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	// Start a mock remote service (e.g. Redis/Postgres echo) on 127.0.0.1
	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echoLn.Close()
	go func() {
		for {
			c, aErr := echoLn.Accept()
			if aErr != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				buf := make([]byte, 64)
				n, _ := conn.Read(buf)
				if n > 0 {
					_, _ = conn.Write([]byte("PONG:" + string(buf[:n])))
				}
			}(c)
		}
	}()
	echoPort := echoLn.Addr().(*net.TCPAddr).Port

	host, port, cmds, stdins, stop := startMockTunnelAndShellServer(t, "pass123")
	defer stop()

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()
	trustMockHost(t, mgr, host, port)
	tok := safety.ConfirmToken{Confirmed: true}

	hv, err := mgr.SaveHost(ctx, HostEntry{
		ID:       "ops-box",
		Name:     "Ops Box",
		Host:     host,
		Port:     port,
		User:     "ubuntu",
		AuthMode: "password",
		EnvTag:   "dev",
	}, "pass123", tok)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Tunnel requires confirmation and strictly binds 127.0.0.1
	if _, err := mgr.StartTunnel(ctx, TunnelSpec{HostID: hv.ID, RemotePort: echoPort}, safety.ConfirmToken{}); err == nil {
		t.Fatalf("expected unconfirmed StartTunnel to fail")
	}
	tun, err := mgr.StartTunnel(ctx, TunnelSpec{
		HostID:     hv.ID,
		RemotePort: echoPort,
		Label:      "redis",
	}, tok)
	if err != nil {
		t.Fatalf("StartTunnel failed: %v", err)
	}
	if !strings.HasPrefix(tun.LocalAddr, "127.0.0.1:") {
		t.Fatalf("expected loopback-only tunnel bind, got %s", tun.LocalAddr)
	}

	clientConn, err := net.DialTimeout("tcp", tun.LocalAddr, 3*time.Second)
	if err != nil {
		t.Fatalf("dial local tunnel failed: %v", err)
	}
	_, _ = clientConn.Write([]byte("PING"))
	_ = clientConn.(*net.TCPConn).CloseWrite()
	reply, err := io.ReadAll(clientConn)
	_ = clientConn.Close()
	if err != nil || string(reply) != "PONG:PING" {
		t.Fatalf("unexpected tunnel reply: %q err=%v", string(reply), err)
	}

	time.Sleep(30 * time.Millisecond)
	list := mgr.ListTunnels()
	if len(list) != 1 || list[0].BytesTransferred == 0 {
		t.Fatalf("expected 1 active tunnel with transferred bytes, got %+v", list)
	}
	if err := mgr.StopTunnel(tun.ID); err != nil {
		t.Fatalf("StopTunnel failed: %v", err)
	}
	if len(mgr.ListTunnels()) != 0 {
		t.Fatalf("expected tunnel list empty after StopTunnel")
	}

	// 2. Stateful shell preserves working directory & env vars across calls
	r1, err := mgr.ExecStateful(ctx, hv.ID, "cd /var/log && export APP_ENV=staging", tok)
	if err != nil || r1.Cwd != "/var/log" {
		t.Fatalf("ExecStateful step 1 failed: %+v err=%v", r1, err)
	}
	r2, err := mgr.ExecStateful(ctx, hv.ID, "echo $APP_ENV", tok)
	if err != nil || strings.TrimSpace(r2.Output) != "staging" || r2.Cwd != "/var/log" {
		t.Fatalf("ExecStateful step 2 lost state: %+v err=%v", r2, err)
	}

	// 3. Non-root sudo -S feeds password via stdin without leaking plaintext into command string
	if err := mgr.SaveSudoPassword(ctx, hv.ID, "sudoSecret99", tok); err != nil {
		t.Fatalf("SaveSudoPassword failed: %v", err)
	}
	execRes, err := mgr.Exec(ctx, hv.ID, "sudo systemctl reload nginx", tok)
	if err != nil || execRes.ExitCode != 0 {
		t.Fatalf("Exec with sudo failed: %+v err=%v", execRes, err)
	}
	if len(*cmds) == 0 || strings.Contains((*cmds)[len(*cmds)-1], "sudoSecret99") {
		t.Fatalf("sudo password MUST NOT appear in command arguments: %v", *cmds)
	}
	if len(*stdins) == 0 || !strings.Contains((*stdins)[len(*stdins)-1], "sudoSecret99\n") {
		t.Fatalf("expected sudo password delivered over stdin, got %q", *stdins)
	}
}
